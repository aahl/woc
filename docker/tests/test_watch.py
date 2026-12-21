#!/usr/bin/env python3
"""增量监听（事件流数据源）的夹具测试：游标、@ 判定、摘要、名称。"""

from __future__ import annotations

import ctypes
import hashlib
import sqlite3
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from msgdb import watch  # noqa: E402

GROUP = "123@chatroom"
SELF = "wxid_self"

FILE_XML = (
    '<?xml version="1.0"?><msg><appmsg><title>demo.txt</title><type>6</type>'
    "<appattach><totallen>50</totallen></appattach></appmsg></msg>"
)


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


def src(users: str) -> bytes:
    return zstd(f"<msgsource><atuserlist>{users}</atuserlist></msgsource>".encode())


def build(root: Path) -> None:
    base = root / "plain" / "wxid_self_8b13"
    for sub in ("session", "contact", "message"):
        (base / sub).mkdir(parents=True, exist_ok=True)

    con = sqlite3.connect(base / "session" / "session.db")
    con.execute("CREATE TABLE SessionTable(username TEXT, type INT)")
    con.execute("INSERT INTO SessionTable VALUES(?,?)", (GROUP, 2))
    con.commit()
    con.close()

    con = sqlite3.connect(base / "contact" / "contact.db")
    con.execute("CREATE TABLE contact(username TEXT, alias TEXT, remark TEXT, nick_name TEXT, local_type INT)")
    con.executemany(
        "INSERT INTO contact VALUES(?,?,?,?,?)",
        [
            (GROUP, "", "", "测试群", 2),
            (SELF, "", "", "AnBot", 1),
            ("wxid_other", "", "小B备注", "小B", 1),
        ],
    )
    con.commit()
    con.close()

    con = sqlite3.connect(base / "message" / "message_0.db")
    con.execute("CREATE TABLE Name2Id(rowid INT PRIMARY KEY, user_name TEXT)")
    con.executemany("INSERT INTO Name2Id VALUES(?,?)", [(1, "wxid_other"), (2, SELF)])
    direct = "wxid_other"
    dtable = "Msg_" + hashlib.md5(direct.encode()).hexdigest()
    con.execute(
        f"CREATE TABLE {dtable}(local_id INT PRIMARY KEY, server_id INT, local_type INT, "
        "real_sender_id INT, create_time INT, message_content, source BLOB)"
    )
    con.execute(f"INSERT INTO {dtable} VALUES(?,?,?,?,?,?,?)", (1, 91, 1, 1, 1700000010, "在吗", None))
    con.execute(f"INSERT INTO {dtable} VALUES(?,?,?,?,?,?,?)", (2, 92, 1, 2, 1700000011, "收到", None))

    table = "Msg_" + hashlib.md5(GROUP.encode()).hexdigest()
    con.execute(
        f"CREATE TABLE {table}(local_id INT PRIMARY KEY, server_id INT, local_type INT, "
        "real_sender_id INT, create_time INT, message_content, source BLOB)"
    )
    rows = [
        (1, 11, 1, 1, 1700000001, "wxid_other:\n@AnBot 你好", src(SELF)),
        (2, 12, 3, 1, 1700000002, b"\x00\x01binary", None),
        (3, 13, 1, 1, 1700000003, "wxid_other:\n普通消息", src("wxid_x")),
        (4, 14, 49, 1, 1700000004, FILE_XML, None),
        (5, 15, 1, 2, 1700000005, "wxid_self:\n我来回复", src(SELF)),
        (
            6, 16, 49, 1, 1700000006,
            zstd(
                (
                    '<?xml version="1.0"?><msg><appmsg><title>@AnBot 这图说啥</title><type>57</type>'
                    "<refermsg><type>3</type><svrid>12</svrid><chatusr>wxid_other</chatusr>"
                    "<displayname>小B</displayname><content>x</content></refermsg>"
                    "</appmsg></msg>"
                ).encode()
            ),
            src(SELF),
        ),
        (
            7, 17, 34, 1, 1700000007,
            zstd(
                b'<?xml version="1.0"?><msg><voicemsg voicelength="3000" length="123" '
                b'voiceformat="4" /></msg>'
            ),
            None,
        ),
    ]
    con.executemany(f"INSERT INTO {table} VALUES(?,?,?,?,?,?,?)", rows)
    con.commit()
    con.close()

    fdir = root / "files" / "wxid_self_8b13" / "msg" / "file" / time.strftime("%Y-%m", time.localtime(1700000004))
    fdir.mkdir(parents=True, exist_ok=True)
    (fdir / "demo.txt").write_bytes(b"F" * 50)


