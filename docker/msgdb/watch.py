"""增量监听：列出指定会话在游标之后的新消息（只读）。

给事件流用：面板每 2 秒调一次，传 `--chat <username>:<since>`，拿回新消息与下一游标。
`since` 为 -1 表示「只告诉我现在的最新位置」，不返回历史消息——订阅时用它对齐游标，
避免把订阅前的旧消息当成新事件。
"""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import sys
from pathlib import Path

from msgdb import media as media_mod, query, store, sync as sync_mod

PREVIEW_LIMIT = 80
ATUSER_RE = re.compile(r"<atuserlist>(.*?)</atuserlist>", re.S)
PER_CHAT_LIMIT = 200
ACCOUNT_SUFFIX_RE = re.compile(r"_[0-9a-f]{4}$", re.IGNORECASE)


def _self_candidates(account: str) -> list[str]:
    """自己的 wxid：账号目录名去掉末尾 4 位实例后缀，再退回完整目录名。"""
    out: list[str] = []
    for name in (ACCOUNT_SUFFIX_RE.sub("", account), account):
        if name and name not in out:
            out.append(name)
    return out


def _self_identity(con: sqlite3.Connection, candidates: list[str]) -> tuple[int, str] | None:
    """在这个分片里找自己的 (rowid, wxid)：先按 user_name 反查，失败才回落 rowid=2。

    - 候选命中多行 → 歧义，返回 None，不猜；
    - 缺 `Name2Id` 表/列 → 返回 None；
    - 回落结果也必须等于自己的候选 wxid，否则返回 None（self unknown）。
    """
    if not candidates:
        return None
    marks = ",".join("?" * len(candidates))
    try:
        rows = con.execute(
            f"SELECT rowid, user_name FROM Name2Id WHERE user_name IN ({marks}) ORDER BY rowid",
            candidates,
        ).fetchall()
    except sqlite3.Error:
        return None
    if len(rows) > 1:
        return None
    if rows:
        return int(rows[0][0]), rows[0][1]
    try:
        row = con.execute("SELECT rowid, user_name FROM Name2Id WHERE rowid=2").fetchone()
    except sqlite3.Error:
        return None
    if row and row[1] in candidates:
        return 2, row[1]
    return None


def _sender_name(con: sqlite3.Connection, sender_id) -> str | None:
    """按 rowid 查发送者 wxid；缺表/缺列或查不到都返回 None。"""
    if sender_id is None:
        return None
    try:
        row = con.execute("SELECT user_name FROM Name2Id WHERE rowid=?", (sender_id,)).fetchone()
    except sqlite3.Error:
        return None
    return row[0] if row else None


def _nickname_mentions(text: str, name: str) -> bool:
    """`@昵称` 后面必须是非单词字符或结尾，避免 @AnBot2 命中 @AnBot。"""
    return re.search(r"@" + re.escape(name) + r"(?!\w)", text) is not None


def _decode_content(content) -> str:
    """消息正文可能是 zstd 压缩的 bytes（WCDB_CT_message_content=4）。"""
    if isinstance(content, str):
        return content
    raw = bytes(content or b"")
    if raw[:4] == b"\x28\xb5\x2f\xfd":
        unpacked = query.zstd_decompress(raw)
        if unpacked is not None:
            return unpacked.decode("utf-8", "replace")
    return raw.decode("utf-8", "replace")


def _app_info(text: str) -> tuple[int | None, str]:
    """49 类 appmsg 的 (appmsg type, title)；普通链接/文件/引用都走这里。"""
    if not text:
        return None, ""
    return query._appmsg_kind(text), query._app_payload(text).get("title", "")


def _at_users(source) -> list[str]:
    """从消息 source 的 msgsource XML 里取被 @ 的对象（wxid / 微信号 / 昵称）。"""
    if not source:
        return []
    if isinstance(source, str):
        text = source
    else:
        raw = query.zstd_decompress(source) if source[:4] == b"\x28\xb5\x2f\xfd" else source
        if not raw:
            return []
        text = raw.decode("utf-8", "replace")
    m = ATUSER_RE.search(text)
    if not m:
        return []
    return [
        re.sub(r"^<!\[CDATA\[|\]\]>$", "", u.strip()).strip()
        for u in m.group(1).split(",")
        if u.strip()
    ]


