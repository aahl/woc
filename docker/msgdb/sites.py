"""版本 / 架构 → 口令交接断点偏移表（相对 PIE 基址）。

断点位置：`sqlcipher_codec_ctx_set_pass(ctx, pass, len, for_ctx)` 的函数入口。
命中时寄存器即口令：x86_64 读 `rsi`（数据指针）/ `rdx`（长度），
aarch64 读 `x1` / `x2`；长度应为 32。

为什么是这个函数而不是 WCDB 的 std::string 交接点：口令在进入 set_pass 前会被
std::string 复制若干次（libc++ 内部 memcpy），那些调用点既热又通用，不适合下断；
set_pass 是每个库派生密钥时必然经过、且参数就是明文的唯一位置。

条目只登记**实测过**的版本。新版本先按 `doc/聊天记录读取.md` §4.3 的流程定位，
不要猜偏移。

实测记录（4.1.13.29 / aarch64，build 4067695901）：
  - 环境无 gdb，改用零依赖 LD_PRELOAD 钩子记录长度 32 的 memcpy（返回地址 + 内容），
    再用 session.db 首页 HMAC 离线校验候选；
  - 同一条口令在 set_pass 内被复制 24 次，20/20 个库首页 HMAC 通过；
  - set_pass 内的 memcpy 调用在 0x85B2C3C（x1=源，x2=长度），入口 0x85B2BA0 更好用；
  - 调用方：0x85B3A24（SQLite key API 路径）、0x8596A18（PRAGMA key 路径）。
"""

# (version, arch) -> 断点偏移
SITES = {
    ("4.1.13.26", "x86_64"): 0x62A2C73,   # weflow-cli 实测
    ("4.1.13.29", "aarch64"): 0x85B2BA0,  # 本机实测，见模块 docstring
}

# arch -> (数据指针寄存器, 长度寄存器)
REGISTERS = {
    "x86_64": ("rsi", "rdx"),
    "aarch64": ("x1", "x2"),
}

# 口令长度；长度不符的命中一律丢弃
PASSPHRASE_LEN = 32


def lookup(version: str, arch: str):
    """返回 (断点偏移, 数据寄存器, 长度寄存器)；未登记返回 None。"""
    offset = SITES.get((version, arch))
    if offset is None:
        return None
    ptr_reg, len_reg = REGISTERS[arch]
    return offset, ptr_reg, len_reg
