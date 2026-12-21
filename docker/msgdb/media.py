"""媒体定位与 V2 原图解码（只读客户端写的文件，本模块不往消息目录里写任何东西）。

映射链：chat + local_id → message_resource.db（ChatName2Id / MessageResourceInfo）
→ packed_info 里的文件 md5 → attach / video 目录下的文件。图片是微信的 V2 容器
（AES-128-ECB + 单字节 XOR），公式见 doc §15.1——实测要点：wxid 用账号目录名去掉
后缀（`_8b13` 这类），AES 段按 `aes_size+16` 解且不 unpad。

视频是明文 mp4，直接返回原路径。图片解密产物落在缓存目录的 tmp/（0600），面板经
docker getArchive 取走；同名覆盖，超过 24 小时的旧文件在下次调用时清扫。
"""

from __future__ import annotations

import hashlib
import mimetypes
import os
import re
import subprocess
import time
from pathlib import Path

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from msgdb import query, roomdata, store

MEDIA_MAX_MB = 10
TMP_MAX_AGE = 24 * 3600
IMAGE_TYPES = {3}
VIDEO_TYPES = {43}
FILE_TYPES = {49}  # appmsg type=6 才真正是文件；peek 内部再按 XML 过滤
VOICE_TYPES = {34}
MEDIA_TYPES = IMAGE_TYPES | VIDEO_TYPES | FILE_TYPES | VOICE_TYPES

SIGS = (
    (b"\xff\xd8\xff", "image/jpeg", "jpg"),
    (b"\x89PNG\r\n\x1a\n", "image/png", "png"),
    (b"GIF8", "image/gif", "gif"),
    (b"RIFF", "image/webp", "webp"),
)


class MediaError(Exception):
    def __init__(self, code: str, message: str = ""):
        super().__init__(message or code)
        self.code = code
        self.message = message or code


# ---------- V2 解码 ----------

def kvcomm_codes(files_root: Path) -> list[str]:
    """kvcomm 文件名第一个数字字段；目录不存在返回空。会轮换，调用方逐个试。"""
    kv = files_root.parent / ".xwechat" / "net" / "kvcomm"
    codes: list[str] = []
    if kv.is_dir():
        for p in sorted(kv.glob("key_*.statistic")):
            code = p.name.split("_")[1] if p.name.startswith("key_") else ""
            if code.isdigit() and code not in codes:
                codes.append(code)
    return codes


def _image_keys(files_root: Path, account: str) -> list[tuple[str, bytes, int]]:
    """候选密钥：md5(code + wxid) 前 16 个 hex 字符（ASCII）。

    wxid = 账号目录名去掉末尾的 4 位 hex 实例后缀（`wxid_xxx_8b13` → `wxid_xxx`）。
    实测教训：带后缀必失败；纯 `wxid_xxx`（无后缀）不受影响。
    """
    import re

    wxid = re.sub(r"_[0-9a-f]{4}$", "", account, flags=re.IGNORECASE)
    out = []
    for code in kvcomm_codes(files_root):
        key = hashlib.md5(f"{code}{wxid}".encode()).hexdigest()[:16].encode()
        out.append((code, key, int(code) & 0xFF))
    return out


def _guess(payload: bytes) -> tuple[str, str] | None:
    for sig, mime, ext in SIGS:
        if payload[: len(sig)] == sig:
            return mime, ext
    return None


def _is_wxgf(payload: bytes) -> bool:
    """微信新图片容器：解密后以 `wxgf` 开头，内部是 HEVC，需转码。"""
    return payload[:4] == b"wxgf"


