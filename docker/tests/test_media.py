#!/usr/bin/env python3
"""媒体链路夹具测试：映射 → V2 解码 → 原图/缩略图回落 → 视频路径 → 错误码。"""

from __future__ import annotations

import ctypes
import hashlib
import io
import math
import sqlite3
import struct
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from msgdb import media, query, store  # noqa: E402

ACCOUNT = "wxid_test_8b13"  # 真实 wxid = wxid_test（_image_keys 去后缀）
CHAT = "123@chatroom"
CODE = "123456789"
MD5_A = "a" * 32  # 原图在盘上的那条消息
MD5_B = "b" * 32  # 只有缩略图
MD5_V = "c" * 32  # 视频
TS = 1796736000  # 2026-12 附近

JPEG = b"\xff\xd8\xff\xe0" + b"\x11" * 100


def make_silk(seconds: float = 0.3) -> bytes:
    """用 silk-python 合成一段可解码的 SILK v3（测试夹具不依赖真实语音）。"""
    import pysilk

    samples = [
        int(10000 * math.sin(2 * math.pi * 440 * i / 24000))
        for i in range(int(24000 * seconds))
    ]
    pcm = struct.pack(f"<{len(samples)}h", *samples)
    out = io.BytesIO()
    pysilk.encode(io.BytesIO(pcm), out, sample_rate=24000, bit_rate=24000, tencent=True)
    return out.getvalue()


def aes_key() -> bytes:
    return hashlib.md5(f"{CODE}wxid_test".encode()).hexdigest()[:16].encode()


def make_v2(payload: bytes) -> bytes:
    """按实测布局造一个 V2 容器：15 头 + AES(PKCS7 对齐) + XOR。"""
    key = aes_key()
    xor = int(CODE) & 0xFF
    aes_size = 32
    head_plain = payload[:aes_size]
    if len(head_plain) < aes_size:
        head_plain = head_plain + b"\x00" * (aes_size - len(head_plain))
    pad = 16 - len(head_plain) % 16
    head_plain += bytes([pad]) * pad  # 已对齐时补一整块 0x10
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

    enc = Cipher(algorithms.AES(key), modes.ECB()).encryptor()
    aes_blob = enc.update(head_plain) + enc.finalize()
    tail = bytes(b ^ xor for b in payload[aes_size:])
    return (
        b"\x07\x08V2\x08\x07"
        + aes_size.to_bytes(4, "little")
        + len(tail).to_bytes(4, "little")
        + b"\x01"
        + aes_blob
        + tail
    )


def packed_info(md5hex: str) -> bytes:
    inner = bytes([1 << 3 | 2, 32]) + md5hex.encode()
    return bytes([2 << 3 | 2, len(inner)]) + inner


def month(ts: int) -> str:
    return time.strftime("%Y-%m", time.localtime(ts))


