/**
 * 智能体会话管理（MVP）：按实例轮询、按会话起容器、observe/auto 各一张房卡。
 *
 * 当前范围：
 * - 独立游标只在内存；面板重启后重新对齐，不补历史。
 * - 每个会话一个容器、一个 ACP 会话；空闲 30 分钟或 40 轮回收。
 * - 只处理文字/图片消息；触发规则见 agent-trigger.ts。
 * - observe 的建议回复存在内存里，供面板展示；auto 由 agent 自己调用 woc_queue_send。
 */

import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { getAgentProfile, type AgentChatConfig, type Instance } from './store.js';
import { dockerClient, ensureAgentNetwork } from './docker.js';
import { msgdbQuery, msgdbWatch } from './msgdb.js';
import { AcpClient, type AcpMcpServer } from './agent-acp.js';
import type { AgentSessions } from './agent-token.js';
import type { WatchMessage } from './events.js';
import { buildColdStart, buildTurnPrompt, type PromptMessage } from './agent-prompt.js';
import { pickTrigger, type TriggerMessage } from './agent-trigger.js';
import { AgentStateStore } from './agent-state.js';

const IDLE_MS = 30 * 60_000;
const MAX_AGE_MS = 6 * 60 * 60_000;
const MAX_TURNS = 40;
const PREFIX_VOLUME = (process.env.WOC_AGENT_PREFIX_VOLUME || 'woc-agent-prefix').trim() || 'woc-agent-prefix';
const MAX_PENDING_MESSAGES = 50;

/** 忙的时候把新消息并到待处理批次，只保留最近 50 条。 */
export function mergePendingMessages(
  previous: WatchMessage[] | undefined,
  batch: WatchMessage[],
  limit = MAX_PENDING_MESSAGES,
): WatchMessage[] {
  return [...(previous ?? []), ...batch].slice(-limit);
}

interface PendingTurn {
  messages: WatchMessage[];
  trigger: string;
  chatName: string;
}

interface ChatSession {
  chat: string;
  isGroup: boolean;
  mode: 'observe' | 'auto';
  sid: string;
  client: AcpClient;
  container: any;
  sessionId: string | null;
  defaultModel?: string;
  modelApplied?: string;
  startedAt: number;
  lastUsedAt: number;
  turns: number;
  busy: boolean;
  collect: string[] | null;
  suggestion: { text: string; at: number } | null;
  error: string | null;
  pending?: PendingTurn;
}

interface InstanceState {
  inst: Instance;
  timer?: NodeJS.Timeout;
  cursors: Map<string, number>;
  lastTriggers: Map<string, number>;
  polling: boolean;
  unsubscribe?: () => void;
  lastError: string | null;
  lastPollAt: number | null;
}

export interface AgentSessionView {
  chat: string;
  mode: 'observe' | 'auto';
  session_id: string | null;
  turns: number;
  started_at: number;
  last_used_at: number;
  suggestion: { text: string; at: number } | null;
  error: string | null;
  pending?: PendingTurn;
}

export class AgentManager {
  private readonly instances = new Map<string, InstanceState>();
  private readonly sessions = new Map<string, ChatSession>();
  private readonly prewarmPromises = new Map<string, Promise<void>>();
  private prewarmLock: Promise<unknown> = Promise.resolve();
  private prefixReady: Promise<void> | null = null;
  private readonly log: (line: string) => void;

  constructor(
    private readonly agentSessions: AgentSessions,
    private readonly now: () => number = () => Date.now(),
    log?: (line: string) => void,
    private readonly state = new AgentStateStore(),
    private readonly consume?: (
      instanceId: string,
      chats: string[],
      onMessages: (messages: WatchMessage[]) => void,
      onError: (code: string, message: string) => void,
    ) => () => void,
  ) {
    this.log = log ?? ((line) => console.log(line));
  }

  private key(instanceId: string, chat: string): string {
    return `${instanceId}\u0000${chat}`;
  }

  private configured(inst: Instance): Array<[string, AgentChatConfig & { mode: 'observe' | 'auto' }]> {
    return Object.entries(inst.agentChats ?? {}).filter(([, cfg]) => cfg.mode !== 'off') as
      Array<[string, AgentChatConfig & { mode: 'observe' | 'auto' }]>;
  }

