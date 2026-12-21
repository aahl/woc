#!/usr/bin/env python3
"""缓存层与 CLI 的夹具测试：首次 sync、增量跳过、变更重解、锁、probe。"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from msgdb import store, sync  # noqa: E402


def main() -> int:
    out = Path(tempfile.mkdtemp(prefix="woc-sync-"))
    subprocess.run([sys.executable, str(HERE / "make_fixture.py"), "--out", str(out)], check=True)
    passphrase = bytes.fromhex(json.loads((out / "fixture.json").read_text())["passphrase"])

    files = out / "xwechat_files"
    db_storage = files / "wxid_test" / "db_storage"
    (db_storage / "session").mkdir(parents=True)
    src = db_storage / "session" / "session.db"
    src.write_bytes((out / "fixture.db").read_bytes())
    Path(str(src) + "-wal").write_bytes((out / "fixture.db-wal").read_bytes())

    root = out / ".woc-msgdb"
    store.write_passphrase(root, passphrase)

    # 1) 首次同步：解密 + 回放，落到 plain/<账号>/<库>
    result = sync.sync(root, files, passphrase)
    assert result["ok"] and result["synced"] == ["wxid_test/session/session.db"], result
    cached = root / "plain" / "wxid_test" / "session" / "session.db"
    assert cached.read_bytes() == (out / "plain_wal.db").read_bytes(), "缓存内容与期望不一致"
    assert oct(cached.stat().st_mode & 0o777) == "0o600"
    print("1. 首次同步并回放正确 ✓")

    # 2) 再跑一次：源没变，应全部跳过
    again = sync.sync(root, files, passphrase)
    assert again["skipped"] == ["wxid_test/session/session.db"] and not again["synced"], again
    print("2. 增量判定生效（未变更跳过）✓")

    # 3) 改 mtime：应重新解密
    time.sleep(0.01)
    os.utime(src, None)
    changed = sync.sync(root, files, passphrase)
    assert changed["synced"] == ["wxid_test/session/session.db"], changed
    print("3. 变更后重新解密 ✓")

    # 4) 锁：已持有时再拿应当报 db_busy
    with store.SyncLock(root):
        try:
            with store.SyncLock(root):
                raise AssertionError("第二次拿锁没有失败")
        except store.StoreError as exc:
            assert exc.code == "db_busy"
    print("4. 并发锁生效 ✓")

    # 5) probe 报告
    info = sync.probe(root, files)
    assert info["passphrase"] and info["accounts"] == ["wxid_test"]
    assert info["dbs"][0]["cached"] is True and info["dbs"][0]["pages"] == 3
    print("5. probe 状态正确 ✓")

    print("全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
