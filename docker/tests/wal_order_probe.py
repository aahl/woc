#!/usr/bin/env python3
"""WAL 段序对照实验（P1 门禁）。

对真实库里带 -wal 的每个库，分别按三种方式回放，比较 integrity_check：
  newest          只回放文件最前面的段（当前世代）——本项目的默认规则
  all_old_to_new  文档早期假设：从末尾段向开头段应用
  all_new_to_old  反向对照

结论（2026-12-08，8 个库）：只有 newest 全部通过；另两种都会把部分库弄坏。

用法（实例内）：
    python3 wal_order_probe.py [--db-glob ...] [--limit N]
口令从 /config/.woc-msgdb/passphrase 读。
"""

from __future__ import annotations

import argparse
import glob
import sqlite3
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from msgdb import crypto, wal  # noqa: E402


def integrity(blob: bytes) -> str:
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "x.db"
        path.write_bytes(blob)
        try:
            con = sqlite3.connect(path)
            row = con.execute("PRAGMA integrity_check").fetchone()
            con.close()
            return (row[0] if row else "?")[:24]
        except sqlite3.DatabaseError:
            return "MALFORMED"


def main() -> int:
    ap = argparse.ArgumentParser(description="WAL 段序对照实验")
    ap.add_argument("--db-glob", default="/config/xwechat_files/*/db_storage/*/*.db")
    ap.add_argument("--passphrase-file", default="/config/.woc-msgdb/passphrase")
    ap.add_argument("--limit", type=int, default=0, help="只跑前 N 个带 WAL 的库")
    args = ap.parse_args()

    passphrase = bytes.fromhex(Path(args.passphrase_file).read_text().strip())
    rows = []
    for db in sorted(Path(p) for p in glob.glob(args.db_glob)):
        wal_path = Path(str(db) + "-wal")
        if not wal_path.exists() or wal_path.stat().st_size <= wal.WAL_HEADER_SIZE:
            continue
        blob = db.read_bytes()
        wal_blob = wal_path.read_bytes()
        try:
            plain = crypto.decrypt_database(blob, passphrase)
        except crypto.PageError as exc:
            rows.append((db.name, "-", f"解密失败: {exc}", "", ""))
            continue

        results = {}
        stats = None
        for mode in ("newest", "all_old_to_new", "all_new_to_old"):
            try:
                out, st = wal.replay(plain, wal_blob, passphrase, blob[:16], mode=mode)
                results[mode] = integrity(out)
                stats = stats or st
            except wal.WalError as exc:
                results[mode] = f"ERR {exc}"

        rows.append(
            (
                db.name,
                f"{stats.segments}段/{stats.applied_frames}帧" if stats else "-",
                results["newest"],
                results["all_old_to_new"],
                results["all_new_to_old"],
            )
        )
        if args.limit and len(rows) >= args.limit:
            break

    print(f"{'库':26} {'结构':12} {'newest':26} {'旧→新':26} {'新→旧':26}")
    for name, structure, newest, old_new, new_old in rows:
        print(f"{name:26} {structure:12} {newest:26} {old_new:26} {new_old:26}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
