#!/usr/bin/env python3
"""三态 is_self 的回归测试：未知发送者、缺表缺列、候选歧义、系统消息、昵称边界。"""

from __future__ import annotations

import hashlib
import sqlite3
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from msgdb import watch  # noqa: E402

GROUP = "123@chatroom"
PRIVATE = "wxid_other"
SELF = "wxid_self"
ACCOUNT = "wxid_self_8b13"


def _table(con: sqlite3.Connection, chat: str, *, sender_col: bool) -> str:
    table = "Msg_" + hashlib.md5(chat.encode()).hexdigest()
    cols = "local_id INT PRIMARY KEY, create_time INT, local_type INT, message_content, source"
    if sender_col:
        cols += ", real_sender_id INT"
    con.execute(f"CREATE TABLE {table}({cols})")
    return table


def _insert(con, table: str, rows, *, sender_col: bool) -> None:
    for local_id, sender_id, local_type, text, at in rows:
        source = f"<msgsource><atuserlist>{at}</atuserlist></msgsource>" if at else None
        if sender_col:
            con.execute(
                f"INSERT INTO {table} VALUES(?,?,?,?,?,?)",
                (local_id, 1700000000 + local_id, local_type, text, source, sender_id),
            )
        else:
            con.execute(
                f"INSERT INTO {table} VALUES(?,?,?,?,?)",
                (local_id, 1700000000 + local_id, local_type, text, source),
            )


def build(
    root: Path,
    *,
    name2id: list[tuple[int, str]] | None,
    sender_col: bool = True,
    group_rows=(),
    private_rows=(),
    self_nick: str = "AnBot",
) -> Path:
    base = root / "plain" / ACCOUNT
    for sub in ("session", "contact", "message"):
        (base / sub).mkdir(parents=True, exist_ok=True)

    con = sqlite3.connect(base / "contact" / "contact.db")
    con.execute("CREATE TABLE contact(username TEXT, alias TEXT, remark TEXT, nick_name TEXT, local_type INT)")
    con.executemany(
        "INSERT INTO contact VALUES(?,?,?,?,?)",
        [
            (SELF, "", "", self_nick, 1),
            (GROUP, "", "", "测试群", 2),
            (PRIVATE, "", "小B备注", "小B", 1),
        ],
    )
    con.commit()
    con.close()

    con = sqlite3.connect(base / "message" / "message_0.db")
    if name2id is not None:
        con.execute("CREATE TABLE Name2Id(rowid INT PRIMARY KEY, user_name TEXT)")
        con.executemany("INSERT INTO Name2Id VALUES(?,?)", name2id)
    gt = _table(con, GROUP, sender_col=sender_col)
    _insert(con, gt, group_rows, sender_col=sender_col)
    pt = _table(con, PRIVATE, sender_col=sender_col)
    _insert(con, pt, private_rows, sender_col=sender_col)
    con.commit()
    con.close()

    (root / "files").mkdir(parents=True, exist_ok=True)
    return root / "files"


def collect(root: Path, files: Path, chats):
    return watch.collect(root, files, chats, do_sync=False)


