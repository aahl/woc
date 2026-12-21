// 读侧：实例内 `python3 -m msgdb` 的封装。只做编排（exec、超时、错误码），不碰聊天数据。
// 口令永远不从 MCP 工具入参走，只经面板管理路由写进实例卷。

import os from 'node:os';
import { Transform } from 'node:stream';
import type { Instance } from './store.js';
import type { WatchResult } from './events.js';
import { dockerClient, execCreate } from './docker.js';

const DEFAULT_TIMEOUT_MS = 20000;
const SYNC_TIMEOUT_MS = Number(process.env.WOC_DB_SYNC_TIMEOUT_MS || 20000);
const CAPTURE_TIMEOUT_MS = 600_000;

export type MsgdbError = { ok: false; error: string; message?: string };

export interface MsgdbResult {
  ok: boolean;
  error?: string;
  message?: string;
  [key: string]: unknown;
}

async function runMsgdb(inst: Instance, args: string[], timeoutMs = DEFAULT_TIMEOUT_MS): Promise<MsgdbResult> {
  const c = dockerClient.getContainer(inst.containerName);
  let exec;
  try {
    exec = await execCreate(c, {
      Cmd: ['python3', '-m', 'msgdb', ...args],
      Env: ['PYTHONPATH=/woc'],
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      User: 'abc',
    });
  } catch (e: any) {
    return { ok: false, error: 'instance_stopped', message: String(e?.message || e) };
  }

  const stream = await exec.start({ hijack: true, stdin: false });
  const out = await new Promise<string>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      stream.destroy();
      reject(Object.assign(new Error('msgdb 执行超时'), { code: 'timeout' }));
    }, timeoutMs);
    dockerClient.modem.demuxStream(
      stream,
      { write: (b: Buffer) => { stdout += b.toString('utf8'); } } as any,
      { write: (b: Buffer) => { stderr += b.toString('utf8'); } } as any,
    );
    stream.on('end', () => { clearTimeout(timer); resolve(stdout || stderr); });
    stream.on('error', (e: Error) => { clearTimeout(timer); reject(e); });
  }).catch((e: any) => {
    if (e?.code === 'timeout') return '';
    throw e;
  });

  if (!out.trim()) return { ok: false, error: 'msgdb_no_output' };
  try {
    return JSON.parse(out) as MsgdbResult;
  } catch {
    return { ok: false, error: 'msgdb_bad_output', message: out.slice(0, 300) };
  }
}

function normalize(res: MsgdbResult): MsgdbResult {
  if (res.ok) return res;
  const message = String(res.message || '');
  if (/No module named '?msgdb/i.test(message)) {
    return { ok: false, error: 'msgdb_tools_missing', message: '实例镜像太旧，没有 /woc/msgdb' };
  }
  return res;
}

/** 状态：账号、各库、缓存、口令是否存在。 */
export async function msgdbStatus(inst: Instance): Promise<MsgdbResult> {
  return normalize(await runMsgdb(inst, ['probe']));
}

/** 同步：解密变更的库到缓存。 */
export async function msgdbSync(inst: Instance): Promise<MsgdbResult> {
  return normalize(await runMsgdb(inst, ['sync'], SYNC_TIMEOUT_MS));
}

/** 写口令：先落盘，再用真实库首页 HMAC 校验。 */
export async function msgdbSetPassphrase(inst: Instance, hex: string): Promise<MsgdbResult> {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    return { ok: false, error: 'key_invalid', message: '口令必须是 64 位 hex' };
  }
  const c = dockerClient.getContainer(inst.containerName);
  const exec = await execCreate(c, {
    Cmd: ['sh', '-c', `mkdir -p /config/.woc-msgdb && chmod 700 /config/.woc-msgdb && printf %s '${hex}' > /config/.woc-msgdb/passphrase && chmod 600 /config/.woc-msgdb/passphrase`],
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    User: 'abc',
  });
  await new Promise<void>((resolve, reject) => {
    exec.start({ hijack: true, stdin: false }, (err: any, stream: any) => {
      if (err) return reject(err);
      stream.resume();
      stream.on('end', () => resolve());
      stream.on('error', reject);
    });
  });
  return normalize(await runMsgdb(inst, ['key', 'verify']));
}

/** 清除：口令、明文缓存、状态一起删。 */
export async function msgdbForget(inst: Instance): Promise<MsgdbResult> {
  const c = dockerClient.getContainer(inst.containerName);
  const exec = await execCreate(c, {
    Cmd: ['sh', '-c', 'rm -rf /config/.woc-msgdb/passphrase /config/.woc-msgdb/plain /config/.woc-msgdb/state.json /config/.woc-msgdb/sync.lock'],
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    User: 'abc',
  });
  await new Promise<void>((resolve, reject) => {
    exec.start({ hijack: true, stdin: false }, (err: any, stream: any) => {
      if (err) return reject(err);
      stream.resume();
      stream.on('end', () => resolve());
      stream.on('error', reject);
    });
  });
  return { ok: true };
}

