"""查询层：只读缓存里的明文库，输出结构化会话 / 消息 / 联系人。

缓存由 sync.py 生成，这里不碰原始密文，也不写任何东西。
"""

from __future__ import annotations

import ctypes
import hashlib
import html
import json
import re
import sqlite3
from pathlib import Path

from msgdb import accounts as accounts_mod, roomdata, store

TEXT_LIMIT = 2000
TYPE_LABELS = {
    1: "text",
    3: "image",
    34: "voice",
    42: "card",
    43: "video",
    47: "emoji",
    48: "location",
    49: "app",
    50: "voip",
    10000: "system",
}

_ZSTD = None


class QueryError(Exception):
    def __init__(self, code: str, message: str = ""):
        super().__init__(message or code)
        self.code = code
        self.message = message or code


def _zstd_lib():
    global _ZSTD
    if _ZSTD is None:
        lib = ctypes.CDLL("libzstd.so.1")
        lib.ZSTD_getFrameContentSize.restype = ctypes.c_ulonglong
        lib.ZSTD_getFrameContentSize.argtypes = [ctypes.c_void_p, ctypes.c_size_t]
        lib.ZSTD_decompress.restype = ctypes.c_size_t
        lib.ZSTD_decompress.argtypes = [
            ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t
        ]
        _ZSTD = lib
    return _ZSTD


def zstd_decompress(data: bytes, max_size: int = 16 * 1024 * 1024) -> bytes | None:
    """解 zstd 帧；帧头没写长度或解压失败时返回 None（调用方降级）。"""
    lib = _zstd_lib()
    size = lib.ZSTD_getFrameContentSize(data, len(data))
    if size in (0xFFFFFFFFFFFFFFFF, 0xFFFFFFFFFFFFFFFE) or size > max_size:
        return None
    out = ctypes.create_string_buffer(size)
    got = lib.ZSTD_decompress(out, size, data, len(data))
    if got != size:
        return None
    return out.raw[:got]


def _as_bytes(value) -> bytes | None:
    if value is None:
        return None
    if isinstance(value, bytes):
        return value
    if isinstance(value, str):
        return value.encode("utf-8")
    return None


def _strip_group_prefix(text: str, is_group: bool) -> tuple[str | None, str]:
    """群聊正文形如 `<wxid>:\\n正文`；返回 (发送者 wxid, 正文)。"""
    if not is_group:
        return None, text
    head, sep, body = text.partition(":\n")
    if sep and 0 < len(head) <= 64 and " " not in head:
        return head, body
    return None, text


def _app_payload(text: str) -> dict:
    """49 类消息尽力抽 title/des/url/filename；失败就只给长度。"""
    out: dict[str, str] = {}
    for key, pattern in (
        ("title", r"<title>(.*?)</title>"),
        ("des", r"<des>(.*?)</des>"),
        ("url", r"<url>(.*?)</url>"),
        ("filename", r"<title>([^<]*\.[A-Za-z0-9]{1,8})</title>"),
    ):
        m = re.search(pattern, text, re.S)
        if m:
            out[key] = m.group(1).strip()[:300]
    return out


def _xml_text(value: str) -> str:
    return html.unescape(re.sub(r"<!\[CDATA\[|\]\]>", "", value or "")).strip()


def _appmsg_kind(text: str) -> int | None:
    """49 类消息里 appmsg 的 `<type>`（57=引用消息，6=文件，5=链接…）。"""
    m = re.search(r"<appmsg\b[^>]*>.*?<type>(\d+)</type>", text or "", re.S)
    return int(m.group(1)) if m else None


def _quote_payload(text: str) -> dict | None:
    """解析引用消息的 refermsg：被引用消息的类型、发送者和可用文字摘要。"""
    m = re.search(r"<refermsg>(.*?)</refermsg>", text or "", re.S)
    if not m:
        return None
    ref = m.group(1)

    def field(tag: str) -> str:
        fm = re.search(rf"<{tag}>(.*?)</{tag}>", ref, re.S)
        return _xml_text(fm.group(1)) if fm else ""

    try:
        qtype = int(field("type"))
    except ValueError:
        qtype = 0
    content = field("content")
    snippet = ""
    if qtype == 1:
        snippet = " ".join(content.split())[:500]
    elif qtype == 49:
        tm = re.search(r"<title>(.*?)</title>", content, re.S)
        if tm:
            snippet = _xml_text(tm.group(1))[:500]
    elif qtype == 34:
        snippet = "[语音]"
    elif qtype == 3:
        snippet = "[图片]"
    elif qtype == 43:
        snippet = "[视频]"
    return {
        "type": TYPE_LABELS.get(qtype, f"type_{qtype}"),
        "svrid": field("svrid"),
        "sender": field("chatusr"),
        "sender_name": field("displayname"),
        "text": snippet,
    }