def decode_v2(blob: bytes, files_root: Path, account: str) -> bytes:
    """解一个 V2 图片容器；失败抛 MediaError（调用方决定是否试下一个文件）。

    布局：15 字节头 + AES-128-ECB 密文（AES 段按 PKCS7 补齐到 16 字节整数倍，
    已对齐时也要多一块 16 字节的 0x10 填充）+ 单字节 XOR 段。AES 解密后必须去
    PKCS7 填充；保留填充会在图中间夹 16 个 0x10 字节导致整张图花屏。
    """
    if blob[:6] != b"\x07\x08V2\x08\x07":
        raise MediaError("v2_bad_magic", f"头 {blob[:6].hex()}")
    aes_size = int.from_bytes(blob[6:10], "little")
    xor_size = int.from_bytes(blob[10:14], "little")
    cipher_len = aes_size + (16 - aes_size % 16)
    if len(blob) != 15 + cipher_len + xor_size:
        raise MediaError(
            "v2_bad_length",
            f"{len(blob)} != 15+{cipher_len}+{xor_size} (aes_size={aes_size})",
        )
    errors = []
    for _code, key, xor in _image_keys(files_root, account):
        try:
            c = Cipher(algorithms.AES(key), modes.ECB()).decryptor()
            head = c.update(blob[15:15 + cipher_len]) + c.finalize()
            pad = head[-1]
            if not (1 <= pad <= 16 and head[-pad:] == bytes([pad]) * pad):
                errors.append(f"pad:{key[:4].hex()}")
                continue
            payload = head[:-pad] + bytes(b ^ xor for b in blob[15 + cipher_len:])
            if _guess(payload) or _is_wxgf(payload):
                return payload
            errors.append(key[:4].hex())
        except Exception as exc:  # 密钥错误时解密本身不抛，靠填充/魔数判定
            errors.append(str(exc))
    keys = _image_keys(files_root, account)
    raise MediaError("v2_decode_failed", f"试了 {len(keys)} 把密钥: {errors}")


# ---------- 语音（media_0.db / VoiceInfo） ----------

def _voice_message(reader: "query.Reader", chat: str, local_id: int) -> dict | None:
    """语音消息（local_type=34）的解码元信息；不是语音返回 None。"""
    try:
        con, table = reader._msg_db(chat)
    except query.QueryError:
        return None
    try:
        row = con.execute(f"SELECT * FROM {table} WHERE local_id=?", (local_id,)).fetchone()
    except Exception:
        return None
    if not row:
        return None
    if (int(row["local_type"]) & 0xFFFFFFFF) != 34:
        return None
    return query.decode_message(row, "@chatroom" in chat)


def _voice_data(reader: "query.Reader", chat: str, local_id: int, meta: dict) -> bytes | None:
    """从已解密的 message/media_N.db 的 VoiceInfo 取语音原始数据（SILK）。

    优先按 svr_id 查；查不到再用 Name2Id 把会话映射到 chat_name_id + local_id。
    """
    svr = meta.get("server_id")
    for path in sorted((reader.base / "message").glob("media_*.db")):
        try:
            con = reader._conn(path)
        except Exception:
            continue
        row = None
        if svr is not None:
            try:
                row = con.execute(
                    "SELECT voice_data FROM VoiceInfo WHERE svr_id=? LIMIT 1", (int(svr),)
                ).fetchone()
            except Exception:
                row = None
        if not row:
            try:
                id_row = con.execute(
                    "SELECT rowid FROM Name2Id WHERE user_name=? LIMIT 1", (chat,)
                ).fetchone()
                if id_row:
                    row = con.execute(
                        "SELECT voice_data FROM VoiceInfo WHERE chat_name_id=? AND local_id=? LIMIT 1",
                        (int(id_row[0]), local_id),
                    ).fetchone()
            except Exception:
                row = None
        if row and row[0]:
            data = row[0]
            return bytes(data) if isinstance(data, (bytes, bytearray, memoryview)) else None
    return None


def _silk_to_wav(data: bytes) -> tuple[bytes, int]:
    """SILK v3（#!SILK_V3）→ 24kHz 单声道 16bit WAV；返回 (wav_bytes, duration_ms)。"""
    try:
        import io
        import wave

        import pysilk
    except Exception as exc:
        raise MediaError("voice_decode_unavailable", f"缺少 silk 解码库: {exc}") from exc
    pcm_out = io.BytesIO()
    try:
        pysilk.decode(io.BytesIO(data), pcm_out, sample_rate=24000)
    except Exception as exc:
        raise MediaError("voice_decode_failed", str(exc)) from exc
    pcm = pcm_out.getvalue()
    if not pcm:
        raise MediaError("voice_decode_failed", "空音频")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(24000)
        w.writeframes(pcm)
    return buf.getvalue(), round(len(pcm) / 2 / 24000 * 1000)


# ---------- 映射 ----------

def _month(create_time: int) -> str:
    return time.strftime("%Y-%m", time.localtime(create_time))


