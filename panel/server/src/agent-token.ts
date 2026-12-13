/**
 * ACP agent 的会话级 scoped token（doc/agent.md §4.2）。
 *
 * - token = `woc1.<payload base64url>.<hmac base64url>`，claims 只有 `{v,sid,gen,exp}`；
 * - 真正的权限在服务端 `SessionRecord` 里：`{instance,wxid,chat,mode,gen,state}`；
 * - `gen++` 立即作废旧 token，不必等过期；
 * - 记录只在内存：面板重启后旧 token 全部失效（fail-closed），agent 容器本来也会被杀掉重建。
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export type AgentMode = 'observe' | 'auto';

export const OBSERVE_TOOLS = [
  'woc_get_messages',
  'woc_search_messages',
  'woc_get_chat_members',
  'woc_get_media',
] as const;

export const AUTO_TOOLS = [
  ...OBSERVE_TOOLS,
  'woc_prepare_file',
  'woc_queue_send',
  'woc_queue_status',
  'woc_queue_cancel',
  'woc_queue_resume',
] as const;

export interface SessionInput {
  instance: string;
  /** 不带目录后缀的 wxid，见 doc/agent.md §5.2 */
  wxid: string;
  /** 本会话的 username：群是 `xxx@chatroom`，私聊是联系人 username */
  chat: string;
  mode: AgentMode;
  /** 是否允许发送图片/视频 */
  allowMedia?: boolean;
  /** 默认 8 小时；由调用方按会话寿命决定 */
  ttlMs?: number;
}

interface SessionRecord extends SessionInput {
  sid: string;
  gen: number;
  state: 'active' | 'revoked';
  exp: number;
  jobs: Set<string>;
}

interface TurnState {
  open: boolean;
  accepted: number;
  maxSends: number;
  reserved: boolean;
  attempts: number;
}

export type SendReservation = { ok: true } | { ok: false; error: 'turn_closed' | 'turn_already_sent' | 'turn_send_limit' | 'turn_attempts_exceeded' };

export interface AgentScope {
  sid: string;
  instance: string;
  wxid: string;
  chat: string;
  mode: AgentMode;
  /** 是否允许发送图片/视频 */
  allowMedia: boolean;
  /** 该 token 允许出现的工具名 */
  tools: ReadonlySet<string>;
  ownsJob(jobId: string): boolean;
  rememberJob(jobId: string): void;
}

export interface CreatedSession {
  token: string;
  scope: AgentScope;
}