def _voice_payload(text: str) -> dict:
    """34 类语音消息：尽量抽时长（毫秒）与字节数。"""
    m = re.search(r"<voicemsg\b[^>]*>", text or "", re.S)
    attrs = m.group(0) if m else (text or "")
    out: dict[str, int] = {}
    for key, name in (("voicelength", "duration_ms"), ("length", "voice_size")):
        am = re.search(rf'\b{key}="(\d+)"', attrs)
        if am:
            out[name] = int(am.group(1))
    return out


def _system_payload(text: str) -> tuple[str | None, str]:
    """系统消息（local_type>=10000）最小解析。

    实测两种形状：zstd XML `<sysmsg type="...">`（revokemsg 的 <content> 里已是
    可读文案）；以及纯文本（好友通过验证等，没有 XML）。返回 (sub_type, 摘要)。
    """
    m = re.search(r'<sysmsg type="([^"]+)"', text)
    if not m:
        return None, " ".join(text.split())[:200]
    cm = re.search(r"<content>(.*?)</content>", text, re.S)
    summary = ""
    if cm:
        summary = re.sub(r"<!\[CDATA\[|\]\]>", "", cm.group(1)).strip()
    return m.group(1), summary


def decode_message(row: sqlite3.Row, is_group: bool) -> dict:
    """把一行消息解成 {type, text, sender, ...}。"""
    base_type = int(row["local_type"]) & 0xFFFFFFFF
    ctype = row["WCDB_CT_message_content"] if "WCDB_CT_message_content" in row.keys() else 0
    raw = _as_bytes(row["message_content"])
    text = ""
    if raw:
        if ctype == 4 or raw[:4] == b"\x28\xb5\x2f\xfd":
            unpacked = zstd_decompress(raw)
            if unpacked is not None:
                text = unpacked.decode("utf-8", "replace")
        else:
            text = raw.decode("utf-8", "replace")

    sender, body = _strip_group_prefix(text, is_group)
    item = {
        "local_id": row["local_id"],
        "server_id": row["server_id"],
        "create_time": row["create_time"],
        "type": TYPE_LABELS.get(base_type, f"type_{base_type}"),
        "sender": sender,
    }
    if base_type == 1:
        item["text"] = body[:TEXT_LIMIT]
        item["truncated"] = len(body) > TEXT_LIMIT
    elif base_type == 49:
        item.update(_app_payload(text))
        if _appmsg_kind(text) == 57:
            item["type"] = "quote"
            quote = _quote_payload(text)
            if quote:
                item["quote"] = quote
        item["text"] = body[:TEXT_LIMIT]
    elif base_type == 34:
        item.update(_voice_payload(text))
        item["text"] = ""
    elif base_type >= 10000:
        # 系统消息：原文保留（XML 或纯文本），另给 sub_type 与可读摘要
        item["text"] = text[:TEXT_LIMIT]
        item["sub_type"], item["summary"] = _system_payload(text)
    else:
        item["text"] = ""
    return item