def main() -> int:
    # 1) 自己不在 rowid=2：按 user_name 反查，仍能正确判断
    root = Path(tempfile.mkdtemp(prefix="woc-ident-"))
    files = build(
        root,
        name2id=[(1, PRIVATE), (2, "wxid_other2"), (3, SELF)],
        group_rows=[
            (1, 1, 1, "@AnBot 你好", SELF),
            (2, 3, 1, "我来回复", None),
        ],
    )
    out = collect(root, files, [(GROUP, 0)])
    a, b = out["messages"]
    assert a["is_self"] is False and a["mention_self"] is True
    assert b["is_self"] is True and b["mention_self"] is False
    assert out["self"] == {"wxid": SELF, "name": "AnBot", "resolved": True}
    print("1. 自己不在 rowid=2 也能识别 ✓")

    # 2) 发送者 NULL / 0 / 查不到映射：is_self=null，私聊不算被找
    root2 = Path(tempfile.mkdtemp(prefix="woc-ident-"))
    files2 = build(
        root2,
        name2id=[(3, SELF)],
        private_rows=[
            (1, None, 1, "hi", None),
            (2, 0, 1, "hi", None),
            (3, 99, 1, "hi", None),
        ],
    )
    dm = collect(root2, files2, [(PRIVATE, 0)])["messages"]
    assert [m["is_self"] for m in dm] == [None, None, None]
    assert all(m["mention_self"] is False for m in dm)
    print("2. 未知发送者 → is_self=null，不触发 ✓")

    # 3) 缺 Name2Id 表：返回 null，不抛异常
    root3 = Path(tempfile.mkdtemp(prefix="woc-ident-"))
    files3 = build(root3, name2id=None, private_rows=[(1, 1, 1, "hi", None)])
    res3 = collect(root3, files3, [(PRIVATE, 0)])
    m3 = res3["messages"][0]
    assert m3["is_self"] is None and m3["mention_self"] is False
    assert m3["sender"] == "1"
    assert res3["self"]["resolved"] is False
    print("3. 缺 Name2Id → null，不崩 ✓")

    # 4) 缺 real_sender_id 列：消息照常返回，is_self=null
    root4 = Path(tempfile.mkdtemp(prefix="woc-ident-"))
    files4 = build(
        root4,
        name2id=[(3, SELF)],
        sender_col=False,
        private_rows=[(1, 1, 1, "hi", None)],
    )
    res4 = collect(root4, files4, [(PRIVATE, 0)])
    assert res4["messages"][0]["is_self"] is None
    assert "error" not in res4["chats"][PRIVATE]
    print("4. 缺 real_sender_id → null，不报错 ✓")

    # 5) 候选歧义：完整目录名和去后缀名都命中 → 不猜
    root5 = Path(tempfile.mkdtemp(prefix="woc-ident-"))
    files5 = build(
        root5,
        name2id=[(1, SELF), (2, ACCOUNT)],
        private_rows=[(1, 1, 1, "hi", None)],
    )
    m5 = collect(root5, files5, [(PRIVATE, 0)])["messages"][0]
    assert m5["is_self"] is None
    print("5. 候选歧义 → null，不猜 ✓")

    # 6) 系统消息里的 atuserlist 不算 @
    root6 = Path(tempfile.mkdtemp(prefix="woc-ident-"))
    files6 = build(
        root6,
        name2id=[(1, PRIVATE), (3, SELF)],
        group_rows=[(1, 1, 10000, "@AnBot 撤回了一条消息", SELF)],
    )
    m6 = collect(root6, files6, [(GROUP, 0)])["messages"][0]
    assert m6["is_self"] is False and m6["mention_self"] is False
    print("6. 系统消息不参与 @ 判定 ✓")

    # 7) 昵称边界：@AnBot2 不能命中 @AnBot
    root7 = Path(tempfile.mkdtemp(prefix="woc-ident-"))
    files7 = build(
        root7,
        name2id=[(1, PRIVATE), (3, SELF)],
        group_rows=[
            (1, 1, 1, "@AnBot2 你好", None),
            (2, 1, 1, "@AnBot 你好", None),
        ],
    )
    ms = collect(root7, files7, [(GROUP, 0)])["messages"]
    assert ms[0]["mention_self"] is False, "@AnBot2 不应命中"
    assert ms[1]["mention_self"] is True
    print("7. 昵称回退有边界 ✓")

    # 8) 用不带后缀的 wxid 也能找到账号目录
    by_wxid = watch.collect(root7, files7, [(GROUP, 0)], "wxid_self", do_sync=False)
    assert [m["local_id"] for m in by_wxid["messages"]] == [1, 2]
    print("8. wxid 解析到目录 ✓")
    return 0


if __name__ == "__main__":
    sys.exit(main())
