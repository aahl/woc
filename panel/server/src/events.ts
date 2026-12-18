/**
 * 只读消息事件流（GET /api/events）。
 * 
 * 设计见 doc/聊天记录读取.md §14。要点：
 * - 共用 MCP token（Authorization: Bearer），独立开关，关着返回 404；
 * - 自定义 SSE，事件体是「能包成 JSON-RPC 通知」的形状；
 * - 事件源是面板轮询：有订阅者才跑，默认 5 s 一轮（WOC_EVENTS_POLL_MS 可调），最后一个订阅者断开即停；
 * - 只带 80 字摘要，全文仍走 woc_get_messages；事件不是数据源。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { signMediaId } from './media-handle.js';
import type { Instance } from './store.js';

export interface WatchMediaInfo {
  kind: string;
  variant?: string;
  size?: number | null;
  file_md5: string;
  create_time: number;
  exists: boolean;
}

export interface WatchMessage {
  chat: string;
  chat_name: string;
  local_id: number;
  ts: number;
  sender: string;
  sender_name: string;
  type: string;
  preview: string;
  mention_self: boolean;
  /** true=自己发的；false=确认是别人；null=无法确认（缺表/缺列、发送者 ID 缺失等） */
  is_self: boolean | null;
  media?: WatchMediaInfo;
}

export interface WatchResult {
  ok: boolean;
  error?: string;
  message?: string;
  passphrase?: boolean;
  self?: { wxid: string | null; name: string | null; resolved: boolean };
  chats?: Record<string, { name: string; next_cursor: number; latest: number; error?: string }>;
  messages?: WatchMessage[];
}

export interface EventStreamDeps {
  enabled: boolean;
  token: string;
  allowedHosts: string[];
  findInstance: (id: string) => Instance | undefined;
  fetchMessages: (inst: Instance, chats: { chat: string; since: number }[]) => Promise<WatchResult>;
  listChats?: (inst: Instance) => Promise<string[]>;
  allowedInstances?: string[];
  /** 服务端白名单：非空时只允许这些会话，且禁用 chat=* */
  allowedChats?: string[];
  panelVersion?: string;
  log?: (line: string) => void;
  now?: () => number;
  pollIntervalMs?: number;
  ringSize?: number;
  ringTtlMs?: number;
  queueLimit?: number;
  maxConnections?: number;
  connectsPerMinute?: number;
  heartbeatMs?: number;
  /** chat=* 会话名单的刷新间隔，默认 60s（新拉的群无需重启/重连即可被发现） */
  chatsRefreshMs?: number;
}

interface Sub {
  id: number;
  instanceId: string;
  chats: string[];
  mentionSelf: boolean;
  types: Set<string>;
  queue: string[];
  dropped: number;
  writing: boolean;
  lastWriteAt: number;
  closed: boolean;
  closing: boolean;
  res: NodeJS.WritableStream & { write: (chunk: string) => boolean; once: (ev: string, fn: () => void) => void; end?: () => void };
}

export interface EventConsumer {
  /** 只关心这些会话；空数组表示不限制 */
  instanceId: string;
  chats: string[];
  onMessages: (messages: WatchMessage[]) => void;
  onError?: (code: string, message: string) => void;
}

interface ConsumerEntry extends EventConsumer {
  id: number;
}

interface RingEntry {
  seq: number;
  instanceId: string;
  chats: string[];
  mentionSelf: boolean;
  type: string;
  at: number;
  frame: string;
}

const DEFAULT_POLL_MS = 5000;
const DEFAULT_RING = 500;
const DEFAULT_RING_TTL_MS = 10 * 60 * 1000;
const DEFAULT_QUEUE = 200;
const DEFAULT_MAX_CONNECTIONS = 8;
const DEFAULT_CONNECTS_PER_MINUTE = 10;
const DEFAULT_HEARTBEAT_MS = 15000;
const DEFAULT_CHATS_REFRESH_MS = 60_000;
const FAILURE_LIMIT = 10;

