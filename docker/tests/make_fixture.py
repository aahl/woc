#!/usr/bin/env python3
"""生成解密 / WAL 回放夹具：明文库 + 加密副本 + 一版含两个 salt 段的 WAL。

明文库是手工拼的，不是 sqlite3 建的——SQLCipher 每页尾部要留 80 字节保留区，
而 python 的 sqlite3 没有 `reserve_size`（实测 3.40 / 3.51 都返回 None），
没法直接生成「尾部 80 字节全零」的页。手工拼的库能被 sqlite3 正常打开（测试里会验证）。

WAL 按实测形态构造：
  - 文件里靠前的是**新**段（saltB），靠后的是**旧**段（saltA）；
  - 每段以 db_size != 0 的帧提交；
  - 旧段末尾带一个未提交帧（页 3 的改动），回放时必须丢弃；
  - 新段里带一个 page1 帧（页体前 16 字节是 salt）；
  - 头 salt = 新段 salt + 1（照抄实测里「头 salt 不等于任何帧」的异常）。

用法：
    python3 make_fixture.py --out /tmp/fx [--passphrase <64 hex>]
"""

from __future__ import annotations

import argparse
import json
import struct
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from msgdb import crypto  # noqa: E402

DEFAULT_PASSPHRASE = bytes.fromhex("11" * 32)
SALT_B = (0xBBBBBBBB, 0x11111111)  # 新段
SALT_A = (0xAAAAAAAA, 0x22222222)  # 旧段


def varint(n: int) -> bytes:
    if n < 0:
        raise ValueError("varint 不支持负数")
    groups = [n & 0x7F]
    n >>= 7
    while n:
        groups.append(n & 0x7F)
        n >>= 7
    groups.reverse()
    for i in range(len(groups) - 1):
        groups[i] |= 0x80
    return bytes(groups)


def text_type(s: str) -> tuple[int, bytes]:
    b = s.encode()
    return 13 + 2 * len(b), b


def int_type(n: int) -> tuple[int, bytes]:
    if 0 <= n <= 127:
        return 1, bytes([n])
    raise ValueError("夹具只用到 1 字节整数")


def record(values: list[tuple[int, bytes]]) -> bytes:
    types = b"".join(varint(t) for t, _ in values)
    return varint(len(types) + 1) + types + b"".join(p for _, p in values)


def cell(rowid: int, payload: bytes) -> bytes:
    return varint(len(payload)) + varint(rowid) + payload


def leaf_page(cells: list[bytes], page1: bool = False) -> bytearray:
    page = bytearray(crypto.PAGE_SIZE)
    off = 100 if page1 else 0
    page[off] = 0x0D  # 表叶子页
    struct.pack_into(">H", page, off + 3, len(cells))
    content = crypto.PAGE_SIZE - crypto.RESERVE
    for i, c in enumerate(cells):
        content -= len(c)
        page[content:content + len(c)] = c
        struct.pack_into(">H", page, off + 8 + 2 * i, content)
    struct.pack_into(">H", page, off + 5, content)  # 单元内容区起点
    return page


def page_master() -> bytearray:
    sql_t = "CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)"
    sql_u = "CREATE TABLE u(x TEXT)"
    cells = [
        cell(1, record([text_type("table"), text_type("t"), text_type("t"), int_type(2), text_type(sql_t)])),
        cell(2, record([text_type("table"), text_type("u"), text_type("u"), int_type(3), text_type(sql_u)])),
    ]
    page = leaf_page(cells, page1=True)

    header = bytearray(100)
    header[0:16] = crypto.SQLITE_MAGIC
    struct.pack_into(">H", header, 16, crypto.PAGE_SIZE)
    header[18] = 1  # 写版本：legacy
    header[19] = 1  # 读版本：legacy
    header[20] = crypto.RESERVE
    header[21] = 64
    header[22] = 32
    header[23] = 32
    struct.pack_into(">I", header, 24, 1)        # change counter
    struct.pack_into(">I", header, 28, 3)        # 页数
    struct.pack_into(">I", header, 40, 1)        # schema cookie
    struct.pack_into(">I", header, 44, 4)        # schema format
    struct.pack_into(">I", header, 56, 1)        # UTF-8
    struct.pack_into(">I", header, 92, 1)        # version-valid-for
    struct.pack_into(">I", header, 96, 3040001)  # SQLITE_VERSION_NUMBER
    page[0:100] = header
    return page


