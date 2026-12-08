#!/usr/bin/env python3
"""媒体链路夹具测试：映射 → V2 解码 → 原图/缩略图回落 → 视频路径 → 错误码。"""

from __future__ import annotations

import ctypes
import hashlib
import sqlite3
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


def aes_key() -> bytes:
    return hashlib.md5(f"{CODE}wxid_test".encode()).hexdigest()[:16].encode()


def make_v2(payload: bytes) -> bytes:
    """按实测布局造一个 V2 容器：15 头 + AES(aes_size+16) + XOR。"""
    key = aes_key()
    xor = int(CODE) & 0xFF
    aes_size = 32
    head_region = payload[: aes_size + 16]
    if len(head_region) < aes_size + 16:
        head_region = head_region + b"\x00" * (aes_size + 16 - len(head_region))
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

    enc = Cipher(algorithms.AES(key), modes.ECB()).encryptor()
    aes_blob = enc.update(head_region) + enc.finalize()
    tail = bytes(b ^ xor for b in payload[aes_size + 16:])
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

    reader.close()
    print("全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
