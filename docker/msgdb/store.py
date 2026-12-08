"""缓存目录、状态文件、锁、磁盘预检。

目录结构（默认 /config/.woc-msgdb）：
    passphrase      0600，64 位 hex，不换行
    state.json      每个库的源 size/mtime、wal size/salt、解密结果
    plain/<rel>.db  0600，解密并回放后的标准 SQLite
    sync.lock       防并发 sync
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

DEFAULT_ROOT = "/config/.woc-msgdb"
DEFAULT_FILES_ROOT = "/config/xwechat_files"
LOCK_STALE_SECONDS = 600


class StoreError(Exception):
    """带错误码的缓存层异常。"""

    def __init__(self, code: str, message: str = ""):
        super().__init__(message or code)
        self.code = code
        self.message = message or code


def root_dir() -> Path:
    return Path(os.environ.get("WOC_MSGDB_DIR", DEFAULT_ROOT))


def files_root() -> Path:
    return Path(os.environ.get("WOC_FILES_DIR", DEFAULT_FILES_ROOT))


def passphrase_path(root: Path) -> Path:
    return root / "passphrase"


def state_path(root: Path) -> Path:
    return root / "state.json"


def plain_root(root: Path) -> Path:
    return root / "plain"


def tmp_dir(root: Path) -> Path:
    """媒体解码产物目录（0700，文件 0600；由 media.py 负责过期清扫）。"""
    path = root / "tmp"
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    return path


def ensure_dirs(root: Path) -> None:
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    plain_root(root).mkdir(mode=0o700, parents=True, exist_ok=True)
    tmp_dir(root)
    os.chmod(root, 0o700)


def read_passphrase(root: Path) -> bytes:
    path = passphrase_path(root)
    try:
        text = path.read_text(encoding="ascii").strip()
    except FileNotFoundError:
        raise StoreError("key_missing", "没有口令文件")
    except OSError as exc:
        raise StoreError("key_invalid", f"读口令失败：{exc}")
    try:
        value = bytes.fromhex(text)
    except ValueError:
        raise StoreError("key_invalid", "口令不是合法 hex")
    if len(value) != 32:
        raise StoreError("key_invalid", f"口令长度 {len(value)} != 32")
    return value


def write_passphrase(root: Path, value: bytes) -> None:
    ensure_dirs(root)
    path = passphrase_path(root)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(value.hex(), encoding="ascii")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def load_state(root: Path) -> dict:
    path = state_path(root)
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"version": 1, "dbs": {}}
    except (OSError, ValueError):
        return {"version": 1, "dbs": {}}


def save_state(root: Path, state: dict) -> None:
    ensure_dirs(root)
    path = state_path(root)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=1), encoding="utf-8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


class SyncLock:
    """独占锁：O_EXCL 建文件；持有者进程已死或文件太旧则接管。"""

    def __init__(self, root: Path):
        self.path = root / "sync.lock"
        self.acquired = False

    def __enter__(self) -> "SyncLock":
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        for _ in range(2):
            try:
                fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            except FileExistsError:
                if self._stale():
                    self.path.unlink(missing_ok=True)
                    continue
                raise StoreError("db_busy", "已有 sync 在跑")
            with os.fdopen(fd, "w") as fh:
                fh.write(f"{os.getpid()} {int(time.time())}")
            self.acquired = True
            return self
        raise StoreError("db_busy", "锁文件反复冲突")

    def _stale(self) -> bool:
        try:
            pid_text, ts_text = self.path.read_text().split()
            pid, ts = int(pid_text), int(ts_text)
        except (OSError, ValueError):
            return True
        if time.time() - ts > LOCK_STALE_SECONDS:
            return True
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        except PermissionError:
            return False
        return False

    def __exit__(self, *exc) -> None:
        if self.acquired:
            self.path.unlink(missing_ok=True)
            self.acquired = False


def free_bytes(path: Path) -> int:
    stat = os.statvfs(path)
    return stat.f_bavail * stat.f_frsize


def tree_size(path: Path) -> int:
    total = 0
    if not path.exists():
        return 0
    for p in path.rglob("*.db"):
        try:
            total += p.stat().st_size
        except OSError:
            continue
    return total


def evict_lru(plain: Path, limit_bytes: int, keep: set[Path]) -> list[Path]:
    """按 mtime 从旧到新删，直到总量回到上限内；keep 里的不删。"""
    files = []
    if plain.exists():
        for p in plain.rglob("*.db"):
            try:
                files.append((p.stat().st_mtime, p))
            except OSError:
                continue
    total = sum(p.stat().st_size for _, p in files if p.exists())
    if total <= limit_bytes:
        return []
    removed = []
    for _, p in sorted(files):
        if total <= limit_bytes:
            break
        if p in keep:
            continue
        try:
            size = p.stat().st_size
            p.unlink()
            total -= size
            removed.append(p)
        except OSError:
            continue
    return removed