  async start(inst: Instance): Promise<void> {
    if (this.instances.has(inst.id)) return;
    const chats = this.configured(inst).map(([chat]) => chat);
    const state: InstanceState = {
      inst,
      cursors: new Map(),
      lastTriggers: new Map(),
      polling: false,
      lastError: null,
      lastPollAt: null,
    };
    this.instances.set(inst.id, state);
    if (!chats.length) return;
    // 一次性地从落盘游标（没有就对齐到最新）补齐，再交给事件流持续推送
    try {
      const startChats = chats.map((chat) => ({
        chat,
        since: this.state.cursor(inst.id, chat) ?? -1,
      }));
      const first = await msgdbWatch(inst, startChats);
      if (!first.ok || !first.chats) {
        state.lastError = first.error || 'watch_failed';
        this.log(`[agent] ${inst.id} start aborted: ${state.lastError}`);
        return;
      }
      for (const chat of chats) {
        const cursor = first.chats[chat]?.next_cursor ?? 0;
        state.cursors.set(chat, cursor);
        this.state.setCursor(inst.id, chat, cursor);
      }
      if (first.messages?.length) {
        await this.handleBatch(inst, first.messages, first.chats);
      }
    } catch (e: any) {
      state.lastError = String(e?.message || e);
      this.log(`[agent] ${inst.id} start aborted: ${state.lastError}`);
      return;
    }
    if (this.consume) {
      state.unsubscribe = this.consume(
        inst.id,
        chats,
        (messages) => { void this.onMessages(inst.id, messages); },
        (code, message) => {
          const current = this.instances.get(inst.id);
          if (current) current.lastError = `${code}: ${message}`;
        },
      );
    } else {
      const ms = Math.max(2000, Number(process.env.WOC_AGENT_POLL_MS || 5000));
      state.timer = setInterval(() => { void this.poll(inst.id); }, ms);
      state.timer.unref();
    }
  }

  async stop(instanceId: string): Promise<void> {
    const state = this.instances.get(instanceId);
    if (state?.timer) clearInterval(state.timer);
    state?.unsubscribe?.();
    this.instances.delete(instanceId);
    for (const [key, session] of this.sessions) {
      if (key.startsWith(`${instanceId}\u0000`)) await this.closeSession(key, session);
    }
  }

  async update(inst: Instance): Promise<void> {
    await this.stop(inst.id);
    await this.start(inst);
  }

  status(instanceId: string): {
    running: boolean;
    last_poll_at: number | null;
    last_error: string | null;
    sessions: AgentSessionView[];
  } {
    const state = this.instances.get(instanceId);
    const sessions: AgentSessionView[] = [];
    for (const [key, s] of this.sessions) {
      if (!key.startsWith(`${instanceId}\u0000`)) continue;
      sessions.push({
        chat: s.chat,
        mode: s.mode,
        session_id: s.sessionId,
        turns: s.turns,
        started_at: s.startedAt,
        last_used_at: s.lastUsedAt,
        suggestion: s.suggestion,
        error: s.error,
      });
    }
    const inst = state?.inst;
    if (inst) {
      for (const [chat, cfg] of this.configured(inst)) {
        if (sessions.some((s) => s.chat === chat)) continue;
        const suggestion = this.state.suggestion(instanceId, chat);
        if (!suggestion) continue;
        sessions.push({
          chat,
          mode: cfg.mode,
          session_id: null,
          turns: 0,
          started_at: 0,
          last_used_at: suggestion.at,
          suggestion,
          error: null,
        });
      }
    }
    return {
      running: !!state,
      last_poll_at: state?.lastPollAt ?? null,
      last_error: state?.lastError ?? null,
      sessions,
    };
  }

  /** 面板启动时清掉上次残留的 agent 容器（容器不跨重启保留）。 */
  async cleanupOrphans(): Promise<void> {
    try {
      const list = await dockerClient.listContainers({ all: true, filters: { label: ['woc.agent=1'] } });
      for (const item of list) {
        await dockerClient.getContainer(item.Id).remove({ force: true }).catch(() => {});
      }
      if (list.length) this.log(`[agent] removed ${list.length} orphan container(s)`);
    } catch {
      /* docker 不可用时跳过 */
    }
  }

  async restartSession(instanceId: string, chat: string): Promise<void> {
    const key = this.key(instanceId, chat);
    const session = this.sessions.get(key);
    if (session) await this.closeSession(key, session);
  }

  clearSuggestion(instanceId: string, chat: string): void {
    const session = this.sessions.get(this.key(instanceId, chat));
    if (session) session.suggestion = null;
    this.state.setSuggestion(instanceId, chat, null);
  }

  async forget(instanceId: string): Promise<void> {
    await this.stop(instanceId);
    this.state.forget(instanceId);
  }