def _file_md5(packed: bytes | None) -> str | None:
    """packed_info: field2 → {field1: md5hex}。"""
    if not packed:
        return None
    try:
        for no, _w, v in roomdata.parse_fields(packed):
            if no == 2:
                for no2, _w2, v2 in roomdata.parse_fields(v):
                    if no2 == 1 and isinstance(v2, bytes):
                        text = v2.decode("ascii", "ignore")
                        if len(text) == 32:
                            return text
    except roomdata.RoomDataError:
        return None
    return None


def _resource_row(reader: "query.Reader", chat: str, local_id: int):
    con = reader._db("message/message_resource.db")
    chat_row = con.execute("SELECT rowid FROM ChatName2Id WHERE user_name=?", (chat,)).fetchone()
    if not chat_row:
        raise MediaError("media_not_found", f"ChatName2Id 没有 {chat}")
    row = con.execute(
        "SELECT message_local_type, message_create_time, packed_info FROM MessageResourceInfo "
        "WHERE chat_id=? AND message_local_id=?",
        (chat_row[0], local_id),
    ).fetchone()
    if not row:
        raise MediaError("media_not_found", f"{chat}#{local_id} 不在映射库")
    return row


def _file_payload(reader: "query.Reader", chat: str, local_id: int) -> dict | None:
    """49 类文件消息（appmsg type=6）：从消息 XML 取文件名与大小。

    文件不走 message_resource 的 md5 映射：客户端把收到的文件按**原始文件名**落在
    `msg/file/<年-月>/`。找不到消息表或不是文件消息返回 None。文件名来自聊天内容
    （外部可控），一律取 basename 并拒绝目录分隔符，防止路径穿越。
    """
    try:
        con, table = reader._msg_db(chat)
    except query.QueryError:
        return None
    row = con.execute(f"SELECT * FROM {table} WHERE local_id=?", (local_id,)).fetchone()
    if not row:
        return None
    if (int(row["local_type"]) & 0xFFFFFFFF) != 49:
        return None  # 只有 49 类 appmsg 才可能是文件；文本里出现 <type>6</type> 不算
    raw = row["message_content"]
    if isinstance(raw, str):
        raw = raw.encode("utf-8", "replace")
    if not raw:
        return None
    if raw[:4] == b"\x28\xb5\x2f\xfd":
        unpacked = query.zstd_decompress(raw)
        if unpacked is None:  # 帧非法/超限：当作非文件，不抛 AttributeError
            return None
        xml = unpacked.decode("utf-8", "replace")
    else:
        xml = raw.decode("utf-8", "replace")
    if "<type>6</type>" not in xml:
        return None  # 49 类里只有文件（type=6）有本体
    m = re.search(r"<title>(.*?)</title>", xml, re.S)
    if not m:
        return None
    filename = re.sub(r"<!\[CDATA\[|\]\]>", "", m.group(1)).strip()
    if not filename or "/" in filename or "\\" in filename or filename in (".", ".."):
        return None
    filename = os.path.basename(filename)
    tot = re.search(r"<totallen>(\d+)</totallen>", xml)
    return {
        "filename": filename,
        "size": int(tot.group(1)) if tot else None,
        "create_time": int(row["create_time"] or 0),
    }


def _file_candidates(files_root: Path, account: str, payload: dict) -> list[Path]:
    """文件消息的候选路径：先按消息月份，找不到再扫全部月份。

    文件名来自聊天内容，含 `*` `?` `[` 等字符时不能拼进 glob（会命中别的文件），
    这里一律用字面量拼接，逐个月份目录去比对。
    """
    name = payload["filename"]
    base = files_root / account / "msg" / "file"
    out = [base / _month(payload["create_time"]) / name]
    if base.is_dir():
        for d in sorted(base.iterdir()):
            if not d.is_dir():
                continue
            cand = d / name
            if cand not in out:
                out.append(cand)
    return out


def _candidates(files_root: Path, account: str, chat: str, row) -> tuple[list[tuple[Path, str, str]], str]:
    """按优先级返回 ([(路径, kind, variant)], 文件 md5)。"""
    md5 = _file_md5(row["packed_info"])
    if not md5:
        raise MediaError("media_not_found", "packed_info 里没有文件 md5")
    month = _month(row["message_create_time"])
    base_type = int(row["message_local_type"]) & 0xFFFFFFFF
    acct_dir = files_root / account
    out: list[tuple[Path, str, str]] = []
    if base_type in IMAGE_TYPES:
        img = acct_dir / "msg" / "attach" / (hashlib.md5(chat.encode()).hexdigest()) / month / "Img"
        out.append((img / f"{md5}.dat", "image", "original"))
        out.append((img / f"{md5}_h.dat", "image", "original"))
        out.append((img / f"{md5}_t.dat", "image", "thumb"))
    elif base_type in VIDEO_TYPES:
        vid = acct_dir / "msg" / "video" / month
        out.append((vid / f"{md5}.mp4", "video", "original"))
        out.append((vid / f"{md5}_raw.mp4", "video", "original"))
    return out, md5