const DEFAULT_TTL_MS = 8 * 60 * 60_000;

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export class AgentSessions {
  private readonly records = new Map<string, SessionRecord>();
  private readonly turns = new Map<string, TurnState>();
  /** 用 MCP_AUTH_TOKEN 派生独立的 HMAC key，避免和其它用途共用同一把密钥。 */
  private readonly key: Buffer;

  constructor(secret: string, private readonly now: () => number = () => Date.now()) {
    if (!secret) throw new Error('agent sessions require a non-empty secret');
    this.key = createHash('sha256').update('woc-agent-token-v1\0').update(secret, 'utf8').digest();
  }

  create(input: SessionInput): CreatedSession {
    this.prune();
    const sid = randomBytes(16).toString('hex');
    const gen = 1;
    const exp = this.now() + (input.ttlMs ?? DEFAULT_TTL_MS);
    const record: SessionRecord = { ...input, sid, gen, state: 'active', exp, jobs: new Set() };
    this.records.set(sid, record);
    return { token: this.sign(record), scope: this.scope(record) };
  }

  /** 立即作废：gen++，旧 token 因为 gen 对不上而被拒绝。 */
  bump(sid: string): boolean {
    const record = this.records.get(sid);
    if (!record || record.state === 'revoked') return false;
    record.gen += 1;
    record.jobs.clear();
    this.turns.delete(sid);
    return true;
  }

  revoke(sid: string): boolean {
    const record = this.records.get(sid);
    if (!record) return false;
    record.state = 'revoked';
    record.gen += 1;
    record.jobs.clear();
    this.turns.delete(sid);
    return true;
  }

  /** 修改模式：调用方必须重建 ACP 会话；这里同时 bump，保证旧 token 失效。 */
  setMode(sid: string, mode: AgentMode): boolean {
    const record = this.records.get(sid);
    if (!record || record.state === 'revoked') return false;
    record.mode = mode;
    return this.bump(sid);
  }

  /** 开始一轮：清理上一轮的发送许可。返回 false 表示会话已不存在/已作废。 */
  beginTurn(sid: string, maxSends = 1): boolean {
    const record = this.records.get(sid);
    if (!record || record.state !== 'active') return false;
    const limit = Number.isInteger(maxSends) && maxSends >= 0 ? maxSends : 1;
    this.turns.set(sid, { open: true, accepted: 0, maxSends: limit, reserved: false, attempts: 0 });
    return true;
  }

  /** 结束一轮：之后到达的发送一律 turn_closed，不跨轮补发。 */
  endTurn(sid: string): void {
    const turn = this.turns.get(sid);
    if (turn) turn.open = false;
  }

  /**
   * 发送前占位。一轮成功受理最多一条；校验失败可以重试，但最多 3 次。
   * 调用方在 enqueue 成功后 commit，失败则 release。
   */
  reserveSend(sid: string): SendReservation {
    const turn = this.turns.get(sid);
    if (!turn?.open) return { ok: false, error: 'turn_closed' };
    if (turn.reserved) return { ok: false, error: 'turn_already_sent' };
    if (turn.maxSends !== 0 && turn.accepted >= turn.maxSends) {
      return { ok: false, error: turn.maxSends === 1 ? 'turn_already_sent' : 'turn_send_limit' };
    }
    if (turn.attempts >= 3) return { ok: false, error: 'turn_attempts_exceeded' };
    turn.reserved = true;
    return { ok: true };
  }

  commitSend(sid: string): void {
    const turn = this.turns.get(sid);
    if (!turn) return;
    turn.accepted += 1;
    turn.reserved = false;
  }

  releaseSend(sid: string): void {
    const turn = this.turns.get(sid);
    if (!turn) return;
    turn.reserved = false;
    turn.attempts += 1;
  }

  /** 校验 token 并返回当前有效 scope；任何一项不匹配都返回 null。 */
  verify(token: string): AgentScope | null {
    this.prune();
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== 'woc1') return null;
    const [, payload, sig] = parts;
    const expected = this.signature(payload);
    if (!safeEqual(sig, expected)) return null;

    let claims: { v?: number; sid?: string; gen?: number; exp?: number };
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (claims.v !== 1 || typeof claims.sid !== 'string' || typeof claims.gen !== 'number' || typeof claims.exp !== 'number') {
      return null;
    }
    if (claims.exp <= this.now()) return null;
    const record = this.records.get(claims.sid);
    if (!record || record.state !== 'active' || record.gen !== claims.gen || record.exp !== claims.exp) return null;
    return this.scope(record);
  }

  get(sid: string): { instance: string; wxid: string; chat: string; mode: AgentMode; gen: number; state: string } | null {
    const record = this.records.get(sid);
    if (!record) return null;
    const { instance, wxid, chat, mode, gen, state } = record;
    return { instance, wxid, chat, mode, gen, state };
  }

  private sign(record: SessionRecord): string {
    const payload = b64url(Buffer.from(JSON.stringify({
      v: 1,
      sid: record.sid,
      gen: record.gen,
      exp: record.exp,
    }), 'utf8'));
    return `woc1.${payload}.${this.signature(payload)}`;
  }

  private signature(payload: string): string {
    return createHmac('sha256', this.key).update(`woc1.${payload}`).digest('base64url');
  }

  private scope(record: SessionRecord): AgentScope {
    const tools = new Set<string>(record.mode === 'auto' ? AUTO_TOOLS : OBSERVE_TOOLS);
    return {
      sid: record.sid,
      instance: record.instance,
      wxid: record.wxid,
      chat: record.chat,
      mode: record.mode,
      allowMedia: record.allowMedia === true,
      tools,
      ownsJob: (jobId) => record.jobs.has(jobId),
      rememberJob: (jobId) => { record.jobs.add(jobId); },
    };
  }

  private prune(): void {
    const ts = this.now();
    for (const [sid, record] of this.records) {
      if (record.exp <= ts) this.records.delete(sid);
    }
  }
}

/** 从 Authorization 头里取 Bearer 原文；格式不对返回 null。 */
export function bearerValue(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const m = /^\s*Bearer\s+(\S+)\s*$/i.exec(authHeader);
  return m ? m[1] : null;
}