  private async onMessages(instanceId: string, messages: WatchMessage[]): Promise<void> {
    const state = this.instances.get(instanceId);
    if (!state || !messages.length) return;
    state.lastPollAt = this.now();
    await this.handleBatch(state.inst, messages);
  }

  private async poll(instanceId: string): Promise<void> {
    const state = this.instances.get(instanceId);
    if (!state || state.polling) return;
    state.polling = true;
    const inst = state.inst;
    try {
      const entries = this.configured(inst);
      if (!entries.length) return;
      const chats = entries.map(([chat]) => ({ chat, since: state.cursors.get(chat) ?? 0 }));
      const res = await msgdbWatch(inst, chats);
      if (!this.instances.has(instanceId)) return;
      state.lastPollAt = this.now();
      if (!res.ok) {
        state.lastError = res.error || 'watch_failed';
        return;
      }
      state.lastError = null;
      if (res.messages?.length) await this.handleBatch(inst, res.messages, res.chats);
    } catch (e: any) {
      state.lastError = String(e?.message || e);
    } finally {
      state.polling = false;
      await this.reapIdle();
    }
  }

  private async handleBatch(
    inst: Instance,
    messages: WatchMessage[],
    nextCursors?: Record<string, { next_cursor: number }>,
  ): Promise<void> {
    const state = this.instances.get(inst.id);
    if (!state) return;
    for (const [chat, cfg] of this.configured(inst)) {
      const meta = nextCursors?.[chat];
      if (meta) {
        state.cursors.set(chat, meta.next_cursor);
        this.state.setCursor(inst.id, chat, meta.next_cursor);
      }
      const batch = messages.filter((m) => m.chat === chat);
      if (!batch.length) continue;
      const last = batch.reduce((max, m) => Math.max(max, m.local_id), state.cursors.get(chat) ?? 0);
      state.cursors.set(chat, last);
      this.state.setCursor(inst.id, chat, last);
      const isGroup = chat.includes('@chatroom');
      const nowSec = Math.floor(this.now() / 1000);
      const picked = pickTrigger(cfg, isGroup, batch as TriggerMessage[], {
        nowSec,
        cooldownSec: cfg.cooldownSec,
        lastTriggerAt: state.lastTriggers.get(chat),
      });
      if (!picked) continue;
      const key = this.key(inst.id, chat);
      const existing = this.sessions.get(key);
      const chatName = batch[0]?.chat_name || chat;
      if (existing?.busy) {
        // 当前轮还没结束：把触发消息合并到下一轮，不打断、不丢弃
        const merged = mergePendingMessages(existing.pending?.messages, batch);
        existing.pending = { messages: merged, trigger: picked.decision.reason, chatName };
        this.log(`[agent] ${inst.id}/${chat} busy; queued ${batch.length} message(s) for the next turn`);
        continue;
      }
      state.lastTriggers.set(chat, nowSec);
      await this.turn(inst, key, chat, chatName, isGroup, cfg, batch, picked.decision.reason);
    }
    await this.reapIdle();
  }