def build(root: Path, files: Path) -> None:
    base = root / "plain" / ACCOUNT
    (base / "message").mkdir(parents=True)
    con = sqlite3.connect(base / "message" / "message_resource.db")
    con.execute("CREATE TABLE ChatName2Id(user_name TEXT, update_time INT)")
    con.execute("INSERT INTO ChatName2Id VALUES(?,1)", (CHAT,))
    con.execute(
        "CREATE TABLE MessageResourceInfo(message_id INT, chat_id INT, sender_id INT, "
        "message_local_type INT, message_create_time INT, message_local_id INT, "
        "message_svr_id INT, message_origin_source INT, packed_info BLOB)"
    )
    # local_id 1=原图、2=只有缩略图、3=视频、4=映射在但文件不在
    rows = [
        (1, 1, 1, 3, TS, 1, 1, 2, packed_info(MD5_A)),
        (2, 1, 1, 3, TS, 2, 2, 2, packed_info(MD5_B)),
        (3, 1, 1, 43, TS, 3, 3, 2, packed_info(MD5_V)),
        (4, 1, 1, 3, TS, 4, 4, 2, packed_info("d" * 32)),
    ]
    con.executemany("INSERT INTO MessageResourceInfo VALUES(?,?,?,?,?,?,?,?,?)", rows)
    con.commit()
    con.close()

    m = month(TS)
    chat_md5 = hashlib.md5(CHAT.encode()).hexdigest()
    img = files / ACCOUNT / "msg" / "attach" / chat_md5 / m / "Img"
    img.mkdir(parents=True)
    (img / f"{MD5_A}.dat").write_bytes(make_v2(JPEG))
    (img / f"{MD5_B}_t.dat").write_bytes(make_v2(JPEG))
    vid = files / ACCOUNT / "msg" / "video" / m
    vid.mkdir(parents=True)
    (vid / f"{MD5_V}.mp4").write_bytes(b"\x00\x00\x00\x20ftypisom" + b"\x00" * 64)

    # 文件消息：49/appmsg type=6，原始文件名落盘（实测映射方式）
    file_ok = (
        '<?xml version="1.0"?><msg><appmsg><title>demo.txt</title><type>6</type>'
        "<appattach><totallen>50</totallen></appattach></appmsg></msg>"
    )
    file_evil = (
        '<?xml version="1.0"?><msg><appmsg><title>../../evil.txt</title><type>6</type>'
        "<appattach><totallen>10</totallen></appattach></appmsg></msg>"
    )
    file_glob = (
        '<?xml version="1.0"?><msg><appmsg><title>*</title><type>6</type>'
        "<appattach><totallen>4</totallen></appattach></appmsg></msg>"
    )
    file_bracket = (
        '<?xml version="1.0"?><msg><appmsg><title>a[1].txt</title><type>6</type>'
        "<appattach><totallen>7</totallen></appattach></appmsg></msg>"
    )
    text_like_file = (
        '<?xml version="1.0"?><msg><appmsg><title>x.txt</title><type>6</type>'
        "<appattach><totallen>1</totallen></appattach></appmsg></msg>"
    )
    silk = make_silk()
    con = sqlite3.connect(base / "message" / "message_0.db")
    con.execute("CREATE TABLE Name2Id(rowid INT PRIMARY KEY, user_name TEXT)")
    tbl = "Msg_" + hashlib.md5(CHAT.encode()).hexdigest()
    con.execute(
        f"CREATE TABLE {tbl}(local_id INT PRIMARY KEY, server_id INT, local_type INT, "
        "real_sender_id INT, create_time INT, message_content, WCDB_CT_message_content INT)"
    )
    con.executemany(
        f"INSERT INTO {tbl} VALUES(?,?,?,?,?,?,?)",
        [
            (5, 51, 49, 1, TS, file_ok, 0),
            (6, 52, 49, 1, TS, file_evil, 0),
            (7, 53, 49, 1, TS, file_ok.replace("demo.txt", "absent.txt"), 0),
            # 8：49 类但 zstd 帧非法（magic 对、内容坏）→ 不能崩
            (8, 54, 49, 1, TS, b"\x28\xb5\x2f\xfd" + b"\x00" * 8, 0),
            # 9：文件名含 [ ]，且只存在于另一个月份 → 跨月按字面命中
            (9, 55, 49, 1, TS, file_bracket, 0),
            # 10：文件名是 glob 元字符 * → 不能命中别的文件
            (10, 56, 49, 1, TS, file_glob, 0),
            # 11：普通文本（type=1），正文恰好含 <type>6</type> → 不算文件
            (11, 57, 1, 1, TS, text_like_file, 0),
            # 12：语音（34）有 VoiceInfo；13：语音但 VoiceInfo 缺失
            (
                12, 120, 34, 1, TS,
                f'<?xml version="1.0"?><msg><voicemsg voicelength="300" length="{len(silk)}" '
                'voiceformat="4" voiceurl="" aeskey="" /></msg>',
                0,
            ),
            (
                13, 121, 34, 1, TS,
                '<?xml version="1.0"?><msg><voicemsg voicelength="500" length="999" '
                'voiceformat="4" /></msg>',
                0,
            ),
        ],
    )
    con.commit()
    con.close()

    # 语音数据：media_0.db 的 VoiceInfo（svr_id=120 → local_id=12）
    vcon = sqlite3.connect(base / "message" / "media_0.db")
    vcon.execute("CREATE TABLE Name2Id(user_name TEXT PRIMARY KEY)")
    vcon.execute("INSERT INTO Name2Id VALUES(?)", (CHAT,))
    vcon.execute(
        "CREATE TABLE VoiceInfo(chat_name_id INTEGER, create_time INTEGER, local_id INTEGER, "
        "svr_id INTEGER, voice_data BLOB, data_index TEXT DEFAULT '0')"
    )
    vcon.execute(
        "INSERT INTO VoiceInfo VALUES(1,?,?,?,?, '0')", (TS, 12, 120, silk)
    )
    vcon.commit()
    vcon.close()
    fdir = files / ACCOUNT / "msg" / "file" / m
    fdir.mkdir(parents=True)
    (fdir / "demo.txt").write_bytes(b"F" * 50)
    other = files / ACCOUNT / "msg" / "file" / "2025-01"
    other.mkdir(parents=True)
    (other / "a[1].txt").write_bytes(b"B" * 7)

    kv = files.parent / ".xwechat" / "net" / "kvcomm"
    kv.mkdir(parents=True)
    (kv / f"key_{CODE}_1_1_1_3600_input.statistic").write_bytes(b"x")


