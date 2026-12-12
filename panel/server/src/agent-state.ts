/**
 * 智能体的运行状态落盘：每个会话的游标和建议回复。
 * 容器和 ACP 会话不持久化（重启就重建），这里只存“读到哪了”和“上次建议”。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface AgentSuggestion {
  text: string;
  at: number;
}

interface ChatState {
  cursor?: number;
  suggestion?: AgentSuggestion | null;
}

interface StateFile {
  version: 1;
  instances: Record<string, { chats: Record<string, ChatState> }>;
}

function statePath(): string {
  if (process.env.WOC_AGENT_STATE) return process.env.WOC_AGENT_STATE;
  const data = process.env.PANEL_DATA || '/data/panel/accounts.json';
  return join(dirname(data), 'agent-state.json');
}

export class AgentStateStore {
  private readonly file: string;
  private state: StateFile;
  private timer?: NodeJS.Timeout;

  constructor(file = statePath()) {
    this.file = file;
    this.state = this.load();
  }

  private load(): StateFile {
    try {
      if (!existsSync(this.file)) return { version: 1, instances: {} };
      const raw = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!raw || raw.version !== 1 || typeof raw.instances !== 'object') return { version: 1, instances: {} };
      return { version: 1, instances: raw.instances };
    } catch {
      return { version: 1, instances: {} };
    }
  }

  private chat(instanceId: string, chat: string): ChatState {
    const inst = (this.state.instances[instanceId] ??= { chats: {} });
    return (inst.chats[chat] ??= {});
  }

  cursor(instanceId: string, chat: string): number | null {
    const v = this.state.instances[instanceId]?.chats?.[chat]?.cursor;
    return typeof v === 'number' ? v : null;
  }

  setCursor(instanceId: string, chat: string, cursor: number): void {
    if (cursor < 0) return;
    const entry = this.chat(instanceId, chat);
    if (entry.cursor === cursor) return;
    entry.cursor = cursor;
    this.schedule();
  }

  suggestion(instanceId: string, chat: string): AgentSuggestion | null {
    return this.state.instances[instanceId]?.chats?.[chat]?.suggestion ?? null;
  }

  setSuggestion(instanceId: string, chat: string, suggestion: AgentSuggestion | null): void {
    const entry = this.chat(instanceId, chat);
    entry.suggestion = suggestion;
    this.schedule();
  }

  /** 实例被删除时清掉它的状态。 */
  forget(instanceId: string): void {
    if (!this.state.instances[instanceId]) return;
    delete this.state.instances[instanceId];
    this.schedule();
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const dir = dirname(this.file);
    try {
      mkdirSync(dir, { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.file);
    } catch {
      /* 状态写不进去不影响主流程；下一轮再试 */
    }
  }

  private schedule(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.flush();
    }, 300);
    this.timer.unref?.();
  }
}