// ---------- capture：一次性 gdb 授权 ----------
// helper 用面板镜像启动（里面有 gdb），共享实例的 pid 命名空间并临时拿 SYS_PTRACE；
// 实例容器本身不加权限、不升级。命中后读 x1/x2，把 32 字节写进实例卷，由实例内的
// `msgdb key verify --raw` 校验通过后才转正。

export type CapturePhase = 'idle' | 'waiting_login' | 'hit' | 'validating' | 'done' | 'failed';

export interface CaptureState {
  phase: CapturePhase;
  started_at?: number;
  error?: string;
  message?: string;
}

const captures = new Map<string, CaptureState>();

const GDB_SCRIPT = `import gdb, os
OFFSET = int(os.environ["OFFSET"], 0)
inf = gdb.selected_inferior()
base = None
with open(f"/proc/{inf.pid}/maps") as fh:
    for line in fh:
        if line.rstrip().endswith("/wechat") and " 00000000 " in line:
            base = int(line.split("-")[0], 16)
            break
if base is None:
    print("capture: cannot find wechat base")
    gdb.execute("detach")
    gdb.execute("quit")
else:
    class Bp(gdb.Breakpoint):
        def stop(self):
            try:
                x1 = int(gdb.parse_and_eval("$x1"))
                x2 = int(gdb.parse_and_eval("$x2"))
                if 0 < x2 <= 64:
                    data = bytes(gdb.selected_inferior().read_memory(x1, x2))
                    if len(data) == 32:
                        with open("/config/.woc-msgdb/capture.raw", "wb") as out:
                            out.write(data)
            except Exception:
                pass
            try:
                gdb.execute("detach")
                gdb.execute("quit")
            except Exception:
                pass
            return True
    Bp(f"*{base + OFFSET}")
    gdb.execute("continue")
`;

function helperName(instanceId: string): string {
  return `woc-capture-${instanceId}`;
}

