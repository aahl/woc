#!/usr/bin/env python3
"""查询层的 schema 夹具测试：会话、消息、群前缀、zstd、搜索、联系人、群成员。"""

from __future__ import annotations

import ctypes
import hashlib
import sqlite3
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from msgdb import query  # noqa: E402

GROUP = "123@chatroom"
DIRECT = "wxid_a"
NAMES = {1: "wxid_a", 2: "wxid_b", 3: "wxid_c"}


def zstd(data: bytes) -> bytes:
    lib = ctypes.CDLL("libzstd.so.1")
    lib.ZSTD_compressBound.restype = ctypes.c_size_t
    lib.ZSTD_compressBound.argtypes = [ctypes.c_size_t]
    cap = lib.ZSTD_compressBound(len(data))
    out = ctypes.create_string_buffer(cap)
    lib.ZSTD_compress.restype = ctypes.c_size_t
    lib.ZSTD_compress.argtypes = [
        ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_int
    ]
    got = lib.ZSTD_compress(out, cap, data, len(data), 3)
    return out.raw[:got]


def _member_bytes(username: str, name: str, flag: int = 0, alias: str | None = None) -> bytes:
    """手编一条成员记录的 protobuf：1=username 2=群昵称 3=flag 4=alias。"""

    def s(field: int, text: str) -> bytes:
        b = text.encode()
        return bytes([field << 3 | 2, len(b)]) + b

    out = s(1, username) + s(2, name) + bytes([3 << 3, flag])
    if alias:
        out += s(4, alias)
    return bytes([1 << 3 | 2, len(out)]) + out


def ext_buffer(*members: tuple) -> bytes:
    return b"".join(_member_bytes(*m) for m in members)


def build(root: Path) -> None:
    base = root / "plain" / "wxid_test"
    (base / "session").mkdir(parents=True)
    (base / "contact").mkdir(parents=True)
    (base / "message").mkdir(parents=True)

    con = sqlite3.connect(base / "session" / "session.db")
    con.execute(
        "CREATE TABLE SessionTable(username TEXT, type INT, unread_count INT, summary TEXT, "
        "last_timestamp INT, sort_timestamp INT, is_hidden INT, last_msg_sender TEXT)"
    )
    con.executemany(
        "INSERT INTO SessionTable VALUES(?,?,?,?,?,?,?,?)",
        [
            (DIRECT, 1, 2, "hello", 1700000000, 1700000000, 0, "wxid_a"),
            (GROUP, 2, 0, "群消息", 1700000001, 1700000001, 0, "wxid_b"),
        ],
    )
    con.commit()
    con.close()

    con = sqlite3.connect(base / "contact" / "contact.db")
    con.execute("CREATE TABLE contact(username TEXT, alias TEXT, remark TEXT, nick_name TEXT, local_type INT)")
    con.executemany(
        "INSERT INTO contact VALUES(?,?,?,?,?)",
        [
            ("wxid_a", "", "阿A", "昵称A", 1),
            ("wxid_b", "", "", "小B", 1),
            ("wxid_c", "", "", "小C", 3),
            (GROUP, "", "", "测试群", 2),
        ],
    )
    con.execute("CREATE TABLE chat_room(username TEXT, owner TEXT, ext_buffer BLOB)")
    con.execute(
        "INSERT INTO chat_room VALUES(?,?,?)",
        (
            GROUP,
            "wxid_b",
            ext_buffer(
                ("wxid_b", "小B群里的名字"),
                ("wxid_c", "小C群名", 0, "wxhao_c"),
                ("wxid_lurk", "潜水党"),  # 从没发过言，消息反推抓不到
            ),
        ),
    )
    con.commit()
    con.close()

    con = sqlite3.connect(base / "message" / "message_0.db")
    con.execute("CREATE TABLE Name2Id(rowid INT PRIMARY KEY, user_name TEXT)")
    con.executemany("INSERT INTO Name2Id VALUES(?,?)", list(NAMES.items()))
    for chat in (DIRECT, GROUP):
        table = "Msg_" + hashlib.md5(chat.encode()).hexdigest()
        con.execute(
            f"CREATE TABLE {table}(local_id INT PRIMARY KEY, server_id INT, local_type INT, "
            "real_sender_id INT, create_time INT, message_content, WCDB_CT_message_content INT)"
        )
        if chat == DIRECT:
            quote_xml = (
                '<?xml version="1.0"?><msg><appmsg appid="" sdkver="0">'
                "<title>@AnBot 这图说啥</title><type>57</type>"
                "<refermsg><type>1</type><svrid>11</svrid><fromusr>direct</fromusr>"
                "<chatusr>wxid_a</chatusr><displayname>阿A</displayname>"
                "<content>hello direct</content></refermsg>"
                "</appmsg></msg>"
            )
            voice_xml = (
                '<?xml version="1.0"?><msg><voicemsg voicelength="6080" length="11597" '
                'voiceformat="4" voiceurl="" aeskey="" /></msg>'
            )
            rows = [
                (1, 11, 1, 1, 1700000000, "hello direct", 0),
                (2, 12, 49, 1, 1700000002, '<msg><appmsg><title>链接标题</title><url>https://x</url></appmsg></msg>', 0),
                (3, 13, 49, 1, 1700000003, quote_xml, 0),
                (4, 14, 34, 1, 1700000004, voice_xml, 0),
            ]
        else:
            revoke_xml = (
                '<?xml version="1.0"?><sysmsg type="revokemsg"><revokemsg>'
                '<content>"小B群里的名字" 撤回了一条消息</content><revoketime>0</revoketime>'
                "</revokemsg></sysmsg>"
            )
            rows = [
                (1, 21, 1, 2, 1700000001, "wxid_b:\n群消息", 0),
                (2, 22, 1, 3, 1700000003, zstd("压缩正文".encode()), 4),
                (3, 23, 10000, 2, 1700000004, zstd(revoke_xml.encode()), 4),
                (4, 24, 10000, 1, 1700000005, "巴扎黑刚刚把你添加到通讯录，现在可以开始聊天了。", 0),
            ]
        con.executemany(f"INSERT INTO {table} VALUES(?,?,?,?,?,?,?)", rows)
    con.commit()
    con.close()