def main() -> int:
    root = Path(tempfile.mkdtemp(prefix="woc-media-"))
    files = Path(tempfile.mkdtemp(prefix="woc-media-files-"))
    store.ensure_dirs(root)
    build(root, files)
    reader = query.Reader(root, ACCOUNT)

    # 1) 原图：解码回 JPEG，variant=original
    meta = media.locate(reader, files, root, CHAT, 1, do_sync=False)
    assert meta["variant"] == "original" and meta["mime"] == "image/jpeg"
    assert Path(meta["path"]).read_bytes() == JPEG
    print("1. 原图 V2 解码 ✓")

    # 2) 只有缩略图：回落 thumb
    meta = media.locate(reader, files, root, CHAT, 2, do_sync=False)
    assert meta["variant"] == "thumb" and meta["mime"] == "image/jpeg"
    print("2. 缩略图回落 ✓")

    # 3) 视频：明文原路径
    meta = media.locate(reader, files, root, CHAT, 3, do_sync=False)
    assert meta["kind"] == "video" and meta["mime"] == "video/mp4"
    assert Path(meta["path"]).exists() and meta["path"].endswith(f"{MD5_V}.mp4")
    print("3. 视频路径 ✓")

    # 4) 映射有、文件不在 → media_not_downloaded
    try:
        media.locate(reader, files, root, CHAT, 4, do_sync=False)
        raise AssertionError("应当报 media_not_downloaded")
    except media.MediaError as exc:
        assert exc.code == "media_not_downloaded"
    print("4. media_not_downloaded ✓")

    # 5) 映射都没有 → media_not_found
    try:
        media.locate(reader, files, root, CHAT, 99, do_sync=False)
        raise AssertionError("应当报 media_not_found")
    except media.MediaError as exc:
        assert exc.code == "media_not_found"
    print("5. media_not_found ✓")

    # 6) peek（事件流轻量版）
    peek = media.peek(reader, files, CHAT, 1)
    assert peek["exists"] is True and peek["kind"] == "image" and peek["file_md5"] == MD5_A
    assert media.peek(reader, files, CHAT, 4)["exists"] is False
    assert media.peek(reader, files, CHAT, 99) is None
    print("6. peek 轻量元信息 ✓")

    # 7) 密钥错 / 非微信图片 → 明确错误而不是垃圾
    bad = files / ACCOUNT / "msg" / "attach" / hashlib.md5(CHAT.encode()).hexdigest() / month(TS) / "Img"
    (bad / f"{'e'*32}.dat").write_bytes(b"\x07\x08V2\x08\x07" + b"\x00" * 40)
    bad_blob = (bad / f"{'e' * 32}.dat").read_bytes()
    try:
        media.decode_v2(bad_blob, files, ACCOUNT)
        raise AssertionError("应当报 v2 错误")
    except media.MediaError as exc:
        assert exc.code in ("v2_decode_failed", "v2_bad_length"), exc.code
    print("7. 坏容器明确报错 ✓")

    # 7b) wxgf 新图片格式：解密后应被接受（后续再转码），不能当成密钥错误
    wxgf = b"wxgf\x13\x00\x02" + b"\x00" * 60
    assert media.decode_v2(make_v2(wxgf), files, ACCOUNT) == wxgf
    print("7b. wxgf 容器解密放行 ✓")

    # 6b) peek 文件消息
    pf = media.peek(reader, files, CHAT, 5)
    assert pf["kind"] == "file" and pf["exists"] is True and pf["size"] == 50
    print("6b. peek 文件消息 ✓")

    # 8) 文件消息：原始文件名落盘
    meta = media.locate(reader, files, root, CHAT, 5, do_sync=False)
    assert meta["kind"] == "file" and meta["filename"] == "demo.txt"
    assert Path(meta["path"]).read_bytes() == b"F" * 50
    print("8. 文件消息下载 ✓")

    # 8b) 路径穿越：恶意文件名 → media_not_found，绝不落盘
    try:
        media.locate(reader, files, root, CHAT, 6, do_sync=False)
        raise AssertionError("恶意文件名应当被拒绝")
    except media.MediaError as exc:
        assert exc.code == "media_not_found"
    assert not (files.parent / "evil.txt").exists()
    print("8b. 文件名路径穿越防护 ✓")

    # 8c) 文件在映射但未下载
    try:
        media.locate(reader, files, root, CHAT, 7, do_sync=False)
        raise AssertionError("应当报 media_not_downloaded")
    except media.MediaError as exc:
        assert exc.code == "media_not_downloaded"
    print("8c. 文件未下载错误码 ✓")

    # 8d) 非 49 类文本即使含 <type>6</type> 也不当文件
    try:
        media.locate(reader, files, root, CHAT, 11, do_sync=False)
        raise AssertionError("文本消息不应被当成文件")
    except media.MediaError as exc:
        assert exc.code == "media_not_found"
    print("8d. 文本不误判为文件 ✓")

    # 8e) zstd 帧非法 → media_not_found，不抛 AttributeError
    try:
        media.locate(reader, files, root, CHAT, 8, do_sync=False)
        raise AssertionError("坏 zstd 帧应当报 media_not_found")
    except media.MediaError as exc:
        assert exc.code == "media_not_found"
    print("8e. 坏 zstd 帧不崩 ✓")

    # 8f) 文件名是 glob 元字符时不误命中别的文件
    try:
        media.locate(reader, files, root, CHAT, 10, do_sync=False)
        raise AssertionError("不应命中其它文件")
    except media.MediaError as exc:
        assert exc.code == "media_not_downloaded"
    print("8f. glob 元字符不串文件 ✓")

    # 8g) 含 [ ] 的真实文件名，跨月回落按字面命中
    meta = media.locate(reader, files, root, CHAT, 9, do_sync=False)
    assert meta["kind"] == "file" and meta["filename"] == "a[1].txt"
    assert Path(meta["path"]).read_bytes() == b"B" * 7
    print("8g. 含方括号文件名跨月命中 ✓")

    # 8h) 映射库缺失时文件消息仍可下载（文件不走映射）
    (store.plain_root(root) / ACCOUNT / "message" / "message_resource.db").unlink()
    meta = media.locate(reader, files, root, CHAT, 5, do_sync=False)
    assert meta["kind"] == "file" and meta["filename"] == "demo.txt"
    print("8h. 映射库缺失仍能下文件 ✓")

    # 9) 语音消息：media_0.db 的 VoiceInfo → SILK 解码为 WAV
    meta = media.locate(reader, files, root, CHAT, 12, do_sync=False)
    assert meta["kind"] == "voice" and meta["mime"] == "audio/wav"
    wav = Path(meta["path"]).read_bytes()
    assert wav[:4] == b"RIFF" and wav[8:12] == b"WAVE" and len(wav) > 44
    assert abs(meta["duration_ms"] - 300) <= 100, meta["duration_ms"]
    print("9. 语音 SILK → WAV ✓")

    # 9b) peek 语音元信息
    pk = media.peek(reader, files, CHAT, 12)
    assert pk["kind"] == "voice" and pk["exists"] is True and pk["file_md5"] == meta["file_md5"]
    print("9b. 语音 peek ✓")

    # 9c) 语音消息存在但 VoiceInfo 里没有数据 → media_not_downloaded
    try:
        media.locate(reader, files, root, CHAT, 13, do_sync=False)
        raise AssertionError("应当报 media_not_downloaded")
    except media.MediaError as exc:
        assert exc.code == "media_not_downloaded", exc.code
    print("9c. 语音缺失数据错误码 ✓")

    reader.close()
    print("全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
