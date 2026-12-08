"""CLI：python3 -m msgdb probe|sync|key verify。"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from msgdb import crypto, store, sync as sync_mod


def _emit(payload: dict, code: int = 0) -> int:
    print(json.dumps(payload, ensure_ascii=False))
    return code


def _verify_passphrase(files: Path, passphrase: bytes, limit: int = 3) -> dict:
    """用真实库的首页 HMAC 校验口令；至少 1 个通过才算有效。"""
    targets = []
    for pattern in ("*/db_storage/session/session.db", "*/db_storage/contact/contact.db", "*/db_storage/message/message_0.db"):
        targets.extend(sorted(files.glob(pattern)))
    ok = 0
    checked = 0
    for path in targets[:limit]:
        try:
            head = path.read_bytes()[: crypto.PAGE_SIZE]
        except OSError:
            continue
        checked += 1
        enc_key, mac_key = crypto.derive_keys(passphrase, head[:16])
        if crypto.verify_page(head, 1, mac_key):
            ok += 1
    return {"checked": checked, "passed": ok}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="msgdb", description="微信本地库只读工具")
    ap.add_argument("--root", help="缓存目录（默认 /config/.woc-msgdb）")
    ap.add_argument("--files", help="xwechat_files 目录（默认 /config/xwechat_files）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("probe", help="探测账号、库与缓存状态")

    sp = sub.add_parser("sync", help="解密变更的库到缓存")
    sp.add_argument("--account", help="只同步指定账号")
    sp.add_argument("--force", action="store_true", help="忽略变更判定，全部重解")
    sp.add_argument("--cache-mb", type=int, default=512)
    sp.add_argument("--max-db-mb", type=int, default=1024)

    kp = sub.add_parser("key", help="口令管理")
    kp.add_argument("action", choices=["verify"])
    kp.add_argument("--raw", help="原始 32 字节口令文件；校验通过后写入缓存目录")

    args = ap.parse_args(argv)
    root = Path(args.root) if args.root else store.root_dir()
    files = Path(args.files) if args.files else store.files_root()

    try:
        if args.cmd == "probe":
            return _emit(sync_mod.probe(root, files))

        if args.cmd == "sync":
            passphrase = store.read_passphrase(root)
            with store.SyncLock(root):
                result = sync_mod.sync(
                    root,
                    files,
                    passphrase,
                    account=args.account,
                    force=args.force,
                    cache_mb=args.cache_mb,
                    max_db_mb=args.max_db_mb,
                )
            return _emit(result)

        if args.cmd == "key":
            if args.raw:
                raw = Path(args.raw).read_bytes()
                if len(raw) != crypto.KEY_SIZE:
                    return _emit({"ok": False, "error": "key_invalid", "message": f"长度 {len(raw)}"}, 1)
                check = _verify_passphrase(files, raw)
                if not check["passed"]:
                    return _emit({"ok": False, "error": "key_invalid", "message": "首页 HMAC 全部不通过"}, 1)
                store.write_passphrase(root, raw)
                return _emit({"ok": True, "written": True, **check})
            passphrase = store.read_passphrase(root)
            check = _verify_passphrase(files, passphrase)
            return _emit({"ok": check["passed"] > 0, **check}, 0 if check["passed"] else 1)

        return _emit({"ok": False, "error": "unknown_command"}, 2)
    except store.StoreError as exc:
        return _emit({"ok": False, "error": exc.code, "message": exc.message}, 1)
    except FileNotFoundError as exc:
        return _emit({"ok": False, "error": "not_found", "message": str(exc)}, 1)


if __name__ == "__main__":
    sys.exit(main())