class Reader:
    """一个账号的只读查询入口。"""

    def __init__(self, root: Path, account: str | None = None):
        plain = store.plain_root(root)
        accounts = sorted(p.name for p in plain.iterdir() if p.is_dir()) if plain.exists() else []
        if not accounts:
            raise QueryError("key_missing", "缓存为空，先执行 sync")
        if account is None:
            if len(accounts) > 1:
                raise QueryError("account_required", f"有多个账号：{', '.join(accounts)}")
            account = accounts[0]
        else:
            try:
                account = accounts_mod.resolve_account(account, accounts)
            except accounts_mod.AccountLookupError as exc:
                raise QueryError(exc.code, exc.message) from None
        self.account = account
        self.base = plain / account
        self._conns: dict[Path, sqlite3.Connection] = {}
        self._roomnicks: dict[str, dict[str, str]] = {}  # chat -> {wxid: 群昵称}

    def _conn(self, path: Path) -> sqlite3.Connection:
        if path not in self._conns:
            con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
            con.row_factory = sqlite3.Row
            self._conns[path] = con
        return self._conns[path]

    def _db(self, rel: str) -> sqlite3.Connection:
        path = self.base / rel
        if not path.exists():
            raise QueryError("db_missing", f"缓存里没有 {rel}")
        return self._conn(path)

    def close(self) -> None:
        for con in self._conns.values():
            con.close()
        self._conns.clear()

    # ---------- 会话 ----------

    def _names(self, usernames: list[str]) -> dict[str, str]:
        if not usernames:
            return {}
        path = self.base / "contact" / "contact.db"
        if not path.exists():
            return {}
        con = self._conn(path)
        out = {}
        for i in range(0, len(usernames), 200):
            chunk = usernames[i:i + 200]
            marks = ",".join("?" * len(chunk))
            for row in con.execute(
                f"SELECT username, remark, nick_name, alias FROM contact WHERE username IN ({marks})",
                chunk,
            ):
                out[row["username"]] = row["remark"] or row["nick_name"] or row["alias"] or row["username"]
        return out

    def open_chat_target(self, username: str) -> dict:
        con = self._db("contact/contact.db")
        rows = con.execute(
            "SELECT remark, nick_name, alias FROM contact WHERE username=? LIMIT 2", (username,)
        ).fetchall()
        if len(rows) != 1:
            raise QueryError("chat_not_found", "没有唯一的会话 username")
        row = rows[0]
        name = row["remark"] or row["nick_name"] or row["alias"] or ""
        spaces = str.maketrans("", "", " \u00a0\u3000")
        if not name.translate(spaces) or len(name) > 256 or any(ord(c) < 32 or ord(c) == 127 for c in name):
            raise QueryError("chat_name_unavailable", "会话没有可搜索的显示名")
        group = username.endswith("@chatroom")
        count = None
        if group:
            try:
                room = con.execute("SELECT ext_buffer FROM chat_room WHERE username=?", (username,)).fetchone()
                if room and room[0]:
                    members = roomdata.decode_ext_buffer(room[0])
                    ids = {m["username"] for m in members if m.get("username")}
                    if ids and len(ids) == len(members):
                        count = len(ids)
            except (roomdata.RoomDataError, sqlite3.DatabaseError):
                pass  # 标题含人数时，调用方在缺少完整人数的情况下拒绝。
        return {"name": name, "kind": "group" if group else "contact", "member_count": count}

    def list_chats(
        self,
        limit: int = 50,
        before_sort_ts: int | None = None,
        unread_only: bool = False,
        include_hidden: bool = False,
    ) -> dict:
        con = self._db("session/session.db")
        sql = (
            "SELECT username, type, unread_count, summary, last_timestamp, sort_timestamp, "
            "is_hidden, last_msg_sender FROM SessionTable WHERE 1=1"
        )
        args: list = []
        if not include_hidden:
            sql += " AND (is_hidden IS NULL OR is_hidden=0)"
        if unread_only:
            sql += " AND unread_count>0"
        if before_sort_ts:
            sql += " AND sort_timestamp<?"
            args.append(before_sort_ts)
        sql += " ORDER BY sort_timestamp DESC LIMIT ?"
        args.append(limit + 1)
        rows = con.execute(sql, args).fetchall()
        has_more = len(rows) > limit
        rows = rows[:limit]
        names = self._names([r["username"] for r in rows])
        chats = []
        for r in rows:
            username = r["username"]
            chats.append(
                {
                    "chat": username,
                    "name": names.get(username, username),
                    "is_group": "@chatroom" in username,
                    "unread_count": r["unread_count"] or 0,
                    "has_unread": bool(r["unread_count"]),
                    "last_timestamp": r["last_timestamp"],
                    "sort_timestamp": r["sort_timestamp"],
                    "summary": (r["summary"] or "")[:200],
                }
            )
        return {"chats": chats, "has_more": has_more}

    # ---------- 消息 ----------

    def _msg_db(self, chat: str) -> tuple[sqlite3.Connection, str]:
        table = "Msg_" + hashlib.md5(chat.encode()).hexdigest()
        for path in sorted((self.base / "message").glob("message_*.db")):
            con = self._conn(path)
            hit = con.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table,)
            ).fetchone()
            if hit:
                return con, table
        raise QueryError("chat_not_found", f"没有 {chat} 的消息表")

    def get_messages(
        self,
        chat: str,
        limit: int = 50,
        before_local_id: int | None = None,
        after_local_id: int | None = None,
    ) -> dict:
        con, table = self._msg_db(chat)
        is_group = "@chatroom" in chat
        if after_local_id is not None:
            sql = (
                f"SELECT * FROM {table} WHERE local_id>? ORDER BY local_id ASC LIMIT ?"
            )
            rows = con.execute(sql, (after_local_id, limit)).fetchall()
            rows = list(reversed(rows))  # 统一按新→旧返回
            has_more = len(rows) == limit
        else:
            sql = f"SELECT * FROM {table} WHERE 1=1"
            args: list = []
            if before_local_id is not None:
                sql += " AND local_id<?"
                args.append(before_local_id)
            sql += " ORDER BY local_id DESC LIMIT ?"
            args.append(limit + 1)
            rows = con.execute(sql, args).fetchall()
            has_more = len(rows) > limit
            rows = rows[:limit]

        items = [decode_message(r, is_group) for r in rows]
        sender_map = self._senders(con, rows)
        for item, row in zip(items, rows):
            if not item["sender"]:
                item["sender"] = sender_map.get(row["real_sender_id"])
            quote = item.get("quote")
            if isinstance(quote, dict):
                svrid = quote.get("svrid")
                if isinstance(svrid, str) and svrid.isdigit():
                    try:
                        hit = con.execute(
                            f"SELECT local_id FROM {table} WHERE server_id=?", (int(svrid),)
                        ).fetchone()
                    except sqlite3.Error:
                        hit = None
                    if hit:
                        quote["local_id"] = int(hit[0])
        names = self._names(sorted({i["sender"] for i in items if i["sender"]}))
        if is_group:
            # 群昵称优先：和界面显示一致；contact 备注/昵称只作回落
            names = {**names, **self.room_nicknames(chat)}
        for item in items:
            item["sender_name"] = names.get(item["sender"], item["sender"]) if item["sender"] else None

        return {
            "chat": chat,
            "is_group": is_group,
            "messages": items,
            "has_more": has_more,
            "next_before_local_id": items[-1]["local_id"] if items else None,
            "next_after_local_id": items[0]["local_id"] if items else None,
        }

    def _senders(self, con: sqlite3.Connection, rows: list[sqlite3.Row]) -> dict[int, str]:
        ids = sorted({r["real_sender_id"] for r in rows if r["real_sender_id"]})
        if not ids:
            return {}
        marks = ",".join("?" * len(ids))
        return {
            r["rowid"]: r["user_name"]
            for r in con.execute(f"SELECT rowid, user_name FROM Name2Id WHERE rowid IN ({marks})", ids)
        }

    def _display(self, username: str) -> str:
        names = self._names([username])
        return names.get(username, username)

    # ---------- 搜索 ----------

    def search(
        self,
        query: str,
        chat: str | None = None,
        since: int | None = None,
        limit: int = 20,
    ) -> dict:
        table_map = self._table_map()
        if chat:
            targets = [self._msg_db(chat)]
        else:
            targets = []
            for path in sorted((self.base / "message").glob("message_*.db")):
                con = self._conn(path)
                for row in con.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'"
                ):
                    targets.append((con, row["name"]))

        hits = []
        for con, table in targets:
            target_chat = chat or table_map.get(table)
            sql = f"SELECT * FROM {table} WHERE message_content LIKE ?"
            args: list = [f"%{query}%"]
            if since:
                sql += " AND create_time>=?"
                args.append(since)
            sql += " ORDER BY local_id DESC LIMIT ?"
            args.append(limit - len(hits))
            try:
                rows = con.execute(sql, args).fetchall()
            except sqlite3.DatabaseError:
                continue
            is_group = bool(target_chat and "@chatroom" in target_chat)
            for r in rows:
                item = decode_message(r, is_group)
                item["chat"] = target_chat
                hits.append(item)
            if len(hits) >= limit:
                break
        return {"hits": hits[:limit], "scan_truncated": len(hits) >= limit}

    def _table_map(self) -> dict[str, str]:
        """表名 → 会话名（用于搜索时判断群聊、剥前缀）。"""
        if getattr(self, "_tmap", None) is None:
            try:
                con = self._db("session/session.db")
                rows = con.execute("SELECT username FROM SessionTable").fetchall()
                self._tmap = {
                    "Msg_" + hashlib.md5(r["username"].encode()).hexdigest(): r["username"]
                    for r in rows
                }
            except QueryError:
                self._tmap = {}
        return self._tmap

    # ---------- 联系人 / 群成员 ----------

    def list_contacts(self, query: str, limit: int = 20) -> dict:
        con = self._db("contact/contact.db")
        like = f"%{query}%"
        rows = con.execute(
            "SELECT username, alias, remark, nick_name, local_type FROM contact "
            "WHERE username LIKE ? OR alias LIKE ? OR remark LIKE ? OR nick_name LIKE ? "
            "LIMIT ?",
            (like, like, like, like, limit),
        ).fetchall()
        return {
            "contacts": [
                {
                    "username": r["username"],
                    "alias": r["alias"] or "",
                    "remark": r["remark"] or "",
                    "nick_name": r["nick_name"] or "",
                    "is_group": r["local_type"] == 2,
                    "is_friend": r["local_type"] == 1,
                }
                for r in rows
            ]
        }

    def room_nicknames(self, chat: str) -> dict[str, str]:
        """群昵称映射 {wxid: 群昵称}，来自 chat_room.ext_buffer；失败返回空表。"""
        if chat in self._roomnicks:
            return self._roomnicks[chat]
        mapping: dict[str, str] = {}
        path = self.base / "contact" / "contact.db"
        if path.exists() and "@chatroom" in chat:
            try:
                con = self._conn(path)
                row = con.execute(
                    "SELECT ext_buffer FROM chat_room WHERE username=?", (chat,)
                ).fetchone()
                blob = row[0] if row else None
                if blob:
                    for member in roomdata.decode_ext_buffer(blob):
                        if member.get("name"):
                            mapping[member["username"]] = member["name"]
            except (roomdata.RoomDataError, sqlite3.DatabaseError):
                mapping = {}
        self._roomnicks[chat] = mapping
        return mapping

    def get_members(self, chat: str) -> dict:
        # 首选：chat_room.ext_buffer（protobuf，全量成员，含潜水的）
        path = self.base / "contact" / "contact.db"
        if path.exists() and "@chatroom" in chat:
            try:
                con = self._conn(path)
                row = con.execute(
                    "SELECT ext_buffer FROM chat_room WHERE username=?", (chat,)
                ).fetchone()
                blob = row[0] if row else None
                if blob:
                    members = []
                    for m in roomdata.decode_ext_buffer(blob):
                        entry = {"username": m["username"], "name": m.get("name") or ""}
                        if m.get("alias"):
                            entry["alias"] = m["alias"]
                        if not entry["name"] or entry["name"] == m["username"]:
                            entry["name"] = self._display(m["username"])
                        members.append(entry)
                    return {
                        "chat": chat,
                        "members": members,
                        "source": "room_data",
                        "degraded": False,
                    }
            except (roomdata.RoomDataError, sqlite3.DatabaseError):
                pass  # 落到消息反推

        # 降级：从该会话消息的 real_sender_id 反推（只能覆盖发过言的成员）
        con, table = self._msg_db(chat)
        rows = con.execute(
            f"SELECT DISTINCT real_sender_id FROM {table} WHERE real_sender_id>0"
        ).fetchall()
        names = {}
        for r in rows:
            nm = con.execute("SELECT user_name FROM Name2Id WHERE rowid=?", (r[0],)).fetchone()
            if nm:
                names[r[0]] = nm[0]
        members = []
        for _, username in sorted(names.items()):
            members.append({"username": username, "name": self._display(username)})
        return {"chat": chat, "members": members, "source": "messages", "degraded": True}