def _name(contact_con: sqlite3.Connection | None, username: str | None) -> str:
    if not contact_con or not username:
        return username or ""
    try:
        row = contact_con.execute(
            "SELECT remark, nick_name FROM contact WHERE username=?", (username,)
        ).fetchone()
    except sqlite3.Error:
        return username
    if not row:
        return username
    return row[0] or row[1] or username


def _msg_con(reader: query.Reader, table: str) -> sqlite3.Connection | None:
    for path in sorted((reader.base / "message").glob("message_*.db")):
        try:
            con = reader._conn(path)
            if con.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
            ).fetchone():
                return con
        except sqlite3.Error:
            # 单个分片损坏不影响其他分片
            continue
    return None


def collect(
    root: Path,
    files: Path,
    chats: list[tuple[str, int]],
    account: str | None = None,
    *,
    do_sync: bool = True,
) -> dict:
    if do_sync:
        passphrase = store.read_passphrase(root)
        with store.SyncLock(root):
            sync_mod.sync(root, files, passphrase)

    reader = query.Reader(root, account)
    try:
        contact_path = reader.base / "contact" / "contact.db"
        contact_con = (
            sqlite3.connect(f"file:{contact_path}?mode=ro", uri=True)
            if contact_path.exists()
            else None
        )
        candidates = _self_candidates(reader.account)
        self_wxid: str | None = None
        self_name: str | None = None
        self_alias: str | None = None
        mine: set[str] = set()
        self_resolved = False

        out: list[dict] = []
        meta: dict[str, dict] = {}
        for chat, since in chats:
            table = "Msg_" + hashlib.md5(chat.encode()).hexdigest()
            con = _msg_con(reader, table)
            if con is None:
                meta[chat] = {"name": _name(contact_con, chat), "next_cursor": max(since, 0),
                              "latest": 0, "error": "chat_not_found"}
                continue

            ident = _self_identity(con, candidates)
            if ident is not None and self_wxid is not None and ident[1] != self_wxid:
                ident = None  # 分片之间对不上，宁可当作未知
            if ident is not None and self_wxid is None:
                self_wxid = ident[1]
                self_name = _name(contact_con, self_wxid) or None
                if contact_con:
                    try:
                        row = contact_con.execute(
                            "SELECT alias FROM contact WHERE username=?", (self_wxid,)
                        ).fetchone()
                        self_alias = row[0] if row and row[0] else None
                    except sqlite3.Error:
                        self_alias = None
                mine = {v for v in (self_wxid, self_name, self_alias) if v}
                self_resolved = True

            try:
                latest_row = con.execute(f"SELECT MAX(local_id) FROM {table}").fetchone()
            except sqlite3.Error:
                meta[chat] = {"name": _name(contact_con, chat), "next_cursor": max(since, 0),
                              "latest": 0, "error": "schema_unknown"}
                continue
            latest = latest_row[0] if latest_row and latest_row[0] else 0
            if since < 0:
                meta[chat] = {"name": _name(contact_con, chat), "next_cursor": latest, "latest": latest}
                continue

            try:
                rows = con.execute(
                    f"""SELECT local_id, create_time, real_sender_id, local_type, message_content, source
                        FROM {table} WHERE local_id > ? ORDER BY local_id LIMIT ?""",
                    (since, PER_CHAT_LIMIT),
                ).fetchall()
                has_sender = True
            except sqlite3.Error:
                # 老缓存可能缺 real_sender_id：消息照常返回，is_self 一律未知
                try:
                    rows = con.execute(
                        f"""SELECT local_id, create_time, local_type, message_content, source
                            FROM {table} WHERE local_id > ? ORDER BY local_id LIMIT ?""",
                        (since, PER_CHAT_LIMIT),
                    ).fetchall()
                except sqlite3.Error:
                    meta[chat] = {"name": _name(contact_con, chat), "next_cursor": max(since, 0),
                                  "latest": 0, "error": "schema_unknown"}
                    continue
                has_sender = False

            is_group = "@chatroom" in chat
            # 群昵称优先（和界面一致），contact 备注/昵称回落
            room = reader.room_nicknames(chat) if is_group else {}

            cursor = since
            for row in rows:
                if has_sender:
                    local_id, ts, sender_id, local_type, content, source = row
                else:
                    local_id, ts, local_type, content, source = row
                    sender_id = None
                cursor = max(cursor, local_id)
                base_type = int(local_type) & 0xFFFFFFFF
                text = _decode_content(content)
                sender_name = _sender_name(con, sender_id)
                sender = sender_name or (str(sender_id) if sender_id not in (None, 0) else "")
                _, body = query._strip_group_prefix(text, is_group)
                if ident is None or sender_id in (None, 0):
                    is_self = None
                elif sender_id == ident[0]:
                    is_self = True
                elif sender_name is None:
                    is_self = None
                else:
                    is_self = False
                ated = _at_users(source)
                app_kind, app_title = _app_info(text) if base_type == 49 else (None, "")
                if base_type not in (1, 49):
                    # 只有文本和 appmsg（引用/卡片等）参与 @ 判定；系统消息（撤回通知等）不算
                    mention = False
                elif is_group:
                    mention = is_self is False and bool(ated) and any(u in mine for u in ated)
                    if not mention and is_self is False and not ated and self_name:
                        mention = _nickname_mentions(app_title or text, self_name)
                else:
                    # 私聊没有 atuserlist；只有确认是对方发的才算“有人找你”
                    mention = is_self is False
                if base_type == 1:
                    preview = " ".join(body.split())[:PREVIEW_LIMIT]
                elif base_type == 49:
                    preview = " ".join((app_title or body).split())[:PREVIEW_LIMIT]
                elif base_type == 34:
                    voice_ms = query._voice_payload(text).get("duration_ms")
                    preview = f"[语音 {voice_ms / 1000:.1f}s]" if voice_ms else "[语音]"
                elif base_type >= 10000:
                    # 系统消息：可读摘要（"X 撤回了一条消息"），没有就退回原文
                    sub, summary = query._system_payload(text)
                    preview = (summary or " ".join(text.split()))[:PREVIEW_LIMIT]
                else:
                    preview = ""
                media_info = None
                if base_type in media_mod.MEDIA_TYPES:
                    media_info = media_mod.peek(reader, files, chat, local_id)
                msg_type = query.TYPE_LABELS.get(base_type, f"type_{base_type}")
                if base_type == 49 and app_kind == 57:
                    msg_type = "quote"
                out.append(
                    {
                        "chat": chat,
                        "chat_name": _name(contact_con, chat),
                        "local_id": local_id,
                        "ts": ts,
                        "sender": sender,
                        "sender_name": room.get(sender) or _name(contact_con, sender),
                        "type": msg_type,
                        "preview": preview,
                        "mention_self": mention,
                        "is_self": is_self,
                        **({"media": media_info} if media_info else {}),
                    }
                )
            if len(rows) < PER_CHAT_LIMIT:
                cursor = max(cursor, latest)
            meta[chat] = {"name": _name(contact_con, chat), "next_cursor": cursor, "latest": latest}

        return {
            "ok": True,
            "self": {"wxid": self_wxid, "name": self_name, "resolved": self_resolved},
            "passphrase": store.passphrase_path(root).exists(),
            "chats": meta,
            "messages": out,
        }
    finally:
        reader.close()


def main(argv: list[str] | None = None) -> int:
    import argparse

    ap = argparse.ArgumentParser(prog="msgdb watch", description="增量监听新消息（只读）")
    ap.add_argument("--chat", action="append", required=True,
                    help="<username>[:<since>]，since=-1 表示只对齐游标")
    ap.add_argument("--account")
    ap.add_argument("--root")
    ap.add_argument("--files")
    ap.add_argument("--no-sync", action="store_true")
    args = ap.parse_args(argv)

    chats: list[tuple[str, int]] = []
    for spec in args.chat:
        name, sep, since = spec.rpartition(":")
        if not sep:
            name, since = spec, "-1"
        chats.append((name, int(since)))

    root = Path(args.root) if args.root else store.root_dir()
    files = Path(args.files) if args.files else store.files_root()
    try:
        payload = collect(root, files, chats, args.account, do_sync=not args.no_sync)
    except store.StoreError as exc:
        print(json.dumps({"ok": False, "error": exc.code, "message": exc.message}, ensure_ascii=False))
        return 1
    except query.QueryError as exc:
        print(json.dumps({"ok": False, "error": exc.code, "message": exc.message}, ensure_ascii=False))
        return 1
    print(json.dumps(payload, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