def main() -> int:
    root = Path(tempfile.mkdtemp(prefix="woc-watch-"))
    build(root)
    files = root / "files"

    # 1) 对齐游标：不返回历史，给出 latest
    align = watch.collect(root, files, [(GROUP, -1)], do_sync=False)
    assert align["messages"] == [] and align["chats"][GROUP]["latest"] == 7
    assert align["chats"][GROUP]["name"] == "测试群"
    print("1. 游标对齐不返回历史 ✓")

    # 2) 增量：@ 判定、名称、摘要（含引用消息）
    out = watch.collect(root, files, [(GROUP, 0)], do_sync=False)
    assert [m["local_id"] for m in out["messages"]] == [1, 2, 3, 4, 5, 6, 7]
    at = out["messages"][0]
    assert at["mention_self"] is True and at["preview"] == "@AnBot 你好"
    assert at["sender_name"] == "小B备注" and at["chat_name"] == "测试群"
    assert out["messages"][1]["preview"] == "", "非文本不带摘要"
    assert out["messages"][2]["mention_self"] is False
    # 自己发的消息：is_self=True，即使 @ 了自己也不算被 @
    me = out["messages"][4]
    assert me["is_self"] is True and me["mention_self"] is False
    assert out["self"]["resolved"] is True and out["self"]["wxid"] == SELF
    print("2. @ 判定、名称与摘要 ✓")

    # 3) 非文本不卡游标：游标推到 latest
    assert out["chats"][GROUP]["next_cursor"] == 7
    print("3. 游标越过非文本消息 ✓")

    # 3b) 引用消息：zstd 解压后识别为 quote，摘要为标题，@ 判定命中
    quote = out["messages"][5]
    assert quote["type"] == "quote" and quote["preview"] == "@AnBot 这图说啥"
    assert quote["mention_self"] is True and quote["is_self"] is False
    print("3b. 引用消息识别与 @ 判定 ✓")

    # 3c) 语音消息：摘要带时长，media 元信息为 voice
    voice = out["messages"][6]
    assert voice["type"] == "voice" and voice["preview"] == "[语音 3.0s]"
    assert voice["media"]["kind"] == "voice" and voice["media"]["exists"] is False
    print("3c. 语音消息摘要与 media ✓")

    # 4) 只取增量
    tail = watch.collect(root, files, [(GROUP, 2)], do_sync=False)
    assert [m["local_id"] for m in tail["messages"]] == [3, 4, 5, 6, 7]
    print("4. since 之后只返回增量 ✓")

    # 4b) 私聊只有对方发来的算被 @（没有 atuserlist 也成立）
    dm = watch.collect(root, files, [("wxid_other", 0)], do_sync=False)
    assert dm["messages"][0]["mention_self"] is True
    assert dm["messages"][0]["is_self"] is False
    # 自己发的私聊消息不再算“有人找你”
    assert dm["messages"][1]["is_self"] is True
    assert dm["messages"][1]["mention_self"] is False
    assert dm["messages"][0]["chat_name"] == "小B备注"
    print("4b. 私聊对方发来的算被 @ ✓")

    # 5) 未知会话报错而不是空成功
    missing = watch.collect(root, files, [("nope@chatroom", 0)], do_sync=False)
    assert missing["chats"]["nope@chatroom"]["error"] == "chat_not_found"
    print("5. 未知会话明确报错 ✓")

    # 6) 文件消息（49）在事件流里也带 media，含 size
    fm = out["messages"][3]
    assert fm["local_id"] == 4 and fm["media"]["kind"] == "file"
    assert fm["media"]["size"] == 50 and fm["media"]["exists"] is True
    print("6. 文件消息带 media/size ✓")
    return 0


if __name__ == "__main__":
    sys.exit(main())
