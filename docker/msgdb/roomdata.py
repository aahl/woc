"""chat_room.ext_buffer 的 protobuf 解析（零依赖，手写 wire 格式）。

实测（4.1.13.29，某群 ext_buffer 1079 字节）顶层是 repeated 成员记录（field 1），
每条成员：

    1  username    string  wxid
    2  name        string  群昵称（界面里显示的那个，不是 contact 表的备注/昵称）
    3  flag        varint  含义未证实，原样透出
    4  alias       string  微信号，可能缺失

解析失败抛 RoomDataError，调用方降级为「从消息反推」，不要把失败当成"群没有成员"。
"""

from __future__ import annotations


class RoomDataError(Exception):
    """ext_buffer 不是预期的 protobuf 结构。"""


WT_VARINT = 0
WT_FIXED64 = 1
WT_LEN = 2
WT_FIXED32 = 5


def _read_varint(data: bytes, pos: int) -> tuple[int, int]:
    value = 0
    shift = 0
    while True:
        if pos >= len(data):
            raise RoomDataError("varint 越界")
        byte = data[pos]
        pos += 1
        value |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return value, pos
        shift += 7
        if shift > 63:
            raise RoomDataError("varint 过长")


def parse_fields(data: bytes) -> list[tuple[int, int, object]]:
    """把一段 protobuf wire 数据解成 [(field_no, wire_type, value)]。

    wire_type 0 → value 是 int；2 → value 是 bytes；1/5 → value 是原始 bytes。
    字段号或长度不合法就抛 RoomDataError（宁可失败，不要解出垃圾）。
    """
    out: list[tuple[int, int, object]] = []
    pos = 0
    while pos < len(data):
        tag, pos = _read_varint(data, pos)
        field_no = tag >> 3
        wire = tag & 0x07
        if field_no == 0:
            raise RoomDataError(f"非法字段号 {field_no}")
        if wire == WT_VARINT:
            value, pos = _read_varint(data, pos)
        elif wire == WT_LEN:
            size, pos = _read_varint(data, pos)
            if pos + size > len(data):
                raise RoomDataError("长度越界")
            value = data[pos:pos + size]
            pos += size
        elif wire in (WT_FIXED64, WT_FIXED32):
            size = 8 if wire == WT_FIXED64 else 4
            if pos + size > len(data):
                raise RoomDataError("fixed 越界")
            value = data[pos:pos + size]
            pos += size
        else:
            raise RoomDataError(f"不支持的 wire type {wire}")
        out.append((field_no, wire, value))
    return out


def _text(value: object) -> str:
    return value.decode("utf-8", "replace") if isinstance(value, bytes) else ""


def _member(blob: bytes) -> dict:
    member: dict = {}
    for field_no, _wire, value in parse_fields(blob):
        if field_no == 1:
            member["username"] = _text(value)
        elif field_no == 2:
            member["name"] = _text(value)
        elif field_no == 3:
            member["flag"] = value
        elif field_no == 4:
            member["alias"] = _text(value)
        # 未知字段忽略：微信升级后多出来的字段不该让解析崩掉
    return member


def decode_ext_buffer(blob: bytes) -> list[dict]:
    """解出成员列表；空 blob 或结构不对抛 RoomDataError。"""
    if not blob:
        raise RoomDataError("ext_buffer 为空")
    members: list[dict] = []
    for field_no, wire, value in parse_fields(blob):
        if field_no == 1 and wire == WT_LEN:
            member = _member(value)
            if member.get("username"):
                members.append(member)
        # 顶层其他字段（群级信息）暂不消费，忽略
    if not members:
        raise RoomDataError("没有解出任何成员")
    return members
