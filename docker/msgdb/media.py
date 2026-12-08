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
import subprocess
import time
from pathlib import Path

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from msgdb import query, roomdata, store

MEDIA_MAX_MB = 10
TMP_MAX_AGE = 24 * 3600
IMAGE_TYPES = {3}
VIDEO_TYPES = {43}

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


def decode_v2(blob: bytes, files_root: Path, account: str) -> bytes:
    """解一个 V2 图片容器；失败抛 MediaError（调用方决定是否试下一个文件）。"""
    if blob[:6] != b"\x07\x08V2\x08\x07":
        raise MediaError("v2_bad_magic", f"头 {blob[:6].hex()}")
    aes_size = int.from_bytes(blob[6:10], "little")
    xor_size = int.from_bytes(blob[10:14], "little")
    if len(blob) != 15 + aes_size + 16 + xor_size:
        raise MediaError("v2_bad_length", f"{len(blob)} != 15+{aes_size}+16+{xor_size}")
    errors = []
    for _code, key, xor in _image_keys(files_root, account):
        try:
            c = Cipher(algorithms.AES(key), modes.ECB()).decryptor()
            head = c.update(blob[15:15 + aes_size + 16]) + c.finalize()
            payload = head + bytes(b ^ xor for b in blob[15 + aes_size + 16:])
            if _guess(payload):
                return payload
            errors.append(key[:4].hex())
        except Exception as exc:  # 密钥错误时解密本身不抛，靠魔数判定
            errors.append(str(exc))
    keys = _image_keys(files_root, account)
    raise MediaError("v2_decode_failed", f"试了 {len(keys)} 把密钥: {errors}")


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

    row = _resource_row(reader, chat, local_id)
    cands, md5 = _candidates(files_root, reader.account, chat, row)
    for path, kind, variant in cands:
        if not path.exists():
            continue
        if kind == "video":
            mime = "video/mp4"
            return {
                "kind": kind, "variant": variant, "path": str(path), "size": path.stat().st_size,
                "mime": mime, "file_md5": md5, "create_time": row["message_create_time"],
            }
        # 图片：V2 解码 → 落 tmp
        blob = path.read_bytes()
        payload = decode_v2(blob, files_root, reader.account)
        if len(payload) > MEDIA_MAX_MB * 1024 * 1024:
            raise MediaError("media_too_large", f"{len(payload)} B")
        guessed = _guess(payload)
        mime, ext = guessed if guessed else ("application/octet-stream", "bin")
        if mime == "application/octet-stream" and b"wxgf" in payload[:16]:
            payload, mime, ext = _wxgf_to_png(payload), "image/png", "png"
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


def peek(
    reader: "query.Reader",
    files_root: Path,
    chat: str,
    local_id: int,
) -> dict | None:
    """事件流用的轻量版：不解码，只报 kind/size/variant/exists/file_md5。

    缓存里没有映射库（老缓存/首次 sync 前）或映射缺失一律返回 None，事件流照常推消息本体。
    """
    try:
        row = _resource_row(reader, chat, local_id)
        cands, md5 = _candidates(files_root, reader.account, chat, row)
    except (MediaError, query.QueryError):
        return None
    for path, kind, variant in cands:
        if path.exists():
            return {
                "kind": kind, "variant": variant, "size": path.stat().st_size,
                "file_md5": md5, "create_time": row["message_create_time"], "exists": True,
            }
    first = cands[0][1] if cands else None
    if first:
        return {"kind": first, "variant": cands[0][2], "size": None,
                "file_md5": md5, "create_time": row["message_create_time"], "exists": False}
    return None


def _wxgf_to_png(payload: bytes) -> bytes:
    """wxgf 内部是 HEVC Annex-B：扫起始码交给 ffmpeg 抽首帧；失败原样返回。"""
    try:
        import io

        start = payload.find(b"\x00\x00\x00\x01")
        if start < 0:
            start = payload.find(b"\x00\x00\x01")
        if start < 0:
            return payload
        proc = subprocess.run(
            ["ffmpeg", "-loglevel", "error", "-f", "hevc", "-i", "pipe:0", "-frames:v", "1", "-f", "image2", "pipe:1"],
            input=payload[start:], capture_output=True, timeout=15,
        )
        if proc.returncode == 0 and proc.stdout.startswith(b"\x89PNG"):
            return proc.stdout
        _ = io  # noqa
    except Exception:
        pass
    return payload
