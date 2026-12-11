"""账号探测：只做目录 stat，不解密、不读文件内容。

给「首次启用智能体时绑定哪个账号」用。真实实例上同时可能存在：
- `xwechat_files/<account>/db_storage`：解密数据目录（account 带 4 位 hex 后缀）；
- `xwechat_files/all_users/login/<wxid>`：登录元数据（wxid 不带后缀）。

输出只包含目录名、时间、大小和匹配关系，不包含任何文件内容。
"""

from __future__ import annotations

import re
from pathlib import Path

ACCOUNT_SUFFIX_RE = re.compile(r"_[0-9a-f]{4}$", re.IGNORECASE)


def wxid_of(account: str) -> str:
    """账号目录名去掉 4 位 hex 实例后缀。"""
    return ACCOUNT_SUFFIX_RE.sub("", account)


class AccountLookupError(Exception):
    """账号解析失败：code 为 account_not_found / account_ambiguous。"""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def resolve_account(value: str, accounts: list[str]) -> str:
    """把 wxid 或目录名解析成实际目录名；歧义或找不到抛 AccountLookupError。"""
    if value in accounts:
        return value
    matches = [name for name in accounts if wxid_of(name) == value]
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise AccountLookupError("account_ambiguous", f"账号 {value} 对应多个目录：{', '.join(matches)}")
    raise AccountLookupError("account_not_found", f"账号 {value} 没有缓存")


def _newest_db(db_storage: Path) -> tuple[int, int]:
    """(最新 .db 的 mtime, 全部 .db 总字节)。只 stat，不打开。"""
    newest = 0
    total = 0
    for path in db_storage.rglob("*.db"):
        try:
            st = path.stat()
        except OSError:
            continue
        total += st.st_size
        newest = max(newest, int(st.st_mtime))
    return newest, total


def _shards(db_storage: Path) -> int:
    msg = db_storage / "message"
    if not msg.is_dir():
        return 0
    return sum(1 for p in msg.glob("message_*.db") if "_fts" not in p.name)


def _login_accounts(files: Path) -> list[dict]:
    base = files / "all_users" / "login"
    if not base.is_dir():
        return []
    out: list[dict] = []
    for d in sorted(base.iterdir()):
        if not d.is_dir():
            continue
        key = d / "key_info.db"
        wal = Path(str(key) + "-wal")
        try:
            dir_mtime = int(d.stat().st_mtime)
            key_mtime = int(key.stat().st_mtime) if key.exists() else None
            key_bytes = key.stat().st_size if key.exists() else None
            wal_bytes = wal.stat().st_size if wal.exists() else 0
        except OSError:
            continue
        out.append(
            {
                "wxid": d.name,
                "dir_mtime": dir_mtime,
                "key_mtime": key_mtime,
                "key_bytes": key_bytes,
                "wal_bytes": wal_bytes,
            }
        )
    return out


def _data_accounts(files: Path) -> list[dict]:
    out: list[dict] = []
    for d in sorted(files.iterdir()):
        if d.name == "all_users" or not d.is_dir():
            continue
        db_storage = d / "db_storage"
        if not db_storage.is_dir():
            continue
        try:
            storage_mtime = int(db_storage.stat().st_mtime)
        except OSError:
            continue
        newest, total = _newest_db(db_storage)
        out.append(
            {
                "account": d.name,
                "wxid": wxid_of(d.name),
                "db_storage_mtime": storage_mtime,
                "newest_db_mtime": newest,
                "db_bytes": total,
                "shards": _shards(db_storage),
                "session": (db_storage / "session" / "session.db").exists(),
                "contact": (db_storage / "contact" / "contact.db").exists(),
            }
        )
    return out


def _cache_accounts(root: Path) -> list[str]:
    plain = root / "plain"
    if not plain.is_dir():
        return []
    return sorted(p.name for p in plain.iterdir() if p.is_dir())


def probe_accounts(root: Path, files: Path) -> dict:
    data = _data_accounts(files)
    login = _login_accounts(files)
    login_names = {item["wxid"] for item in login}
    for item in data:
        item["login"] = item["wxid"] in login_names

    guess: str | None = None
    reason = "no_data_account"
    if len(data) == 1:
        guess, reason = data[0]["account"], "only_data_account"
    elif len(data) > 1:
        ranked = sorted(data, key=lambda x: x["newest_db_mtime"], reverse=True)
        top, second = ranked[0], ranked[1]
        if top["newest_db_mtime"] > second["newest_db_mtime"]:
            guess, reason = top["account"], "newest_db"
        else:
            reason = "ambiguous"

    return {
        "ok": True,
        "files_root": str(files),
        "data_accounts": data,
        "login_accounts": login,
        "cache_accounts": _cache_accounts(root),
        "guess": {"account": guess, "reason": reason},
        # 多个数据账号时必须人工确认，不自动绑定
        "needs_choice": len(data) > 1,
    }
