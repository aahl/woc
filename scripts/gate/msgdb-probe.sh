#!/usr/bin/env bash
# 读侧模块探针（doc/聊天记录读取.md §11.5 的可执行版本，本地与 CI 共用）。
# 用法：scripts/gate/msgdb-probe.sh <实例镜像>
# 检查镜像里的 /woc/msgdb 可用、cryptography/libzstd 可用、夹具能在容器内解密并回放。
# gdb 只做提示：实例镜像**不应该**带 gdb（capture 的 helper 用面板镜像）。
set -u
IMG="${1:?用法：$0 <实例镜像>}"
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
FAILED=0

note() { echo "  ✓ $*"; }
bad() {
  echo "  ✗ $*"
  [ -n "${GITHUB_ACTIONS:-}" ] && echo "::error::$*"
  FAILED=1
}

echo "读侧模块探针：$IMG"

# ① 模块可导入（用镜像里的 /woc/msgdb，不是仓库里的）
if docker run --rm --entrypoint python3 -e PYTHONPATH=/woc "$IMG" -c \
  'from msgdb import crypto, wal, store, sync; print("msgdb ok")' >/dev/null 2>&1; then
  note "① /woc/msgdb 可导入"
else
  bad "① /woc/msgdb 导入失败（镜像太旧？）"
fi

# ② cryptography + libzstd
if docker run --rm --entrypoint python3 "$IMG" -c \
  'import cryptography, ctypes; ctypes.CDLL("libzstd.so.1"); print(cryptography.__version__)' >/dev/null 2>&1; then
  note "② cryptography 与 libzstd 可用"
else
  bad "② cryptography 或 libzstd 缺失"
fi

# ③ 夹具测试（只挂 tests，不挂 msgdb，确保用的是镜像里的模块）
if docker run --rm -v "$REPO/docker/tests:/tests:ro" -e PYTHONPATH=/woc --entrypoint python3 "$IMG" /tests/test_crypto.py >/dev/null 2>&1; then
  note "③ 解密夹具通过"
else
  bad "③ 解密夹具失败"
fi

if docker run --rm -v "$REPO/docker/tests:/tests:ro" -e PYTHONPATH=/woc --entrypoint python3 "$IMG" /tests/test_wal.py >/dev/null 2>&1; then
  note "④ WAL 回放夹具通过"
else
  bad "④ WAL 回放夹具失败"
fi

if docker run --rm -v "$REPO/docker/tests:/tests:ro" -e PYTHONPATH=/woc --entrypoint python3 "$IMG" /tests/test_watch.py >/dev/null 2>&1; then
  note "④b 增量监听夹具通过"
else
  bad "④b 增量监听夹具失败"
fi

if docker run --rm -v "$REPO/docker/tests:/tests:ro" -e PYTHONPATH=/woc --entrypoint python3 "$IMG" /tests/test_media.py >/dev/null 2>&1; then
  note "④c 媒体夹具通过"
else
  bad "④c 媒体夹具失败"
fi

# ⑤ CLI 能起来（probe 不写盘）
if docker run --rm --entrypoint python3 -e PYTHONPATH=/woc "$IMG" -m msgdb --root /tmp/x --files /tmp/none probe >/dev/null 2>&1; then
  note "⑤ CLI probe 可用"
else
  bad "⑤ CLI probe 失败"
fi

# 提示项：实例镜像不该带 gdb
if docker run --rm --entrypoint sh "$IMG" -c 'command -v gdb' >/dev/null 2>&1; then
  echo "  ! 实例镜像里有 gdb（设计上 gdb 只放在面板镜像）"
fi

[ "$FAILED" -eq 0 ] && echo "全部通过"
exit "$FAILED"
