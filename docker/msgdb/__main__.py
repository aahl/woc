"""CLI：python3 -m msgdb probe|sync|key verify。"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from msgdb import accounts as accounts_mod, crypto, media, query, sites, store, sync as sync_mod, watch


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
    sub.add_parser("accounts", help="探测账号目录与登录元数据（只 stat，不解密）")

    sp = sub.add_parser("sync", help="解密变更的库到缓存")
    sp.add_argument("--account", help="只同步指定账号")
    sp.add_argument("--force", action="store_true", help="忽略变更判定，全部重解")
    sp.add_argument("--cache-mb", type=int, default=512)
    sp.add_argument("--max-db-mb", type=int, default=1024)

    mp_ = sub.add_parser("media", help="媒体定位（V2 图片解码，视频原路径）")
    mp_.add_argument("action", choices=["locate"])
    mp_.add_argument("--chat", required=True)
    mp_.add_argument("--local-id", type=int, required=True)
    mp_.add_argument("--account")
    mp_.add_argument("--no-sync", action="store_true")

    wp = sub.add_parser("watch", help="增量监听新消息（事件流用）")
    wp.add_argument("--chat", action="append", required=True,
                    help="<username>[:<since>]；since=-1 只对齐游标")
    wp.add_argument("--account")
    wp.add_argument("--no-sync", action="store_true")

    kp = sub.add_parser("key", help="口令管理")
    kp.add_argument("action", choices=["verify"])
    kp.add_argument("--raw", help="原始 32 字节口令文件；校验通过后写入缓存目录")

    cp = sub.add_parser("chats", help="会话列表")
    cp.add_argument("--account")
    cp.add_argument("--limit", type=int, default=50)
    cp.add_argument("--before-sort-ts", type=int)
    cp.add_argument("--unread-only", action="store_true")
    cp.add_argument("--include-hidden", action="store_true")

    mp = sub.add_parser("messages", help="消息分页")
    mp.add_argument("chat")
    mp.add_argument("--account")
    mp.add_argument("--limit", type=int, default=50)
    mp.add_argument("--before-local-id", type=int)
    mp.add_argument("--after-local-id", type=int)

    sq = sub.add_parser("search", help="关键词搜索")
    sq.add_argument("query")
    sq.add_argument("--account")
    sq.add_argument("--chat")
    sq.add_argument("--since", type=int)
    sq.add_argument("--limit", type=int, default=20)

    ct = sub.add_parser("contacts", help="联系人搜索")
    ct.add_argument("query")
    ct.add_argument("--account")
    ct.add_argument("--limit", type=int, default=20)

    gm = sub.add_parser("members", help="群成员（ext_buffer 解析，失败降级为消息反推）")
    gm.add_argument("chat")
    gm.add_argument("--account")

    target = sub.add_parser("open-chat-target", help="按精确 username 查询打开会话所需元数据")
    target.add_argument("username")

    st = sub.add_parser("sites", help="查断点偏移（capture 用）")
    st.add_argument("--version", required=True)
    st.add_argument("--arch", required=True)

    args = ap.parse_args(argv)
    root = Path(args.root) if args.root else store.root_dir()
    files = Path(args.files) if args.files else store.files_root()

    try:
        if args.cmd == "accounts":
            return _emit(accounts_mod.probe_accounts(root, files))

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

        if args.cmd == "media":
            reader = query.Reader(root, args.account)
            try:
                payload = media.locate(reader, files, root, args.chat, args.local_id,
                                       do_sync=not args.no_sync)
            except media.MediaError as exc:
                return _emit({"ok": False, "error": exc.code, "message": exc.message}, 1)
            finally:
                reader.close()
            return _emit({"ok": True, "chat": args.chat, "local_id": args.local_id, **payload})

        if args.cmd == "watch":
            chats: list[tuple[str, int]] = []
            for spec in args.chat:
                name, sep, since = spec.rpartition(":")
                if not sep:
                    name, since = spec, "-1"
                chats.append((name, int(since)))
            payload = watch.collect(root, files, chats, args.account, do_sync=not args.no_sync)
            return _emit(payload)

        if args.cmd == "sites":
            site = sites.lookup(args.version, args.arch)
            if site is None:
                return _emit({"ok": False, "error": "capture_unsupported", "version": args.version, "arch": args.arch}, 1)
            offset, ptr_reg, len_reg = site
            return _emit({"ok": True, "offset": offset, "ptr_reg": ptr_reg, "len_reg": len_reg})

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

        reader = query.Reader(root, getattr(args, "account", None))
        try:
            if args.cmd == "chats":
                payload = reader.list_chats(
                    limit=args.limit,
                    before_sort_ts=args.before_sort_ts,
                    unread_only=args.unread_only,
                    include_hidden=args.include_hidden,
                )
            elif args.cmd == "messages":
                payload = reader.get_messages(
                    args.chat,
                    limit=args.limit,
                    before_local_id=args.before_local_id,
                    after_local_id=args.after_local_id,
                )
            elif args.cmd == "search":
                payload = reader.search(args.query, chat=args.chat, since=args.since, limit=args.limit)
            elif args.cmd == "contacts":
                payload = reader.list_contacts(args.query, limit=args.limit)
            elif args.cmd == "open-chat-target":
                payload = reader.open_chat_target(args.username)
            elif args.cmd == "members":
                payload = reader.get_members(args.chat)
            else:
                return _emit({"ok": False, "error": "unknown_command"}, 2)
        finally:
            reader.close()
        return _emit({"ok": True, **payload})
    except store.StoreError as exc:
        return _emit({"ok": False, "error": exc.code, "message": exc.message}, 1)
    except query.QueryError as exc:
        return _emit({"ok": False, "error": exc.code, "message": exc.message}, 1)
    except PermissionError as exc:
        return _emit({"ok": False, "error": "permission_denied", "message": str(exc)}, 1)
    except FileNotFoundError as exc:
        return _emit({"ok": False, "error": "not_found", "message": str(exc)}, 1)


if __name__ == "__main__":
    sys.exit(main())
