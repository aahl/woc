"""SQLCipher 4 页面加解密（微信 Linux 4.x 参数）。

参数来自实测：page 4096、reserve 80（IV 16 + HMAC 64）、PBKDF2-SHA512 256000 轮派生
enc_key、再以 salt^0x3A 派生 mac_key（2 轮）。

page 1 与普通页的差别只在密文起点和 HMAC 覆盖范围：
  page1 : ct = raw[16:4016]，HMAC 输入 raw[16:4032] + le32(1)（跳过 16 字节 salt）
  pageN : ct = raw[0:4016]，HMAC 输入 raw[0:4032] + le32(pgno)
解密结果都要补 80 字节零保留区；page 1 还要在开头拼回 `SQLite format 3\\0`。
"""

from __future__ import annotations

import hashlib
import hmac
import struct

from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

PAGE_SIZE = 4096
RESERVE = 80
SALT_SIZE = 16
IV_SIZE = 16
KEY_SIZE = 32
KDF_ITER = 256000
HMAC_KDF_ITER = 2
HMAC_SIZE = 64
SQLITE_MAGIC = b"SQLite format 3\x00"


class PageError(Exception):
    """页面长度或 HMAC 不符。"""


def derive_keys(passphrase: bytes, salt: bytes) -> tuple[bytes, bytes]:
    """由共享口令和库 salt 派生 (enc_key, mac_key)。"""
    if len(salt) != SALT_SIZE:
        raise ValueError(f"salt 必须是 {SALT_SIZE} 字节")
    enc_key = hashlib.pbkdf2_hmac("sha512", passphrase, salt, KDF_ITER, KEY_SIZE)
    mac_key = hashlib.pbkdf2_hmac(
        "sha512", enc_key, bytes(b ^ 0x3A for b in salt), HMAC_KDF_ITER, KEY_SIZE
    )
    return enc_key, mac_key


def _hmac_input(raw: bytes, pgno: int) -> bytes:
    body = raw[16:4032] if pgno == 1 else raw[0:4032]
    return body + struct.pack("<I", pgno)


def verify_page(raw: bytes, pgno: int, mac_key: bytes) -> bool:
    """校验单页 HMAC。"""
    if len(raw) != PAGE_SIZE:
        raise PageError(f"页长度 {len(raw)} != {PAGE_SIZE}")
    mac = hmac.new(mac_key, _hmac_input(raw, pgno), hashlib.sha512).digest()
    return hmac.compare_digest(mac, raw[4032:4096])


def decrypt_page(raw: bytes, pgno: int, enc_key: bytes) -> bytes:
    """解密单页（调用方负责先校验 HMAC）。"""
    if len(raw) != PAGE_SIZE:
        raise PageError(f"页长度 {len(raw)} != {PAGE_SIZE}")
    decryptor = Cipher(algorithms.AES(enc_key), modes.CBC(raw[4016:4032])).decryptor()
    if pgno == 1:
        plain = SQLITE_MAGIC + decryptor.update(raw[16:4016]) + decryptor.finalize()
    else:
        plain = decryptor.update(raw[0:4016]) + decryptor.finalize()
    return plain + b"\0" * RESERVE


def encrypt_page(
    plain: bytes,
    pgno: int,
    enc_key: bytes,
    mac_key: bytes,
    salt: bytes,
    iv: bytes,
) -> bytes:
    """加密单页（夹具生成用）。plain 的最后 80 字节必须是零。"""
    if len(plain) != PAGE_SIZE:
        raise PageError(f"页长度 {len(plain)} != {PAGE_SIZE}")
    if plain[PAGE_SIZE - RESERVE:] != b"\0" * RESERVE:
        raise PageError(f"第 {pgno} 页的保留区不是全零，无法用该参数加密")
    if len(iv) != IV_SIZE:
        raise ValueError(f"iv 必须是 {IV_SIZE} 字节")
    encryptor = Cipher(algorithms.AES(enc_key), modes.CBC(iv)).encryptor()
    body = encryptor.update(plain[16:4016] if pgno == 1 else plain[0:4016]) + encryptor.finalize()
    raw = bytearray(PAGE_SIZE)
    if pgno == 1:
        raw[0:16] = salt
        raw[16:4016] = body
    else:
        raw[0:4016] = body
    raw[4016:4032] = iv
    mac = hmac.new(mac_key, _hmac_input(bytes(raw), pgno), hashlib.sha512).digest()
    raw[4032:4096] = mac
    return bytes(raw)


def decrypt_database(blob: bytes, passphrase: bytes) -> bytes:
    """整库解密；任何一页 HMAC 失败都抛 PageError，不产出半截结果。

    微信会把库文件预分配得比实际大（实测 message_0.db 文件 7680 页、头部只声明 147 页，
    后面全是零页）。所以先解 page1 读头部的页数，只解真正在用的部分，其余丢弃。
    """
    if len(blob) < PAGE_SIZE or len(blob) % PAGE_SIZE:
        raise PageError(f"文件长度 {len(blob)} 不是 {PAGE_SIZE} 的整数倍")
    enc_key, mac_key = derive_keys(passphrase, blob[:SALT_SIZE])

    first = blob[:PAGE_SIZE]
    if not verify_page(first, 1, mac_key):
        raise PageError("第 1 页 HMAC 校验失败")
    page1 = decrypt_page(first, 1, enc_key)
    declared = struct.unpack_from(">I", page1, 28)[0]
    total = len(blob) // PAGE_SIZE
    count = declared if 0 < declared <= total else total

    pages = [page1]
    for i in range(1, count):
        pgno = i + 1
        raw = blob[i * PAGE_SIZE:(i + 1) * PAGE_SIZE]
        if not verify_page(raw, pgno, mac_key):
            raise PageError(f"第 {pgno} 页 HMAC 校验失败")
        pages.append(decrypt_page(raw, pgno, enc_key))
    return b"".join(pages)