  private async turn(
    inst: Instance,
    key: string,
    chat: string,
    chatName: string,
    isGroup: boolean,
    cfg: AgentChatConfig & { mode: 'observe' | 'auto' },
    batch: Array<{ local_id: number; ts: number; type: string; preview: string; is_self: boolean | null; mention_self: boolean; sender: string; sender_name: string }>,
    trigger: string,
  ): Promise<void> {
    let session: ChatSession | null | undefined = this.sessions.get(key);
    if (!session || !session.client) session = await this.openSession(inst, chat, isGroup, cfg.mode);
    if (!session) {
      const state = this.instances.get(inst.id);
      if (state) state.lastError = 'agent_start_failed';
      return;
    }
    if (!this.instances.has(inst.id)) {
      await this.closeSession(key, session);
      return;
    }
    let currentBatch = batch;
    let currentTrigger = trigger;
    let currentName = chatName;
    for (;;) {
      if (this.sessions.get(key) !== session) break;
      const nowSec = Math.floor(this.now() / 1000);
      const state = this.instances.get(inst.id);
      state?.lastTriggers.set(chat, nowSec);
      session.busy = true;
      session.collect = [];
      try {
      const prompt = session.sessionId
        ? buildTurnPrompt({
            mode: cfg.mode, isGroup, username: chat, trigger: currentTrigger,
            allowMedia: cfg.allowMedia === true,
            maxSendsPerTurn: cfg.maxSendsPerTurn ?? 1,
            messages: currentBatch.map((m) => this.toPromptMessage(m)),
          })
        : await this.coldStart(inst, chat, currentName, isGroup, cfg.mode, cfg.promptOverride ?? inst.agentPrompt, currentTrigger, currentBatch, cfg);
      if (!session.sessionId) {
        const res = (await session.client.newSession('/home/agent', [this.mcpServer(inst, session, cfg)])) as any;
        session.sessionId = String(res?.sessionId ?? '');
        if (!session.sessionId) throw new Error('acp_session_missing');
        const model = cfg.model || session.defaultModel;
        if (model) {
          const option = (res?.configOptions ?? []).find((o: any) => o?.id === 'model');
          if (!option) throw new Error('model_unsupported');
          const values = (option.options ?? []).map((o: any) => String(o?.value ?? ''));
          if (values.length && !values.includes(model)) throw new Error('model_unavailable');
          await session.client.setConfigOption(session.sessionId, 'model', model);
          session.modelApplied = model;
        }
      }
      if (!this.agentSessions.beginTurn(session.sid, cfg.maxSendsPerTurn ?? 1)) throw new Error('agent_turn_not_started');
      try {
        await session.client.prompt(session.sessionId!, [{ type: 'text', text: prompt }]);
      } finally {
        this.agentSessions.endTurn(session.sid);
      }
      session.turns += 1;
      session.lastUsedAt = this.now();
      if (cfg.mode === 'observe') {
        const text = (session.collect ?? []).join('').trim();
        session.suggestion = text && text !== '<no_reply>' ? { text, at: this.now() } : null;
        this.state.setSuggestion(inst.id, chat, session.suggestion);
      }
      session.error = null;
      } catch (e: any) {
        session.error = String(e?.message || e);
        this.log(`[agent] ${inst.id}/${chat} turn failed: ${session.error}`);
      } finally {
        session.busy = false;
        session.collect = null;
      }
      const pending = session.pending;
      session.pending = undefined;
      if (!pending) break;
      currentBatch = pending.messages;
      currentTrigger = pending.trigger;
      currentName = pending.chatName;
    }
  }

  private toPromptMessage(m: { local_id: number; ts: number; sender: string; sender_name: string; type: string; preview: string; is_self: boolean | null }): PromptMessage {
    return {
      local_id: m.local_id,
      ts: m.ts,
      sender: m.sender,
      sender_name: m.sender_name || m.sender,
      type: m.type,
      preview: m.preview,
      is_self: m.is_self,
    };
  }

  private async coldStart(
    inst: Instance,
    chat: string,
    chatName: string,
    isGroup: boolean,
    mode: 'observe' | 'auto',
    promptOverride: string | undefined,
    trigger: string,
    batch: Array<{ local_id: number; ts: number; sender: string; sender_name: string; type: string; preview: string; is_self: boolean | null }>,
    cfg?: AgentChatConfig,
  ): Promise<string> {
    let history: PromptMessage[] = [];
    try {
      const args = [chat, '--limit', '20'];
      if (inst.wxid) args.push('--account', inst.wxid);
      const res = await msgdbQuery(inst, 'messages', args);
      if (res.ok && Array.isArray((res as any).messages)) {
        history = ((res as any).messages as any[]).slice().reverse().map((m) => ({
          local_id: Number(m.local_id),
          ts: Number(m.create_time ?? m.ts ?? 0),
          sender: String(m.sender ?? ''),
          sender_name: String(m.sender_name ?? m.sender ?? ''),
          type: String(m.type ?? 'text'),
          preview: String(m.preview ?? m.text ?? ''),
          is_self: inst.wxid ? String(m.sender ?? '') === inst.wxid : null,
        }));
      }
    } catch {
      /* 没有历史也能继续 */
    }
    if (!history.length) history = batch.map((m) => this.toPromptMessage(m));
    return buildColdStart({
      mode,
      instanceName: inst.name,
      chat,
      chatName,
      isGroup,
      username: chat,
      now: new Date(this.now()),
      messages: history,
      promptOverride,
      trigger,
      allowMedia: cfg?.allowMedia === true,
      maxSendsPerTurn: cfg?.maxSendsPerTurn ?? 1,
    });
  }