def main() -> int:
    root = Path(tempfile.mkdtemp(prefix="woc-query-"))
    build(root)
    reader = query.Reader(root)

    # 1) 会话列表：显示名、群标记、未读
    chats = reader.list_chats()
    by_chat = {c["chat"]: c for c in chats["chats"]}
    assert by_chat[DIRECT]["name"] == "阿A" and by_chat[DIRECT]["has_unread"] is True
    assert by_chat[GROUP]["name"] == "测试群" and by_chat[GROUP]["is_group"] is True
    print("1. 会话列表与显示名 ✓")

    # 2) 直聊消息：发送者与 49 类解析（普通卡片 + 引用消息）
    direct = reader.get_messages(DIRECT, limit=10)
    got = {m["local_id"]: m for m in direct["messages"]}
    assert got[1]["text"] == "hello direct"
    app = got[2]
    assert app["type"] == "app" and app["title"] == "链接标题" and app["url"] == "https://x"
    quote = got[3]
    assert quote["type"] == "quote" and quote["title"] == "@AnBot 这图说啥"
    assert quote["quote"] == {
        "type": "text",
        "svrid": "11",
        "sender": "wxid_a",
        "sender_name": "阿A",
        "text": "hello direct",
        "local_id": 1,
    }, quote["quote"]
    assert got[1]["sender"] == "wxid_a" and got[1]["sender_name"] == "阿A"
    voice = got[4]
    assert voice["type"] == "voice" and voice["duration_ms"] == 6080 and voice["voice_size"] == 11597
    print("2. 直聊消息与 49 类解析（含引用）✓")

    # 3) 群消息：前缀剥离、发送者（群昵称优先）、zstd
    group = reader.get_messages(GROUP, limit=10)
    texts = {m["local_id"]: m for m in group["messages"]}
    assert texts[1]["sender"] == "wxid_b" and texts[1]["text"] == "群消息"
    assert texts[1]["sender_name"] == "小B群里的名字", "群昵称没有覆盖 contact 昵称"
    assert texts[2]["text"] == "压缩正文", "zstd 没有解开"
    print("3. 群消息前缀、群昵称与 zstd ✓")

    # 3b) 系统消息：sub_type、可读摘要、原文保留
    assert texts[3]["type"] == "system" and texts[3]["sub_type"] == "revokemsg"
    assert texts[3]["summary"] == '"小B群里的名字" 撤回了一条消息'
    assert texts[3]["text"].startswith('<?xml'), "系统消息原文没有保留"
    assert texts[4]["type"] == "system" and texts[4]["sub_type"] is None
    assert texts[4]["text"] == "巴扎黑刚刚把你添加到通讯录，现在可以开始聊天了。"
    print("3b. 系统消息 sub_type 与摘要 ✓")

    # 4) 分页游标
    page = reader.get_messages(GROUP, limit=1)
    assert page["has_more"] is True and page["next_before_local_id"] == 4
    older = reader.get_messages(GROUP, limit=10, before_local_id=page["next_before_local_id"])
    assert [m["local_id"] for m in older["messages"]] == [3, 2, 1]
    newer = reader.get_messages(GROUP, limit=10, after_local_id=1)
    assert [m["local_id"] for m in newer["messages"]] == [4, 3, 2]
    print("4. 分页游标 ✓")

    # 5) 搜索
    hit = reader.search("群消息", chat=GROUP)
    assert len(hit["hits"]) == 1 and hit["hits"][0]["local_id"] == 1
    print("5. 搜索 ✓")

    # 6) 联系人
    contacts = reader.list_contacts("小", limit=10)
    assert {c["username"] for c in contacts["contacts"]} >= {"wxid_b", "wxid_c"}
    print("6. 联系人搜索 ✓")

    # 7) 群成员：ext_buffer（room_data，全量含潜水成员）
    members = reader.get_members(GROUP)
    assert members["source"] == "room_data" and members["degraded"] is False
    by_user = {m["username"]: m for m in members["members"]}
    assert {"wxid_b", "wxid_c", "wxid_lurk"} <= set(by_user), "潜水成员缺失"
    assert by_user["wxid_b"]["name"] == "小B群里的名字"
    assert by_user["wxid_c"]["alias"] == "wxhao_c"
    assert by_user["wxid_lurk"]["name"] == "潜水党"
    print("7. 群成员 ext_buffer 全量列表 ✓")

    # 7b) 降级：私聊没有 chat_room 行，回落到消息反推
    direct_members = reader.get_members(DIRECT)
    assert direct_members["source"] == "messages" and direct_members["degraded"] is True
    print("7b. 群成员降级路径 ✓")

    assert reader.open_chat_target(DIRECT) == {"name": "阿A", "kind": "contact", "member_count": None}
    assert reader.open_chat_target(GROUP) == {"name": "测试群", "kind": "group", "member_count": 3}
    with sqlite3.connect(root / "plain/wxid_test/contact/contact.db") as con:
        con.execute("INSERT INTO contact VALUES (?, '', ?, '', 1)", ("wxid_collision", "阿\u3000A"))
        con.execute("UPDATE chat_room SET ext_buffer=NULL WHERE username=?", (GROUP,))
    # Duplicate display names in the database don't decide what the live search shows.
    assert reader.open_chat_target(DIRECT) == {"name": "阿A", "kind": "contact", "member_count": None}
    assert reader.open_chat_target("wxid_collision")["name"] == "阿\u3000A"
    try:
        reader.open_chat_target("wxid_missing")
    except query.QueryError as exc:
        assert exc.code == "chat_not_found", exc.code
    else:
        raise AssertionError("expected chat_not_found")
    assert reader.open_chat_target(GROUP)["member_count"] is None  # 不得回退到发言人数
    print("8. 打开会话：按 username 精确查询、同名由界面判断、非降级成员数 ✓")

    reader.close()
    print("全部通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