function sseFrame(event: string, data: unknown, id?: number): string {
  const lines: string[] = [];
  if (id !== undefined) lines.push(`id: ${id}`);
  lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join('\n')}\n\n`;
}

function parseList(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
  if (typeof raw === 'string') return raw.split(',').map((s) => s.trim()).filter(Boolean);
  return [];
}

function bearerOk(header: string | undefined, token: string): boolean {
  if (!token) return false;
  if (!header) return false;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!m) return false;
  const given = m[1];
  if (given.length !== token.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i += 1) diff |= given.charCodeAt(i) ^ token.charCodeAt(i);
  return diff === 0;
}

export class EventHub {
  private readonly deps: EventStreamDeps;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly pollMs: number;
  private readonly ringSize: number;
  private readonly ringTtl: number;
  private readonly queueLimit: number;
  private readonly maxConnections: number;
  private readonly connectsPerMinute: number;
  private readonly heartbeatMs: number;
  private readonly chatsRefreshMs: number;

  private readonly subs = new Map<number, Sub>();
  private readonly consumers = new Map<number, ConsumerEntry>();
  private readonly ring: RingEntry[] = [];
  private readonly cursors = new Map<string, number>(); // `${instanceId}\0${chat}`
  private readonly allChats = new Map<string, string[]>();
  private readonly allChatsAt = new Map<string, number>();
  private readonly connects: number[] = [];
  private readonly failures = new Map<string, number>();

  private seq = 0;
  private nextId = 1;
  private lastSyncAt = 0;
  private hasPassphrase: boolean | null = null; // 首次轮询成功前未知
  private pollTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(deps: EventStreamDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? ((line: string) => console.log(line));
    this.pollMs = deps.pollIntervalMs ?? DEFAULT_POLL_MS;
    this.ringSize = deps.ringSize ?? DEFAULT_RING;
    this.ringTtl = deps.ringTtlMs ?? DEFAULT_RING_TTL_MS;
    this.queueLimit = deps.queueLimit ?? DEFAULT_QUEUE;
    this.maxConnections = deps.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
    this.connectsPerMinute = deps.connectsPerMinute ?? DEFAULT_CONNECTS_PER_MINUTE;
    this.heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.chatsRefreshMs = deps.chatsRefreshMs ?? DEFAULT_CHATS_REFRESH_MS;
  }

  get connectionCount(): number {
    return this.subs.size;
  }

  /** 面板内部消费者（智能体）：不占 SSE 连接，但会让轮询跑起来。 */
  registerConsumer(input: EventConsumer): () => void {
    if (!this.deps.enabled) {
      this.log('[events] consumer ignored (stream disabled)');
      return () => {};
    }
    const entry: ConsumerEntry = { ...input, chats: [...input.chats], id: this.nextId++ };
    this.consumers.set(entry.id, entry);
    this.ensureTimers();
    this.log(`[events] consumer id=${entry.id} instance=${entry.instanceId} chats=${entry.chats.join('|') || '*'}`);
    return () => {
      this.consumers.delete(entry.id);
      if (this.subs.size === 0 && this.consumers.size === 0) this.stopTimers();
    };
  }

  async handle(req: FastifyRequest, reply: FastifyReply): Promise<void> {
    const origin = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
    if (!this.originAllowed(origin)) {
      reply.code(403).send({ error: 'Origin not allowed' });
      return;
    }
    const auth = Array.isArray(req.headers.authorization) ? req.headers.authorization[0] : req.headers.authorization;
    if (!bearerOk(auth, this.deps.token)) {
      reply.header('WWW-Authenticate', 'Bearer');
      reply.code(401).send({ error: 'Unauthorized' });
      return;
    }

    const query = (req.query ?? {}) as Record<string, unknown>;
    const instanceId = String(query.instance_id ?? '').trim();
    const chats = parseList(query.chat);
    if (!instanceId) {
      reply.code(400).send({ error: 'instance_id is required' });
      return;
    }
    if (chats.length === 0) {
      reply.code(400).send({ error: 'chat is required (repeatable); no implicit all-chats stream' });
      return;
    }
    if (this.deps.allowedInstances?.length && !this.deps.allowedInstances.includes(instanceId)) {
      reply.code(403).send({ error: 'instance_forbidden' });
      return;
    }
    const allowedChats = this.deps.allowedChats ?? [];
    if (allowedChats.length) {
      // 白名单非空时 chat=* 会把限制绕过去，直接拒绝
      const denied = chats.filter((c) => c === '*' || !allowedChats.includes(c));
      if (denied.length) {
        reply.code(403).send({ error: 'chat_forbidden', chats: denied });
        return;
      }
    }
    const inst = this.deps.findInstance(instanceId);
    if (!inst) {
      reply.code(404).send({ error: 'instance_not_found' });
      return;
    }
    if (this.subs.size >= this.maxConnections) {
      reply.code(503).send({ error: 'too_many_connections' });
      return;
    }
    const nowMs = this.now();
    while (this.connects.length && nowMs - this.connects[0] > 60_000) this.connects.shift();
    if (this.connects.length >= this.connectsPerMinute) {
      reply.code(429).send({ error: 'too_many_connections' });
      return;
    }
    this.connects.push(nowMs);

    const mentionSelf = String(query.mention ?? '').toLowerCase() === 'self';
    const types = parseList(query.types);
    const typeSet = new Set((types.length ? types : ['text']).map((t) => t.toLowerCase()));
    const lastEventId = Number(req.headers['last-event-id'] ?? NaN);

    reply.hijack();
    const raw = reply.raw as any;
    const res = raw as Sub['res'];
    raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store, max-age=0',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof raw.setTimeout === 'function') raw.setTimeout(0);
    if (typeof raw.socket?.setTimeout === 'function') raw.socket.setTimeout(0);

    const sub: Sub = {
      id: this.nextId++,
      instanceId,
      chats,
      mentionSelf,
      types: typeSet,
      queue: [],
      dropped: 0,
      writing: false,
      lastWriteAt: nowMs,
      closed: false,
      closing: false,
      res,
    };
    this.subs.set(sub.id, sub);
    this.log(`[events] connect id=${sub.id} instance=${instanceId} chats=${chats.join('|')} mention=${mentionSelf}`);

    const cleanup = () => this.closeSub(sub, 'client_closed');
    raw.on?.('close', cleanup);
    raw.on?.('error', cleanup);

    this.enqueue(sub, sseFrame('woc/hello', {
      jsonrpc: '2.0',
      method: 'woc/hello',
      params: {
        version: this.deps.panelVersion ?? 'dev',
        instance_id: instanceId,
        cursor: this.seq,
        last_sync_at: this.lastSyncAt || null,
        passphrase: this.hasPassphrase, // null = 还没同步过，别当成 false
        poll_interval_ms: this.pollMs,
      },
    }));

    if (Number.isFinite(lastEventId)) this.replay(sub, lastEventId);

    this.ensureTimers();
  }

  close(): void {
    this.consumers.clear();
    for (const sub of [...this.subs.values()]) this.closeSub(sub, 'shutdown');
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.pollTimer = null;
    this.heartbeatTimer = null;
  }

  private originAllowed(origin: string | undefined): boolean {
    if (origin === undefined) return true;
    try {
      // 复用 MCP 的同一套判断：只允许白名单里的 host
      const parsed = new URL(origin.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
      return this.deps.allowedHosts.some((h) => {
        const host = parsed.hostname.toLowerCase();
        const rule = h.toLowerCase();
        if (rule.startsWith('*.')) return host.endsWith(rule.slice(1)) || host === rule.slice(2);
        return host === rule;
      });
    } catch {
      return false;
    }
  }

  private replay(sub: Sub, lastEventId: number): void {
    this.pruneRing();
    const oldest = this.ring.length ? this.ring[0].seq : this.seq + 1;
    if (lastEventId >= this.seq) return;
    if (lastEventId + 1 < oldest) {
      this.enqueue(sub, sseFrame('woc/gap', {
        jsonrpc: '2.0',
        method: 'woc/gap',
        params: { from: lastEventId + 1, to: oldest - 1, reason: 'buffer_expired' },
      }));
      return;
    }
    for (const entry of this.ring) {
      if (entry.seq <= lastEventId) continue;
      if (!this.matches(sub, entry)) continue;
      this.enqueue(sub, entry.frame);
    }
  }

  private matches(sub: Sub, entry: { instanceId: string; chats: string[]; mentionSelf: boolean; type: string }): boolean {
    if (entry.instanceId !== sub.instanceId) return false;
    if (!sub.types.has(entry.type)) return false;
    if (sub.mentionSelf && !entry.mentionSelf) return false;
    if (sub.chats.includes('*')) return true;
    return entry.chats.some((c) => sub.chats.includes(c));
  }

  private enqueue(sub: Sub, frame: string): void {
    if (sub.closed) return;
    if (sub.queue.length >= this.queueLimit) {
      sub.queue.shift();
      sub.dropped += 1;
      if (sub.dropped === 1) {
        sub.queue.push(sseFrame('woc/gap', {
          jsonrpc: '2.0',
          method: 'woc/gap',
          params: { from: null, to: null, reason: 'client_too_slow' },
        }));
      } else {
        this.closeSub(sub, 'client_too_slow');
        return;
      }
    }
    sub.queue.push(frame);
    this.pump(sub);
  }

  private pump(sub: Sub): void {
    if (sub.closed || sub.writing) return;
    while (sub.queue.length) {
      const frame = sub.queue.shift() as string;
      sub.lastWriteAt = this.now();
      let ok = true;
      try {
        ok = sub.res.write(frame);
      } catch {
        this.closeSub(sub, 'write_error');
        return;
      }
      if (!ok) {
        sub.writing = true;
        sub.res.once('drain', () => {
          sub.writing = false;
          this.pump(sub);
        });
        return;
      }
    }
    if (sub.closing) this.closeSub(sub, 'too_many_failures');
  }

  private closeSub(sub: Sub, reason: string): void {
    if (sub.closed) return;
    sub.closed = true;
    this.subs.delete(sub.id);
    try {
      sub.res.end?.();
    } catch {
      /* 已断开 */
    }
    this.log(`[events] close id=${sub.id} instance=${sub.instanceId} reason=${reason} dropped=${sub.dropped}`);
    if (this.subs.size === 0) this.stopTimers();
  }

  private ensureTimers(): void {
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => void this.pollOnce(), this.pollMs);
      this.pollTimer.unref?.();
    }
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => this.heartbeat(), this.heartbeatMs);
      this.heartbeatTimer.unref?.();
    }
  }

  private stopTimers(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.pollTimer = null;
    this.heartbeatTimer = null;
    // 缓冲不随最后一个订阅者清空：只有一个客户端时，断线重连正是最需要补发的场景。
    // 它仍受 ringSize / ringTtl 约束，下次连接或轮询时会被裁剪。
    this.cursors.clear();
    this.failures.clear();
    this.log('[events] idle (no subscribers)');
  }

  private heartbeat(): void {
    const nowMs = this.now();
    for (const sub of [...this.subs.values()]) {
      if (nowMs - sub.lastWriteAt > 30_000 && !sub.writing) {
        this.closeSub(sub, 'idle_timeout');
        continue;
      }
      try {
        sub.res.write(': ping\n\n');
        sub.lastWriteAt = nowMs;
      } catch {
        this.closeSub(sub, 'write_error');
      }
    }
  }

  private async pollOnce(): Promise<void> {
    if (this.polling || (this.subs.size === 0 && this.consumers.size === 0)) return;
    this.polling = true;
    try {
      const byInstance = new Map<string, { subs: Sub[]; consumers: ConsumerEntry[] }>();
      for (const sub of this.subs.values()) {
        const entry = byInstance.get(sub.instanceId) ?? { subs: [], consumers: [] };
        entry.subs.push(sub);
        byInstance.set(sub.instanceId, entry);
      }
      for (const consumer of this.consumers.values()) {
        const entry = byInstance.get(consumer.instanceId) ?? { subs: [], consumers: [] };
        entry.consumers.push(consumer);
        byInstance.set(consumer.instanceId, entry);
      }
      for (const [instanceId, entry] of byInstance) {
        await this.pollInstance(instanceId, entry.subs, entry.consumers);
      }
    } finally {
      this.polling = false;
    }
  }

  private async pollInstance(instanceId: string, subs: Sub[], consumers: ConsumerEntry[]): Promise<void> {
    const inst = this.deps.findInstance(instanceId);
    if (!inst) {
      this.fail(instanceId, subs, consumers, 'instance_stopped', '实例不存在或已删除');
      return;
    }

    if (subs.some((s) => s.chats.includes('*'))) {
      if (!this.deps.listChats) {
        this.fail(instanceId, subs, consumers, 'chat_required', '该版本不支持 chat=*，请显式指定会话');
        return;
      }
      const cached = this.allChats.has(instanceId);
      const stale = this.now() - (this.allChatsAt.get(instanceId) ?? 0) >= this.chatsRefreshMs;
      if (!cached || stale) {
        try {
          this.allChats.set(instanceId, await this.deps.listChats(inst));
          this.allChatsAt.set(instanceId, this.now());
        } catch (e: any) {
          if (!cached) {
            this.fail(instanceId, subs, consumers, 'sync_failed', String(e?.message || e));
            return;
          }
          // 刷新失败沿用旧名单，下一轮再试
          this.log(`[events] refresh chats failed instance=${instanceId}: ${e?.message || e}`);
        }
      }
    }

    const wanted = new Set<string>();
    for (const sub of subs) {
      for (const chat of sub.chats) {
        if (chat === '*') for (const c of this.allChats.get(instanceId) ?? []) wanted.add(c);
        else wanted.add(chat);
      }
    }
    for (const consumer of consumers) {
      for (const chat of consumer.chats) wanted.add(chat);
    }
    const chats = [...wanted].map((chat) => ({
      chat,
      since: this.cursors.get(`${instanceId}\0${chat}`) ?? -1,
    }));
    if (chats.length === 0) return;

    let res: WatchResult;
    try {
      res = await this.deps.fetchMessages(inst, chats);
    } catch (e: any) {
      this.fail(instanceId, subs, consumers, 'sync_failed', String(e?.message || e));
      return;
    }
    if (!res.ok) {
      this.fail(instanceId, subs, consumers, res.error || 'sync_failed', res.message || '');
      return;
    }

    this.failures.set(instanceId, 0);
    this.lastSyncAt = this.now();
    this.hasPassphrase = res.passphrase !== false;

    for (const [chat, meta] of Object.entries(res.chats ?? {})) {
      if (typeof meta?.next_cursor === 'number') this.cursors.set(`${instanceId}\0${chat}`, meta.next_cursor);
    }

    for (const msg of res.messages ?? []) {
      this.seq += 1;
      // 图片/视频消息带 media 元信息（来自实例侧 peek）；文件在盘上时补签 media_id
      let mediaField: Record<string, unknown> | undefined;
      if (msg.media) {
        mediaField = { ...msg.media };
        const signed = msg.media.exists
          ? signMediaId(this.deps.token, {
              chat: msg.chat,
              local_id: msg.local_id,
              file_md5: msg.media.file_md5,
              kind: msg.media.kind,
              create_time: msg.media.create_time,
            })
          : null;
        if (signed) mediaField.media_id = signed;
      }
      const params = {
        instance_id: instanceId,
        chat: msg.chat,
        chat_name: msg.chat_name,
        local_id: msg.local_id,
        ts: msg.ts,
        sender: msg.sender,
        sender_name: msg.sender_name,
        type: msg.type,
        preview: msg.preview,
        mention_self: msg.mention_self,
        is_self: msg.is_self,
        ...(mediaField ? { media: mediaField } : {}),
      };
      const frame = sseFrame('woc/message', { jsonrpc: '2.0', method: 'woc/message', params }, this.seq);
      const entry: RingEntry = {
        seq: this.seq,
        instanceId,
        chats: [msg.chat],
        mentionSelf: msg.mention_self,
        type: msg.type,
        at: this.now(),
        frame,
      };
      this.ring.push(entry);
      for (const sub of subs) if (this.matches(sub, entry)) this.enqueue(sub, frame);
    }

    if (consumers.length && res.messages?.length) {
      for (const consumer of consumers) {
        const wantedChats = new Set(consumer.chats);
        const batch = res.messages.filter((m) => wantedChats.has(m.chat));
        if (!batch.length) continue;
        try {
          consumer.onMessages(batch);
        } catch (e: any) {
          this.log(`[events] consumer ${consumer.id} error: ${e?.message || e}`);
        }
      }
    }
    this.pruneRing();
  }

  private fail(instanceId: string, subs: Sub[], consumers: ConsumerEntry[], code: string, message: string): void {
    const count = (this.failures.get(instanceId) ?? 0) + 1;
    this.failures.set(instanceId, count);
    this.log(`[events] error instance=${instanceId} code=${code} count=${count}`);
    const frame = sseFrame('woc/error', {
      jsonrpc: '2.0',
      method: 'woc/error',
      params: { code, message: message.slice(0, 200), consecutive: count },
    });
    for (const sub of subs) {
      this.enqueue(sub, frame);
      // 先把第 10 条错误发出去，队列排空后再断开，避免客户端只看到 9 条
      if (count >= FAILURE_LIMIT) sub.closing = true;
    }
    for (const consumer of consumers) {
      try { consumer.onError?.(code, message); } catch { /* 消费者自己处理 */ }
    }
  }

  private pruneRing(): void {
    const cutoff = this.now() - this.ringTtl;
    while (this.ring.length && (this.ring.length > this.ringSize || this.ring[0].at < cutoff)) {
      this.ring.shift();
    }
  }
}

export function registerEventStream(app: FastifyInstance, deps: EventStreamDeps): EventHub {
  const hub = new EventHub(deps);
  app.all('/api/events', async (req: FastifyRequest, reply: FastifyReply) => {
    if (!deps.enabled) return reply.code(404).send({ error: 'not found' });
    if (req.method !== 'GET') {
      reply.header('Allow', 'GET');
      return reply.code(405).send({ error: 'Method Not Allowed' });
    }
    return hub.handle(req, reply);
  });
  return hub;
}
