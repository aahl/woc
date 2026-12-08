// 读侧：实例内 `python3 -m msgdb` 的封装。只做编排（exec、超时、错误码），不碰聊天数据。
// 口令永远不从 MCP 工具入参走，只经面板管理路由写进实例卷。

import type { Instance } from './store.js';
import { dockerClient, execCreate } from './docker.js';

const DEFAULT_TIMEOUT_MS = 20000;
const SYNC_TIMEOUT_MS = Number(process.env.WOC_DB_SYNC_TIMEOUT_MS || 20000);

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

/** 查询：把 CLI 子命令的结果原样返回（MCP 工具与面板共用）。 */
export async function msgdbQuery(
  inst: Instance,
  command: 'chats' | 'messages' | 'search' | 'contacts' | 'members',
  args: string[],
): Promise<MsgdbResult> {
  return normalize(await runMsgdb(inst, [command, ...args]));
}