async function execShell(inst: Instance, script: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<{ code: number; out: string }> {
  const c = dockerClient.getContainer(inst.containerName);
  const exec = await execCreate(c, {
    Cmd: ['sh', '-c', script],
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    User: 'abc',
  });
  const stream = await exec.start({ hijack: true, stdin: false });
  const out = await new Promise<string>((resolve, reject) => {
    let text = '';
    const timer = setTimeout(() => { stream.destroy(); resolve(text); }, timeoutMs);
    dockerClient.modem.demuxStream(stream, { write: (b: Buffer) => { text += b.toString('utf8'); } } as any, { write: () => {} } as any);
    stream.on('end', () => { clearTimeout(timer); resolve(text); });
    stream.on('error', () => { clearTimeout(timer); resolve(text); });
  });
  const info = await exec.inspect().catch(() => null);
  return { code: info?.ExitCode ?? -1, out: out.trim() };
}

async function panelImage(): Promise<string> {
  // 允许用别的镜像跑 helper（比如临时验证用的带 gdb 镜像）；默认用面板自己的镜像。
  if (process.env.WOC_CAPTURE_IMAGE) return process.env.WOC_CAPTURE_IMAGE;
  const self = dockerClient.getContainer(os.hostname());
  const info = await self.inspect();
  return info.Config.Image;
}

async function removeHelper(instanceId: string): Promise<void> {
  await dockerClient.getContainer(helperName(instanceId)).remove({ force: true }).catch(() => {});
}

async function helperLogs(instanceId: string): Promise<string> {
  try {
    const c = dockerClient.getContainer(helperName(instanceId));
    const buf = (await c.logs({ stdout: true, stderr: true, tail: 20 })) as Buffer;
    return buf.toString('utf8').replace(/\u0001|\u0002/g, '').trim().slice(0, 300);
  } catch {
    return '';
  }
}

export function msgdbCaptureState(inst: Instance): CaptureState {
  return captures.get(inst.id) ?? { phase: 'idle' };
}

export async function msgdbCaptureStart(inst: Instance): Promise<CaptureState> {
  const current = captures.get(inst.id);
  if (current && ['waiting_login', 'hit', 'validating'].includes(current.phase)) return current;

  const version = (await execShell(inst, 'cat /config/wechat/.woc-version 2>/dev/null')).out.trim();
  const arch = (await execShell(inst, 'uname -m')).out.trim();
  if (!version) {
    return { phase: 'failed', error: 'capture_unsupported', message: '读不到微信版本（/config/wechat/.woc-version）' };
  }
  const site = await runMsgdb(inst, ['sites', '--version', version, '--arch', arch]);
  if (!site.ok) {
    const state: CaptureState = {
      phase: 'failed',
      error: 'capture_unsupported',
      message: `版本 ${version}/${arch} 不在断点表；请改用粘贴口令`,
    };
    captures.set(inst.id, state);
    return state;
  }

  await removeHelper(inst.id);
  const image = await panelImage();
  const script = [
    'pid=""; for d in /proc/[0-9]*; do [ "$(cat "$d/comm" 2>/dev/null)" = "wechat" ] && { pid=${d#/proc/}; break; }; done; [ -n "$pid" ] || { echo "wechat not running"; exit 2; }',
    "cat > /tmp/cap.py <<'PY'",
    GDB_SCRIPT.trimEnd(),
    'PY',
    'gdb -q -nx -batch -p "$pid" -x /tmp/cap.py',
    'chown "${PUID:-1000}:${PGID:-1000}" /config/.woc-msgdb/capture.raw 2>/dev/null || true',
  ].join('\n');
  const helper = await dockerClient.createContainer({
    name: helperName(inst.id),
    Image: image,
    Entrypoint: ['sh', '-c'],
    Cmd: [script],
    Env: [`OFFSET=${Number(site.offset)}`, `PUID=${process.env.PUID || '1000'}`, `PGID=${process.env.PGID || '1000'}`],
    HostConfig: {
      PidMode: `container:${inst.containerName}`,
      CapAdd: ['SYS_PTRACE'],
      VolumesFrom: [inst.containerName],
      NetworkMode: 'none',
    },
  } as any);
  await helper.start();
  const state: CaptureState = { phase: 'waiting_login', started_at: Date.now() };
  captures.set(inst.id, state);
  return state;
}

export async function msgdbCapturePoll(inst: Instance): Promise<CaptureState> {
  const state = captures.get(inst.id);
  if (!state || state.phase === 'idle' || state.phase === 'done' || state.phase === 'failed') {
    return state ?? { phase: 'idle' };
  }

  if (state.started_at && Date.now() - state.started_at > CAPTURE_TIMEOUT_MS) {
    await removeHelper(inst.id);
    const failed: CaptureState = { phase: 'failed', error: 'capture_timeout', message: '600 秒内没有完成登录' };
    captures.set(inst.id, failed);
    return failed;
  }

  const raw = await execShell(inst, 'test -s /config/.woc-msgdb/capture.raw && echo yes || echo no');
  if (raw.out === 'yes') {
    state.phase = 'validating';
    captures.set(inst.id, state);
    const check = await runMsgdb(inst, ['key', 'verify', '--raw', '/config/.woc-msgdb/capture.raw']);
    await execShell(inst, 'rm -f /config/.woc-msgdb/capture.raw');
    await removeHelper(inst.id);
    if (check.ok) {
      const done: CaptureState = { phase: 'done', started_at: state.started_at };
      captures.set(inst.id, done);
      return done;
    }
    const failed: CaptureState = {
      phase: 'failed',
      error: (check as any).error || 'key_invalid',
      message: (check as any).message || '捕获到的口令没有通过首页校验',
    };
    captures.set(inst.id, failed);
    return failed;
  }

  const helper = dockerClient.getContainer(helperName(inst.id));
  const info = await helper.inspect().catch(() => null);
  if (!info || !info.State?.Running) {
    const logs = await helperLogs(inst.id);
    await removeHelper(inst.id);
    const noGdb = /gdb: (not found|command not found)/i.test(logs);
    const failed: CaptureState = {
      phase: 'failed',
      error: noGdb ? 'capture_unsupported' : 'capture_crashed_client',
      message: noGdb ? 'helper 镜像里没有 gdb（面板镜像需要重建）' : logs || '调试器退出但没有捕获到口令；客户端可能被 attach 搞崩了',
    };
    captures.set(inst.id, failed);
    return failed;
  }

  state.phase = 'hit';
  captures.set(inst.id, state);
  return state;
}

export async function msgdbCaptureCancel(inst: Instance): Promise<CaptureState> {
  await removeHelper(inst.id);
  await execShell(inst, 'rm -f /config/.woc-msgdb/capture.raw');
  captures.delete(inst.id);
  return { phase: 'idle' };
}

/** 查询：把 CLI 子命令的结果原样返回（MCP 工具与面板共用）。 */
// ---------- 媒体（doc §15） ----------

export interface MediaLocate {
  ok: boolean;
  error?: string;
  message?: string;
  kind?: string;
  variant?: string;
  path?: string;
  size?: number;
  mime?: string;
  file_md5?: string;
  create_time?: number;
}

/** 媒体定位：实例侧解映射 + （图片）V2 解码落 tmp；返回面板要的元信息与容器内路径。 */
export async function msgdbMediaLocate(inst: Instance, chat: string, localId: number, account?: string): Promise<MediaLocate> {
  const args = ['media', 'locate', '--chat', chat, '--local-id', String(localId)];
  const acct = account ?? inst.wxid;
  if (acct) args.push('--account', acct);
  const res = await runMsgdb(inst, args, 30000);
  return res as MediaLocate;
}

/**
 * 从实例容器里取单个文件的流。getArchive 返回的是 tar，这里做最小抽取：
 * 跳过 pax/长名扩展头，遇到第一个常规文件就把正文原样透传，一个连接只取一个文件。
 */
export function fileStreamFromContainer(inst: Instance, path: string): Promise<NodeJS.ReadableStream | null> {
  return (async () => {
    let tar: NodeJS.ReadableStream;
    try {
      tar = (await dockerClient.getContainer(inst.containerName).getArchive({ path })) as NodeJS.ReadableStream;
    } catch {
      return null;
    }
    let header = Buffer.alloc(0);
    let bodyLeft = -1; // -1 = 还在读头；>=0 = 正文剩余
    let done = false;
    const out = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        if (done) return cb();
        while (chunk.length > 0) {
          if (bodyLeft < 0) {
            const need = 512 - header.length;
            const take = chunk.subarray(0, need);
            header = Buffer.concat([header, take]);
            chunk = chunk.subarray(take.length);
            if (header.length < 512) return cb();
            if (header.subarray(0, 512).every((b) => b === 0)) {
              done = true;
              return cb();
            }
            const typeflag = String.fromCharCode(header[156]);
            const size = parseInt(header.subarray(124, 136).toString().replace(/\0| /g, ''), 8) || 0;
            if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L') {
              bodyLeft = Math.ceil(size / 512) * 512; // pax 头：整段跳过
              header = Buffer.alloc(0);
              continue;
            }
            bodyLeft = size;
            header = Buffer.alloc(0);
          } else {
            const take = chunk.subarray(0, bodyLeft);
            bodyLeft -= take.length;
            chunk = chunk.subarray(take.length);
            this.push(take);
            if (bodyLeft === 0) {
              done = true;
              return cb();
            }
          }
        }
        cb();
      },
    });
    tar.on('error', (e) => out.destroy(e as Error));
    tar.pipe(out);
    return out as NodeJS.ReadableStream;
  })();
}