  private mcpServer(inst: Instance, session: ChatSession, cfg?: AgentChatConfig): AcpMcpServer {
    const created = this.agentSessions.create({
      instance: inst.id,
      wxid: inst.wxid ?? '',
      chat: session.chat,
      mode: session.mode,
      allowMedia: cfg?.allowMedia === true,
    });
    session.sid = created.scope.sid;
    const token = created.token;
    const url = (process.env.WOC_AGENT_MCP_URL || 'http://woc-panel:8080/mcp').trim();
    return {
      type: 'http',
      name: 'woc',
      url,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
    };
  }

  private async openSession(
    inst: Instance,
    chat: string,
    isGroup: boolean,
    mode: 'observe' | 'auto',
  ): Promise<ChatSession | null> {
    const key = this.key(inst.id, chat);
    let container: any = null;
    try {
      const network = await ensureAgentNetwork();
      const profile = getAgentProfile(inst.defaultProfileId);
      const image = (profile.image || process.env.WOC_AGENT_IMAGE || 'woc-agent-opencode:dev').trim();
      const command = (profile.acpCommand || process.env.WOC_AGENT_ACP_CMD || 'opencode acp').trim();
      if (profile.preinstall.length) {
        await this.ensurePrefix(image);
        await this.prewarm(profile, image, network);
      }
      container = await dockerClient.createContainer({
        Image: image,
        Cmd: ['sh', '-lc', `export PATH=/opt/agents/bin:/opt/agents/node_modules/.bin:$PATH; ${command}`],
        User: '10001:10001',
        WorkingDir: '/home/agent',
        Env: [
          'HOME=/home/agent',
          'NPM_CONFIG_CACHE=/tmp/npm-cache',
          'OPENCODE_DISABLE_AUTOUPDATE=1',
        ],
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        OpenStdin: true,
        StdinOnce: false,
        Tty: false,
        Labels: {
          'woc.agent': '1',
          'woc.agent.instance': inst.id,
          'woc.agent.chat': createHash('sha256').update(chat).digest('hex').slice(0, 16),
        },
        HostConfig: {
          AutoRemove: false,
          ReadonlyRootfs: true,
          Tmpfs: {
            '/tmp': 'rw,size=512m,uid=10001,gid=10001,mode=1777',
            '/home/agent': 'rw,size=256m,uid=10001,gid=10001,mode=0700',
          },
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'],
          NetworkMode: network,
          Binds: [
            ...(profile.preinstall.length ? [`${PREFIX_VOLUME}:/opt/agents:ro`] : []),
            ...profile.mounts.map((m) => `${m.hostPath}:${m.containerPath}:${m.readOnly ? 'ro' : 'rw'}`),
          ],
          Memory: 1024 * 1024 * 1024,
          PidsLimit: 256,
        },
      });
      await container.start();
      const stream: any = await container.attach({ stream: true, stdin: true, stdout: true, stderr: true, hijack: true });
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      dockerClient.modem.demuxStream(stream, stdout, stderr);
      stderr.on('data', (d: Buffer) => {
        const line = d.toString('utf8').trim();
        if (line) this.log(`[agent:${inst.id}/${chat}] ${line.slice(0, 300)}`);
      });
      const session: ChatSession = {
        chat, isGroup, mode,
        sid: '', client: null as any, container,
        sessionId: null,
        defaultModel: profile.model || undefined,
        startedAt: this.now(),
        lastUsedAt: this.now(),
        turns: 0,
        busy: false,
        collect: null,
        suggestion: this.state.suggestion(inst.id, chat),
        error: null,
      };
      const client = new AcpClient(stdout, stream, {
        requestPermission: (req) => {
          const text = JSON.stringify(req.toolCall ?? {});
          if (!/woc_|tools\.woc/.test(text)) return null;
          return req.options?.[0]?.optionId ?? null;
        },
        onNotification: (method, params) => {
          if (method !== 'session/update') return;
          const update = (params as any)?.update;
          if (update?.sessionUpdate === 'agent_message_chunk' && update?.content?.type === 'text' && session.collect) {
            session.collect.push(String(update.content.text ?? ''));
          }
        },
        timeoutMs: 120_000,
        log: (line) => this.log(`[agent:${inst.id}/${chat}] ${line}`),
      });
      session.client = client;
      await client.initialize();
      this.sessions.set(key, session);
      this.log(`[agent] started ${inst.id}/${chat} (${mode})`);
      return session;
    } catch (e: any) {
      if (container) await container.remove({ force: true }).catch(() => {});
      this.log(`[agent] ${inst.id}/${chat} start failed: ${String(e?.message || e)}`);
      return null;
    }
  }

