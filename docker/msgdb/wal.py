"""WAL 回放（微信 4.x / WCDB 的 salt 分段行为）。

标准 SQLite 的「帧 salt 必须等于头 salt」在微信的 WAL 上不成立（实测 18 个 WAL、
2561 帧，命中 0）。实测规律是：

- 一个 WAL 里混着 2–6 段**连续 salt**，salt1 是递增计数器，**越靠文件开头的段越新**；
  头 salt = 第一段 salt1 + 1（18/18 个 WAL 都成立）；
- 只有**第一段**是当前世代；更靠后的段是上一次 checkpoint 之前的残留，内容已经落进主库，
  再回放会把那些页倒退回旧内容（实测：`general` / `head_image` / `contact` 会直接损坏）；
- 段内按帧序，最后一个 `db_size != 0` 的帧是提交点，其后的帧丢弃；
- page1 帧的页体前 16 字节是 salt，按 page1 公式解；
- 回放结果把 page1 的读写版本位改成 1（rollback 模式），避免 sqlite3 只读打开时去找 -wal。

对照实验（2026-12-08，8 个真实库）：「只回放第一段」全部 integrity_check 通过；
「全段旧→新」在 general/head_image/contact 上损坏；「全段新→旧」在 session/favorite/contact 上损坏。
"""

from __future__ import annotations

import struct
from dataclasses import dataclass

from msgdb import crypto

WAL_HEADER_SIZE = 32
FRAME_HEADER_SIZE = 24
WAL_MAGICS = (0x377F0682, 0x377F0683)

#: newest = 只回放当前世代（默认）；其余两个只用于对照实验
MODES = ("newest", "all_old_to_new", "all_new_to_old")


class WalError(Exception):
    """WAL 结构不对或帧校验失败。"""


@dataclass(frozen=True)
class WalHeader:
    page_size: int
    salt: tuple[int, int]
    checkpoint_seq: int
    magic: int


@dataclass(frozen=True)
class Frame:
    index: int
    pgno: int
    db_size: int
    salt: tuple[int, int]
    body: bytes


@dataclass(frozen=True)
class ReplayStats:
    segments: int
    applied_frames: int
    dropped_frames: int
    last_salt: tuple[int, int]
    db_pages: int


def parse(blob: bytes) -> tuple[WalHeader, list[Frame]]:
    if len(blob) < WAL_HEADER_SIZE:
        raise WalError("WAL 头不完整")
    magic, _version, page_size, seq, s1, s2, _c1, _c2 = struct.unpack(">8I", blob[:WAL_HEADER_SIZE])
    if magic not in WAL_MAGICS:
        raise WalError(f"WAL magic 不对：{magic:#x}")
    if page_size <= 0 or page_size & (page_size - 1):
        raise WalError(f"WAL 页大小不对：{page_size}")
    header = WalHeader(page_size=page_size, salt=(s1, s2), checkpoint_seq=seq, magic=magic)

    frames: list[Frame] = []
    off = WAL_HEADER_SIZE
    index = 0
    while off + FRAME_HEADER_SIZE + page_size <= len(blob):
        pgno, db_size, fs1, fs2, _fc1, _fc2 = struct.unpack(
            ">6I", blob[off:off + FRAME_HEADER_SIZE]
        )
        if pgno == 0:  # 尾部填充
            break
        frames.append(
            Frame(
                index=index,
                pgno=pgno,
                db_size=db_size,
                salt=(fs1, fs2),
                body=blob[off + FRAME_HEADER_SIZE:off + FRAME_HEADER_SIZE + page_size],
            )
        )
        off += FRAME_HEADER_SIZE + page_size
        index += 1
    return header, frames


def split_segments(frames: list[Frame]) -> list[list[Frame]]:
    """按 salt 做连续分段（不是简单去重分组）。"""
    segments: list[list[Frame]] = []
    for frame in frames:
        if not segments or segments[-1][-1].salt != frame.salt:
            segments.append([frame])
        else:
            segments[-1].append(frame)
    return segments


def replay(
    db: bytes,
    wal: bytes,
    passphrase: bytes,
    salt: bytes,
    mode: str = "newest",
) -> tuple[bytes, ReplayStats]:
    """把 WAL 回放到已解密的库上。

    `salt` 是加密库 page1 的前 16 字节（解密后拿不到，必须由调用方传入）。
    mode="newest" 是实测结论；"all_old_to_new" / "all_new_to_old" 只用于对照实验。
    """
    header, frames = parse(wal)
    page_size = header.page_size
    if len(db) % page_size:
        raise WalError(f"库长度 {len(db)} 不是页大小 {page_size} 的整数倍")
    if not frames:
        return db, ReplayStats(0, 0, 0, header.salt, len(db) // page_size)

    enc_key, mac_key = crypto.derive_keys(passphrase, salt)
    pages = [bytearray(db[i:i + page_size]) for i in range(0, len(db), page_size)]

    segments = split_segments(frames)
    if mode == "newest":
        first_salt = segments[0][0].salt[0]
        if any(seg[0].salt[0] > first_salt for seg in segments[1:]):
            raise WalError("段 salt 不是从新到旧递减，无法判断当前世代")
        chosen = segments[:1]
        dropped = sum(len(seg) for seg in segments[1:])
    elif mode == "all_old_to_new":
        chosen = list(reversed(segments))
        dropped = 0
    elif mode == "all_new_to_old":
        chosen = list(segments)
        dropped = 0
    else:
        raise ValueError(f"未知的段序：{mode}")

    applied = 0
    for segment in chosen:
        commits = [i for i, f in enumerate(segment) if f.db_size]
        if not commits:
            dropped += len(segment)
            continue
        last = commits[-1]
        dropped += len(segment) - 1 - last
        for frame in segment[:last + 1]:
            if not crypto.verify_page(frame.body, frame.pgno, mac_key):
                raise WalError(f"帧 {frame.index}（页 {frame.pgno}）HMAC 校验失败")
            plain = crypto.decrypt_page(frame.body, frame.pgno, enc_key)
            while len(pages) < frame.pgno:
                pages.append(bytearray(page_size))
            pages[frame.pgno - 1] = bytearray(plain)
            applied += 1
        want = segment[last].db_size
        if want < len(pages):
            del pages[want:]
        elif want > len(pages):
            pages.extend(bytearray(page_size) for _ in range(want - len(pages)))

    out = bytearray(b"".join(pages))
    if bytes(out[:16]) == crypto.SQLITE_MAGIC:
        out[18] = 1  # 写版本：legacy
        out[19] = 1  # 读版本：legacy
    return bytes(out), ReplayStats(
        segments=len(segments),
        applied_frames=applied,
        dropped_frames=dropped,
        last_salt=header.salt,
        db_pages=len(pages),
    )