def page_t(rows: list[tuple[int, str]]) -> bytearray:
    return leaf_page([cell(rowid, record([(0, b""), text_type(v)])) for rowid, v in rows])


def page_u(x: str) -> bytearray:
    return leaf_page([cell(1, record([text_type(x)]))])


def build_pages(t_rows: list[tuple[int, str]], u_text: str) -> list[bytearray]:
    return [page_master(), page_t(t_rows), page_u(u_text)]


def build_wal(
    pages_by_name: dict[str, bytearray],
    enc_key: bytes,
    mac_key: bytes,
    salt: bytes,
) -> bytes:
    """按实测形态构造 WAL：新段在前、旧段在后，新段尾部带未提交帧。"""
    iv_seed = 0x10

    def frame(pgno: int, db_size: int, seg_salt: tuple[int, int], page: bytearray) -> bytes:
        nonlocal iv_seed
        iv_seed += 1
        iv = bytes([iv_seed]) * crypto.IV_SIZE
        body = crypto.encrypt_page(bytes(page), pgno, enc_key, mac_key, salt, iv)
        return struct.pack(">6I", pgno, db_size, seg_salt[0], seg_salt[1], 0, 0) + body

    out = bytearray()
    # 头：salt 取新段 +1（照抄实测），校验和置 0（本模块不校验）
    out += struct.pack(">8I", 0x377F0682, 3007000, crypto.PAGE_SIZE, 1, SALT_B[0] + 1, SALT_B[1], 0, 0)
    # 新段（当前世代）：page1 + 页 2 的 B 版本 + 提交 + 未提交的页 3 改动
    out += frame(1, 0, SALT_B, pages_by_name["p1"])
    out += frame(2, 3, SALT_B, pages_by_name["t_new"])
    out += frame(3, 0, SALT_B, pages_by_name["u_uncommitted"])
    # 旧段（上一次 checkpoint 的残留）：页 3 的旧改动 + 提交
    out += frame(3, 3, SALT_A, pages_by_name["u_old_segment"])
    return bytes(out)


def main() -> int:
    ap = argparse.ArgumentParser(description="生成解密 / WAL 夹具")
    ap.add_argument("--out", required=True, help="输出目录")
    ap.add_argument("--passphrase", default=DEFAULT_PASSPHRASE.hex(), help="64 位 hex 口令")
    args = ap.parse_args()

    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    passphrase = bytes.fromhex(args.passphrase)
    salt = bytes(range(16))
    enc_key, mac_key = crypto.derive_keys(passphrase, salt)

    old = build_pages([(1, "hello"), (2, "world")], "third page")
    new = build_pages([(1, "hello"), (2, "WAL-B")], "third page")
    uncommitted = build_pages([(1, "hello"), (2, "world")], "UNCOMMITTED")
    old_segment = build_pages([(1, "hello"), (2, "world")], "OLD-SEGMENT")

    plain = b"".join(bytes(p) for p in old)
    encrypted = b"".join(
        crypto.encrypt_page(bytes(p), i + 1, enc_key, mac_key, salt, bytes([i + 1]) * crypto.IV_SIZE)
        for i, p in enumerate(old)
    )

    wal = build_wal(
        {
            "p1": old[0],
            "t_new": new[1],
            "u_uncommitted": uncommitted[2],
            "u_old_segment": old_segment[2],
        },
        enc_key,
        mac_key,
        salt,
    )

    (out / "plain.db").write_bytes(plain)
    (out / "plain_wal.db").write_bytes(b"".join(bytes(p) for p in new))  # 只回放新段的期望值
    # 把旧段也回放进去的错误结果（用于证明「全段回放」会倒退回旧页）
    (out / "plain_wal_all.db").write_bytes(
        bytes(old[0]) + bytes(new[1]) + bytes(old_segment[2])
    )
    (out / "fixture.db").write_bytes(encrypted)
    (out / "fixture.db-wal").write_bytes(wal)
    (out / "fixture.json").write_text(
        json.dumps({"passphrase": passphrase.hex(), "pages": 3, "salt": salt.hex()}, indent=2),
        encoding="utf-8",
    )
    print(f"已生成 {out}/plain.db、fixture.db、fixture.db-wal、plain_wal.db")
    return 0


if __name__ == "__main__":
    sys.exit(main())