  /** /opt/agents 共享卷：首次创建后把属主改为 10001，再交给非 root 的预装容器。 */
  private async ensurePrefix(image: string): Promise<void> {
    if (!this.prefixReady) {
      this.prefixReady = (async () => {
        try {
          await dockerClient.getVolume(PREFIX_VOLUME).inspect();
        } catch {
          await dockerClient.createVolume({ Name: PREFIX_VOLUME, Labels: { 'woc.agent.prefix': '1' } });
        }
        const init = await dockerClient.createContainer({
          Image: image,
          User: '0',
          Cmd: ['sh', '-c', 'chown -R 10001:10001 /opt/agents'],
          HostConfig: { AutoRemove: true, Binds: [`${PREFIX_VOLUME}:/opt/agents:rw`], NetworkMode: 'none' },
          Labels: { 'woc.agent': '1', 'woc.agent.prefix': 'init' },
        });
        try {
          await init.start();
          const result = await init.wait();
          if (result?.StatusCode !== 0) throw new Error('prefix_volume_chown_failed');
        } finally {
          await init.remove({ force: true }).catch(() => {});
        }
      })().catch((e) => {
        this.prefixReady = null;
        throw e;
      });
    }
    await this.prefixReady;
  }

  /** 预装：同一份命令只跑一次；标记文件放在共享卷里，跨面板重启也有效。 */
  private async prewarm(profile: ReturnType<typeof getAgentProfile>, image: string, network: string): Promise<void> {
    if (!profile.preinstall.length) return;
    const hash = createHash('sha256')
      .update(JSON.stringify([image, profile.preinstall]))
      .digest('hex')
      .slice(0, 16);
    const existing = this.prewarmPromises.get(hash);
    if (existing) return existing;

    const run = async () => {
      const marker = `/opt/agents/.woc-prewarm/${hash}.done`;
      const script = [
        'set -e',
        'export PATH=/opt/agents/bin:/opt/agents/node_modules/.bin:$PATH',
        `if [ -f "${marker}" ]; then exit 0; fi`,
        ...profile.preinstall,
        'mkdir -p /opt/agents/.woc-prewarm',
        `touch "${marker}"`,
      ].join('\n');
      const container = await dockerClient.createContainer({
        Image: image,
        User: '10001:10001',
        Cmd: ['sh', '-lc', script],
        Env: ['HOME=/home/agent', 'NPM_CONFIG_PREFIX=/opt/agents', 'NPM_CONFIG_CACHE=/tmp/npm-cache'],
        HostConfig: {
          AutoRemove: false,
          ReadonlyRootfs: true,
          Tmpfs: {
            '/tmp': 'rw,size=512m,uid=10001,gid=10001,mode=1777',
            '/home/agent': 'rw,size=256m,uid=10001,gid=10001,mode=0700',
          },
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges'],
          NetworkMode: network,
          Binds: [`${PREFIX_VOLUME}:/opt/agents:rw`],
          Memory: 1024 * 1024 * 1024,
          PidsLimit: 256,
        },
        Labels: { 'woc.agent': '1', 'woc.agent.prewarm': hash },
      });
      try {
        await container.start();
        const result = await container.wait();
        if (result?.StatusCode !== 0) {
          const logs = await container.logs({ stdout: true, stderr: true }).catch(() => Buffer.alloc(0));
          const tail = String(logs).slice(-800).replace(/\s+/g, ' ');
          throw new Error(`preinstall_failed(${result?.StatusCode}): ${tail}`);
        }
        this.log(`[agent] preinstall ready ${hash}`);
      } finally {
        await container.remove({ force: true }).catch(() => {});
      }
    };
    const promise = this.prewarmLock.then(run).catch((e) => {
      this.prewarmPromises.delete(hash);
      throw e;
    });
    this.prewarmLock = promise.catch(() => {});
    this.prewarmPromises.set(hash, promise);
    return promise;
  }

  private async closeSession(key: string, session: ChatSession): Promise<void> {
    this.sessions.delete(key);
    if (session.sid) this.agentSessions.revoke(session.sid);
    try { session.client?.close(); } catch { /* ignore */ }
    if (session.container) await session.container.remove({ force: true }).catch(() => {});
  }

  private async reapIdle(): Promise<void> {
    const ts = this.now();
    for (const [key, session] of this.sessions) {
      const idle = ts - session.lastUsedAt > IDLE_MS;
      const old = ts - session.startedAt > MAX_AGE_MS || session.turns >= MAX_TURNS;
      if (idle || old) await this.closeSession(key, session);
    }
  }
}
