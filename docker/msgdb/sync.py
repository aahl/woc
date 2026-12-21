"""扫描账号目录、解密、回放 WAL、写缓存、更新状态。

只处理需要的库：session / contact / message_N（跳过 *_fts）、
message/message_resource.db（媒体映射，见 doc §15）与 message/media_N.db（语音数据）。
"""

from __future__ import annotations

import os
import struct
import time
from pathlib import Path

from msgdb import accounts as accounts_mod, crypto, store, wal

MIB = 1024 * 1024
WANTED_EXACT = {"session/session.db", "contact/contact.db", "message/message_resource.db"}


def discover_accounts(files: Path) -> list[str]:
    if not files.is_dir():
        return []
    return sorted(p.name for p in files.iterdir() if (p / "db_storage").is_dir())


def wanted(rel: Path) -> bool:
    text = rel.as_posix()
    if text in WANTED_EXACT:
        return True
    if text.startswith("message/message_") and text.endswith(".db"):
        name = rel.name
        return "_fts" not in name and "resource" not in name
    if text.startswith("message/media_") and text.endswith(".db"):
        return rel.name[len("media_") : -len(".db")].isdigit()
    return False


def list_dbs(db_storage: Path) -> list[Path]:
    return [p.relative_to(db_storage) for p in sorted(db_storage.rglob("*.db")) if wanted(p.relative_to(db_storage))]


def _wal_salt(wal_path: Path) -> int:
    try:
        with wal_path.open("rb") as fh:
            head = fh.read(wal.WAL_HEADER_SIZE)
    except OSError:
        return 0
    if len(head) < wal.WAL_HEADER_SIZE:
        return 0
    return struct.unpack(">I", head[16:20])[0]  # salt1


def signature(src: Path, wal_path: Path) -> tuple[int, int, int, int]:
    st = src.stat()
    wal_size = wal_path.stat().st_size if wal_path.exists() else 0
    return (st.st_size, st.st_mtime_ns, wal_size, _wal_salt(wal_path) if wal_size else 0)


def sync(
    root: Path,
    files: Path,
    passphrase: bytes,
    *,
    account: str | None = None,
    force: bool = False,
    cache_mb: int = 512,
    max_db_mb: int = 1024,
) -> dict:
    accounts = discover_accounts(files)
    if account is not None:
        try:
            account = accounts_mod.resolve_account(account, accounts)
        except accounts_mod.AccountLookupError as exc:
            raise store.StoreError(exc.code, exc.message) from None
        accounts = [account]

    store.ensure_dirs(root)
    state = store.load_state(root)
    state.setdefault("dbs", {})
    synced, skipped, errors = [], [], []
    written: set[Path] = set()

    for acct in accounts:
        db_storage = files / acct / "db_storage"
        for rel in list_dbs(db_storage):
            key = f"{acct}/{rel.as_posix()}"
            src = db_storage / rel
            wal_path = Path(str(src) + "-wal")
            try:
                sig = signature(src, wal_path)
            except OSError as exc:
                errors.append({"db": key, "error": "io_error", "message": str(exc)})
                continue

            prev = state["dbs"].get(key)
            if not force and prev and prev.get("sig") == list(sig):
                skipped.append(key)
                continue

            if src.stat().st_size > max_db_mb * MIB:
                errors.append({"db": key, "error": "db_too_large", "message": f"{src.stat().st_size} B"})
                continue

            try:
                blob = src.read_bytes()
                plain = crypto.decrypt_database(blob, passphrase)
                stats = None
                if sig[2] > wal.WAL_HEADER_SIZE:
                    plain, stats = wal.replay(plain, wal_path.read_bytes(), passphrase, blob[:16])
            except crypto.PageError as exc:
                errors.append({"db": key, "error": "key_stale", "message": str(exc)})
                continue
            except wal.WalError as exc:
                errors.append({"db": key, "error": "wal_layout_unknown", "message": str(exc)})
                continue
            except OSError as exc:
                errors.append({"db": key, "error": "io_error", "message": str(exc)})
                continue

            need = len(plain) + 16 * MIB
            if store.free_bytes(store.plain_root(root)) < need:
                errors.append({"db": key, "error": "disk_full", "message": f"需要 {need} B"})
                continue

            dest = store.plain_root(root) / acct / rel
            dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            tmp = dest.with_suffix(".tmp")
            tmp.write_bytes(plain)
            os.chmod(tmp, 0o600)
            os.replace(tmp, dest)
            written.add(dest)

            state["dbs"][key] = {
                "sig": list(sig),
                "pages": len(plain) // crypto.PAGE_SIZE,
                "plain_size": len(plain),
                "decrypted_at": int(time.time()),
                "wal_segments": stats.segments if stats else 0,
                "wal_applied_frames": stats.applied_frames if stats else 0,
                "wal_dropped_frames": stats.dropped_frames if stats else 0,
            }
            synced.append(key)

    state["updated_at"] = int(time.time())
    store.save_state(root, state)
    evicted = store.evict_lru(store.plain_root(root), cache_mb * MIB, written)
    return {
        "ok": True,
        "accounts": accounts,
        "synced": synced,
        "skipped": skipped,
        "errors": errors,
        "evicted": [str(p) for p in evicted],
        "cache_bytes": store.tree_size(store.plain_root(root)),
    }


def probe(root: Path, files: Path) -> dict:
    accounts = discover_accounts(files)
    state = store.load_state(root)
    dbs = []
    for acct in accounts:
        db_storage = files / acct / "db_storage"
        for rel in list_dbs(db_storage):
            src = db_storage / rel
            wal_path = Path(str(src) + "-wal")
            entry = state["dbs"].get(f"{acct}/{rel.as_posix()}", {})
            dbs.append(
                {
                    "account": acct,
                    "db": rel.as_posix(),
                    "size": src.stat().st_size if src.exists() else 0,
                    "wal_size": wal_path.stat().st_size if wal_path.exists() else 0,
                    "cached": (store.plain_root(root) / acct / rel).exists(),
                    "pages": entry.get("pages"),
                    "decrypted_at": entry.get("decrypted_at"),
                }
            )
    return {
        "ok": True,
        "root": str(root),
        "passphrase": store.passphrase_path(root).exists(),
        "accounts": accounts,
        "dbs": dbs,
        "cache_bytes": store.tree_size(store.plain_root(root)),
        "lock": (root / "sync.lock").exists(),
    }