def locate(
    reader: "query.Reader",
    files_root: Path,
    root: Path,
    chat: str,
    local_id: int,
    *,
    do_sync: bool = True,
) -> dict:
    """完整定位：映射 → 文件 → （图片）解码落 tmp。返回面板要的全部元信息。"""
    from msgdb import sync as sync_mod

    if do_sync:
        passphrase = store.read_passphrase(root)
        with store.SyncLock(root):
            sync_mod.sync(root, files_root, passphrase)

    # 路径 V：语音（local_type=34），数据在已解密的 message/media_N.db → VoiceInfo
    voice_meta = _voice_message(reader, chat, local_id)
    if voice_meta is not None:
        voice_raw = _voice_data(reader, chat, local_id, voice_meta)
        if not voice_raw:
            raise MediaError("media_not_downloaded", f"{chat}#{local_id} 的语音数据不在 media_*.db")
        wav, duration_ms = _silk_to_wav(voice_raw)
        if len(wav) > MEDIA_MAX_MB * 1024 * 1024:
            raise MediaError("media_too_large", f"{len(wav)} B")
        md5 = hashlib.md5(voice_raw).hexdigest()
        tmp = store.tmp_dir(root)
        out = tmp / f"{md5}.wav"
        out.write_bytes(wav)
        try:  # 顺手清扫过期临时文件
            now = time.time()
            for old in tmp.iterdir():
                if old != out and now - old.stat().st_mtime > TMP_MAX_AGE:
                    old.unlink(missing_ok=True)
        except OSError:
            pass
        return {
            "kind": "voice", "variant": "original", "path": str(out), "size": len(wav),
            "mime": "audio/wav", "file_md5": md5,
            "create_time": voice_meta.get("create_time", 0), "duration_ms": duration_ms,
        }

    # 路径 A：message_resource 映射（图片 / 视频）
    row = None
    cands = None
    md5 = ""
    resource_error: query.QueryError | None = None
    try:
        row = _resource_row(reader, chat, local_id)
        cands, md5 = _candidates(files_root, reader.account, chat, row)
    except MediaError as exc:
        if exc.code != "media_not_found":
            raise  # 图片/视频的 media_not_downloaded 直接上报，不进文件分支
    except query.QueryError as exc:
        resource_error = exc  # 映射库缺失/损坏 → 仍尝试文件分支（文件不走映射）

    if cands:
        for path, kind, variant in cands:
            if not path.exists():
                continue
            if kind == "video":
                return {
                    "kind": kind, "variant": variant, "path": str(path), "size": path.stat().st_size,
                    "mime": "video/mp4", "file_md5": md5, "create_time": row["message_create_time"],
                }
            # 图片：V2 解码 → 落 tmp
            blob = path.read_bytes()
            payload = decode_v2(blob, files_root, reader.account)
            if len(payload) > MEDIA_MAX_MB * 1024 * 1024:
                raise MediaError("media_too_large", f"{len(payload)} B")
            guessed = _guess(payload)
            if guessed is None and _is_wxgf(payload):
                converted = _wxgf_to_image(payload)
                if converted is not None:
                    payload = converted
                    guessed = _guess(payload)
            mime, ext = guessed if guessed else ("application/octet-stream", "bin")
            tmp = store.tmp_dir(root)
            out = tmp / f"{md5}.{ext}"
            out.write_bytes(payload)
            try:  # 顺手清扫过期临时文件
                now = time.time()
                for old in tmp.iterdir():
                    if old != out and now - old.stat().st_mtime > TMP_MAX_AGE:
                        old.unlink(missing_ok=True)
            except OSError:
                pass
            return {
                "kind": "image", "variant": variant, "path": str(out), "size": len(payload),
                "mime": mime, "file_md5": md5, "create_time": row["message_create_time"],
            }
        raise MediaError("media_not_downloaded", f"{chat}#{local_id} 的文件不在磁盘上")

    # 路径 B：文件消息（49/appmsg type=6，原始文件名落盘，无 md5 映射）
    info = _file_payload(reader, chat, local_id)
    if info is None:
        if resource_error is not None:
            raise resource_error  # 映射库都读不到，别把「库缺失」误报成 media_not_found
        raise MediaError("media_not_found", f"{chat}#{local_id} 不是媒体或文件消息")
    for path in _file_candidates(files_root, reader.account, info):
        if path.exists():
            size = path.stat().st_size
            if size > MEDIA_MAX_MB * 1024 * 1024:
                raise MediaError("media_too_large", f"{size} B")
            mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
            return {
                "kind": "file", "variant": "original", "path": str(path), "size": size,
                "mime": mime,
                # 句柄绑定的 md5 用「文件名:大小」合成即可：下载端点按 chat+local_id 现场重定位，不信任包裹里的 md5
                "file_md5": hashlib.md5(f"file:{info['filename']}:{size}".encode()).hexdigest(),
                "create_time": info["create_time"], "filename": info["filename"],
            }
    raise MediaError("media_not_downloaded", f"{chat}#{local_id} 的文件不在磁盘上")


