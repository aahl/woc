#!/usr/bin/env python3
"""crypto.py 的夹具测试：解密逐字节还原、sqlite3 可查询、篡改/错口令必须报错。"""

from __future__ import annotations

import json
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from msgdb import crypto  # noqa: E402


def main() -> int:
    out = Path(tempfile.mkdtemp(prefix="woc-fixture-"))
    subprocess.run(
        [sys.executable, str(HERE / "make_fixture.py"), "--out", str(out)],
        check=True,
    )
    plain = (out / "plain.db").read_bytes()
    fixture = (out / "fixture.db").read_bytes()
    passphrase = bytes.fromhex(json.loads((out / "fixture.json").read_text())["passphrase"])

    # 1) 明文库本身必须是 sqlite3 能读的
    con = sqlite3.connect(out / "plain.db")
    assert con.execute("SELECT v FROM t ORDER BY id").fetchall() == [("hello",), ("world",)]
    assert con.execute("SELECT x FROM u").fetchall() == [("third page",)]
    assert con.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    con.close()
    print("1. 明文库可读 ✓")

    # 2) 解密逐字节还原
    decrypted = crypto.decrypt_database(fixture, passphrase)
    assert decrypted == plain, "解密结果与明文不一致"
    print("2. 解密逐字节还原 ✓")

    # 3) 解出来的库能被 sqlite3 查询
    dec_path = out / "decrypted.db"
    dec_path.write_bytes(decrypted)
    con = sqlite3.connect(dec_path)
    assert con.execute("SELECT v FROM t ORDER BY id").fetchall() == [("hello",), ("world",)]
    assert con.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    con.close()
    print("3. 解出的库可查询 ✓")

    # 4) 篡改任意一页必须被发现
    broken = bytearray(fixture)
    broken[crypto.PAGE_SIZE + 100] ^= 0xFF
    try:
        crypto.decrypt_database(bytes(broken), passphrase)
    except crypto.PageError:
        print("4. 篡改被 HMAC 拦下 ✓")
    else:
        raise AssertionError("篡改没有被发现")

    # 5) 错口令必须报错，且不能返回半截数据
    try:
        crypto.decrypt_database(fixture, bytes(32))
    except crypto.PageError:
        print("5. 错口令被拦下 ✓")
    else:
        raise AssertionError("错口令没有被发现")

    print("全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