/** 事件流：取指定会话在游标之后的新消息（内含一次增量 sync）。 */
export async function msgdbWatch(
  inst: Instance,
  chats: { chat: string; since: number }[],
): Promise<WatchResult> {
  const args = ['watch', ...chats.flatMap((c) => ['--chat', `${c.chat}:${c.since}`])];
  // 绑定账号后始终显式指定，历史账号目录再多也不会让事件流停在 account_required
  if (inst.wxid) args.push('--account', inst.wxid);
  return normalize(await runMsgdb(inst, args, 15000)) as WatchResult;
}

export interface AccountsResult extends MsgdbResult {
  data_accounts?: Array<{
    account: string; wxid: string; db_storage_mtime: number; newest_db_mtime: number;
    db_bytes: number; shards: number; session: boolean; contact: boolean; login: boolean;
  }>;
  login_accounts?: Array<{ wxid: string; dir_mtime: number; key_mtime: number | null; key_bytes: number | null; wal_bytes: number }>;
  cache_accounts?: string[];
  guess?: { account: string | null; reason: string };
  needs_choice?: boolean;
}

/** 账号探测：只 stat 实例里的目录，不解密、不读文件内容。 */
export async function msgdbAccounts(inst: Instance): Promise<AccountsResult> {
  return normalize(await runMsgdb(inst, ['accounts'])) as AccountsResult;
}

/** 事件流 chat=* 用：列出缓存里的会话 username。 */
export async function msgdbChatNames(inst: Instance): Promise<string[]> {
  const res = await runMsgdb(inst, ['chats', '--limit', '200']);
  if (!res.ok) throw new Error(String(res.message || res.error));
  const chats = (res as { chats?: Array<{ chat: string }> }).chats ?? [];
  return chats.map((c) => c.chat);
}

export async function msgdbQuery(
  inst: Instance,
  command: 'chats' | 'messages' | 'search' | 'contacts' | 'members',
  args: string[],
): Promise<MsgdbResult> {
  return normalize(await runMsgdb(inst, [command, ...args]));
}

export async function msgdbOpenChatTarget(inst: Instance, username: string): Promise<MsgdbResult> {
  const result = normalize(await runMsgdb(inst, ['open-chat-target', '--', username]));
  if (result.error === 'msgdb_bad_output' && /invalid choice: 'open-chat-target'/.test(result.message ?? '')) {
    return { ok: false, error: 'msgdb_tools_missing', message: '请升级实例镜像以使用打开会话工具' };
  }
  return result;
}
