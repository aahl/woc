#!/usr/bin/env python3
"""账号探测：目录枚举、登录元数据匹配、当前账号猜测。只 stat，不读内容。"""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from msgdb import accounts  # noqa: E402

SECRET = "SHOULD-NOT-LEAK-CONTENT"


def touch(path: Path, content: bytes = b"x") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)


def build(root: Path) -> Path:
    files = root / "files"
    touch(files / "wxid_a_1111" / "db_storage" / "session" / "session.db", SECRET.encode())
    touch(files / "wxid_a_1111" / "db_storage" / "contact" / "contact.db", SECRET.encode())
    touch(files / "wxid_a_1111" / "db_storage" / "message" / "message_0.db", SECRET.encode())
    touch(files / "wxid_a_1111" / "db_storage" / "message" / "message_1.db", SECRET.encode())
    touch(files / "wxid_a_1111" / "db_storage" / "message" / "message_fts.db", SECRET.encode())

    touch(files / "wxid_b_2222" / "db_storage" / "session" / "session.db", SECRET.encode())
    touch(files / "wxid_b_2222" / "db_storage" / "message" / "message_0.db", SECRET.encode())

    touch(files / "all_users" / "login" / "wxid_a" / "key_info.db", SECRET.encode())
    touch(files / "all_users" / "login" / "wxid_b" / "key_info.db", SECRET.encode())

    (root / "plain" / "wxid_a_1111" / "session").mkdir(parents=True, exist_ok=True)
    return files


def set_mtime(path: Path, ts: int) -> None:
    for p in [path, *path.rglob("*")]:
        try:
            os.utime(p, (ts, ts))
        except OSError:
            pass


def main() -> int:
    root = Path(tempfile.mkdtemp(prefix="woc-accounts-"))
    try:
        files = build(root)
        set_mtime(files / "wxid_a_1111", 1_700_000_000)
        set_mtime(files / "wxid_b_2222", 1_700_000_500)

        out = accounts.probe_accounts(root, files)
        assert out["ok"] is True
        assert [a["account"] for a in out["data_accounts"]] == ["wxid_a_1111", "wxid_b_2222"]
        a = out["data_accounts"][0]
        assert a["wxid"] == "wxid_a" and a["login"] is True
        assert a["shards"] == 2, "fts 分片不计数"
        assert a["session"] is True and a["contact"] is True
        assert out["guess"] == {"account": "wxid_b_2222", "reason": "newest_db"}
        assert out["needs_choice"] is True
        assert [x["wxid"] for x in out["login_accounts"]] == ["wxid_a", "wxid_b"]
        assert out["cache_accounts"] == ["wxid_a_1111"]
        print("1. 多账号：按最新写入猜、要求人工确认 ✓")

        # 2) 只剩一个数据账号：自动选中
        shutil.rmtree(files / "wxid_b_2222")
        one = accounts.probe_accounts(root, files)
        assert one["guess"] == {"account": "wxid_a_1111", "reason": "only_data_account"}
        assert one["needs_choice"] is False
        print("2. 单账号：自动选中 ✓")

        # 3) 有数据目录但没登录记录：标记 login=false
        touch(files / "wxid_c_3333" / "db_storage" / "session" / "session.db", SECRET.encode())
        set_mtime(files / "wxid_c_3333", 1_700_000_100)
        orphan = accounts.probe_accounts(root, files)
        c = next(x for x in orphan["data_accounts"] if x["account"] == "wxid_c_3333")
        assert c["login"] is False
        print("3. 无登录记录的数据目录标记为 login=false ✓")

        # 4) 探测只 stat：输出不能包含文件正文
        text = json.dumps(orphan)
        assert SECRET not in text
        print("4. 不读文件内容 ✓")

        # 5) 写入时间相同：不猜
        set_mtime(files / "wxid_a_1111", 1_700_000_100)
        set_mtime(files / "wxid_c_3333", 1_700_000_100)
        tie = accounts.probe_accounts(root, files)
        assert tie["guess"] == {"account": None, "reason": "ambiguous"}
        print("5. 时间并列：不猜，等人选 ✓")

        # 6) wxid 和目录名互相解析
        assert accounts.resolve_account("wxid_a", ["wxid_a_1111"]) == "wxid_a_1111"
        assert accounts.resolve_account("wxid_a_1111", ["wxid_a_1111"]) == "wxid_a_1111"
        try:
            accounts.resolve_account("wxid_z", ["wxid_a_1111"])
            assert False, "missing account should raise"
        except accounts.AccountLookupError as exc:
            assert exc.code == "account_not_found"
        try:
            accounts.resolve_account("wxid_a", ["wxid_a_1111", "wxid_a_2222"])
            assert False, "ambiguous account should raise"
        except accounts.AccountLookupError as exc:
            assert exc.code == "account_ambiguous"
        print("6. wxid ↔ 目录解析，歧义拒绝 ✓")
        return 0
    finally:
        shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
