/**
 * 极薄的 ACP v1 客户端（ndjson JSON-RPC over stdio）。
 *
 * 只实现会话管理需要的几件事：initialize / session/new / session/prompt / cancel，
 * 以及服务端发来的 session/request_permission。不依赖 ACP SDK，便于同时兼容
 * CodeBuddy 和 OpenCode（两者都实现 ACP v1）。
 */

export type AcpMcpServer =
  | { type: 'http'; name: string; url: string; headers?: Array<{ name: string; value: string }> }
  | { type: 'stdio'; name: string; command: string; args?: string[]; env?: Array<{ name: string; value: string }> };

export interface AcpContentBlock {
  type: 'text';
  text: string;
}

export interface AcpPermissionOption {
  optionId: string;
  name?: string;
  kind?: string;
}

export interface AcpPermissionRequest {
  sessionId?: string;
  toolCall?: unknown;
  options?: AcpPermissionOption[];
}

export interface AcpClientOptions {
  /** 处理 session/request_permission；返回 optionId 表示允许，返回 null 表示拒绝。 */
  requestPermission?: (req: AcpPermissionRequest) => Promise<string | null> | string | null;
  onNotification?: (method: string, params: unknown) => void;
  /** 单次请求超时，默认 120 秒 */
  timeoutMs?: number;
  log?: (line: string) => void;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_TIMEOUT_MS = 120_000;

export class AcpClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer = '';
  private closed = false;
  private readonly timeoutMs: number;

  constructor(
    private readonly input: NodeJS.ReadableStream,
    private readonly output: NodeJS.WritableStream,
    private readonly opts: AcpClientOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    (input as any).setEncoding?.('utf8');
    input.on('data', (chunk: string | Buffer) => this.onData(String(chunk)));
    input.on('error', (err: Error) => this.failAll(err));
    input.on('close', () => this.failAll(new Error('acp_closed')));
  }

  async initialize(): Promise<unknown> {
    return this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
    });
  }

  async newSession(cwd: string, mcpServers: AcpMcpServer[] = []): Promise<unknown> {
    return this.request('session/new', { cwd, mcpServers });
  }

  async prompt(sessionId: string, prompt: AcpContentBlock[]): Promise<unknown> {
    return this.request('session/prompt', { sessionId, prompt });
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<unknown> {
    return this.request('session/set_config_option', { sessionId, configId, value });
  }

  initialized(): void {
    this.notify('notifications/initialized', {});
  }

  cancel(sessionId: string): void {
    this.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
  }

  close(): void {
    this.closed = true;
    this.failAll(new Error('acp_closed'));
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error('acp_closed'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`acp_timeout: ${method}`));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  private send(message: unknown): void {
    if (this.closed) return;
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.onLine(line);
      index = this.buffer.indexOf('\n');
    }
    // stdout 只有 ACP 帧；万一混进日志，避免无换行内容把 buffer 撑爆
    if (this.buffer.length > 4 * 1024 * 1024) {
      this.opts.log?.('[acp] dropping oversized stdout line');
      this.buffer = '';
    }
  }

  private onLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      this.opts.log?.(`[acp] non-json stdout: ${line.slice(0, 200)}`);
      return;
    }
    if (msg && typeof msg === 'object' && msg.id !== undefined && typeof msg.method === 'string') {
      void this.onServerRequest(msg);
      return;
    }
    if (msg && typeof msg === 'object' && msg.id !== undefined) {
      const pending = this.pending.get(Number(msg.id));
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(Number(msg.id));
      if (msg.error) pending.reject(new Error(String(msg.error?.message ?? msg.error?.code ?? 'acp_error')));
      else pending.resolve(msg.result);
      return;
    }
    if (msg && typeof msg.method === 'string') {
      this.opts.onNotification?.(msg.method, msg.params);
    }
  }

  private async onServerRequest(msg: any): Promise<void> {
    if (msg.method !== 'session/request_permission') {
      this.send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      });
      return;
    }
    let optionId: string | null = null;
    try {
      optionId = (await this.opts.requestPermission?.(msg.params ?? {})) ?? null;
    } catch {
      optionId = null;
    }
    if (optionId) {
      this.send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { outcome: { outcome: 'selected', optionId } },
      });
    } else {
      this.send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { outcome: { outcome: 'cancelled' } },
      });
    }
  }

  private failAll(error: Error): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }
}