def peek(
    reader: "query.Reader",
    files_root: Path,
    chat: str,
    local_id: int,
) -> dict | None:
    """事件流用的轻量版：不解码，只报 kind/size/variant/exists/file_md5。

    缓存里没有映射库（老缓存/首次 sync 前）或映射缺失一律返回 None，事件流照常推消息本体。
    """
    voice_meta = _voice_message(reader, chat, local_id)
    if voice_meta is not None:
        voice_raw = _voice_data(reader, chat, local_id, voice_meta)
        if voice_raw:
            return {
                "kind": "voice", "variant": "original", "size": len(voice_raw),
                "file_md5": hashlib.md5(voice_raw).hexdigest(),
                "create_time": voice_meta.get("create_time", 0), "exists": True,
            }
        return {
            "kind": "voice", "variant": "original", "size": voice_meta.get("voice_size"),
            "file_md5": hashlib.md5(f"voice:{chat}:{local_id}".encode()).hexdigest(),
            "create_time": voice_meta.get("create_time", 0), "exists": False,
        }
    row = None
    cands = None
    md5 = ""
    try:
        row = _resource_row(reader, chat, local_id)
        cands, md5 = _candidates(files_root, reader.account, chat, row)
    except (MediaError, query.QueryError):
        pass  # resource 没有这条 → 尝试文件消息分支
    if cands:
        for path, kind, variant in cands:
            if path.exists():
                return {
                    "kind": kind, "variant": variant, "size": path.stat().st_size,
                    "file_md5": md5, "create_time": row["message_create_time"], "exists": True,
                }
        return {"kind": cands[0][1], "variant": cands[0][2], "size": None,
                "file_md5": md5, "create_time": row["message_create_time"], "exists": False}
    info = _file_payload(reader, chat, local_id)
    if info is None:
        return None
    for path in _file_candidates(files_root, reader.account, info):
        if path.exists():
            return {
                "kind": "file", "variant": "original", "size": path.stat().st_size,
                "file_md5": hashlib.md5(f"file:{info['filename']}:{path.stat().st_size}".encode()).hexdigest(),
                "create_time": info["create_time"], "exists": True,
            }
    return {"kind": "file", "variant": "original", "size": info["size"],
            "file_md5": hashlib.md5(f"file:{info['filename']}:{info['size']}".encode()).hexdigest(),
            "create_time": info["create_time"], "exists": False}


def _wxgf_to_image(payload: bytes) -> bytes | None:
    """wxgf 内部是 HEVC Annex-B：扫起始码交给 ffmpeg 抽首帧；转不出可识别的图片返回 None。

    ffmpeg 的 image2 输出到管道时默认是 JPEG（不是 PNG）；这里按实际输出字节交给 _guess。
    """
    try:
        start = payload.find(b"\x00\x00\x00\x01")
        if start < 0:
            start = payload.find(b"\x00\x00\x01")
        if start < 0:
            return None
        proc = subprocess.run(
            ["ffmpeg", "-loglevel", "error", "-f", "hevc", "-i", "pipe:0", "-frames:v", "1", "-f", "image2", "pipe:1"],
            input=payload[start:], capture_output=True, timeout=15,
        )
        if proc.returncode == 0 and _guess(proc.stdout):
            return proc.stdout
    except Exception:
        pass
    return None
