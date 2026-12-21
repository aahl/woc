#!/usr/bin/env python3
"""wal.py 的夹具测试：只回放当前世代、未提交帧丢弃、page1 帧、rollback 版本位。"""

from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from msgdb import crypto, wal  # noqa: E402


def main() -> int:
    out = Path(tempfile.mkdtemp(prefix="woc-wal-"))
    subprocess.run([sys.executable, str(HERE / "make_fixture.py"), "--out", str(out)], check=True)

    plain = (out / "plain.db").read_bytes()
    expected = (out / "plain_wal.db").read_bytes()
    expected_all = (out / "plain_wal_all.db").read_bytes()
    encrypted = (out / "fixture.db").read_bytes()
    wal_blob = (out / "fixture.db-wal").read_bytes()
    passphrase = bytes.fromhex(json.loads((out / "fixture.json").read_text())["passphrase"])

    decrypted = crypto.decrypt_database(encrypted, passphrase)
    assert decrypted == plain

    # 1) 只回放当前世代（文件最前面那段）
    replayed, stats = wal.replay(decrypted, wal_blob, passphrase, encrypted[:16])
    assert replayed == expected, "只回放当前世代的结果与期望不一致"
    assert stats.segments == 2, stats
    assert stats.applied_frames == 2, stats
    assert stats.dropped_frames == 2, stats  # 新段尾部的未提交帧 + 整段旧段
    print(f"1. 只回放当前世代（段 {stats.segments}、应用 {stats.applied_frames} 帧、丢弃 {stats.dropped_frames} 帧）✓")

    # 2) 把旧段也回放进去会倒退回旧页——这就是不能「全段回放」的原因
    all_segments, _ = wal.replay(decrypted, wal_blob, passphrase, encrypted[:16], mode="all_old_to_new")
    assert all_segments == expected_all, "全段回放应当倒退回旧段内容"
    assert all_segments != expected
    print("2. 全段回放确实倒退回旧页（对照成立）✓")

    # 3) 结果能被 sqlite3 打开，且是新版本、未提交帧没有生效
    path = out / "replayed.db"
    path.write_bytes(replayed)
    con = sqlite3.connect(path)
    assert con.execute("SELECT v FROM t ORDER BY id").fetchall() == [("hello",), ("WAL-B",)]
    assert con.execute("SELECT x FROM u").fetchall() == [("third page",)], "未提交帧被应用了"
    assert con.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    con.close()
    print("3. 回放结果可查询、未提交帧已丢弃 ✓")

    # 4) page1 的读写版本位要改成 rollback，否则 sqlite3 会去找 -wal
    assert replayed[18] == 1 and replayed[19] == 1
    print("4. page1 版本位已改为 rollback ✓")

    print("全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
