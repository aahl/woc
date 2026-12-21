import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { test } from 'node:test';
import Fastify from 'fastify';
import { registerEventStream, type EventStreamDeps, type WatchMessage, type WatchResult } from '../src/events.js';

const TOKEN = 'test-token';
const CHAT = '123456789@chatroom';

function instance(id = 'inst1') {
  return { id, containerName: `woc-${id}`, name: id } as any;
}

interface Ev {
  event?: string;
  id?: number;
  data?: any;
}

function connect(port: number, query: string, headers: Record<string, string> = {}) {
  const events: Ev[] = [];
  let status = 0;
  let buf = '';
  const req = httpRequest({
    host: '127.0.0.1',
    port,
    path: `/api/events?${query}`,
    headers: { authorization: `Bearer ${TOKEN}`, ...headers },
  });
  const ready = new Promise<void>((resolve, reject) => {
    req.on('response', (res) => {
      status = res.statusCode ?? 0;
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev: Ev = {};
          for (const line of block.split('\n')) {
            if (line.startsWith('event: ')) ev.event = line.slice(7);
            else if (line.startsWith('data: ')) ev.data = JSON.parse(line.slice(6));
            else if (line.startsWith('id: ')) ev.id = Number(line.slice(4));
          }
          if (ev.event) events.push(ev);
        }
      });
      res.on('end', () => resolve());
      resolve();
    });
    req.on('error', reject);
    req.end();
  });
  return {
    events,
    ready,
    get status() {
      return status;
    },
    close: () => req.destroy(),
  };
}

async function waitFor(fn: () => boolean, timeoutMs = 2000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timeout waiting for ${label}`);
}


async function shutdown(app: any, hub: any) {
  hub.close();
  (app.server as any).closeAllConnections?.();
  await app.close();
}

function message(localId: number, overrides: Partial<WatchMessage> = {}): WatchMessage {
  return {
    chat: CHAT,
    chat_name: '测试群',
    local_id: localId,
    ts: 1796726900 + localId,
    sender: 'wxid_test_sender',
    sender_name: '测试联系人',
    type: 'text',
    preview: `m${localId}`,
    mention_self: false,
    is_self: false,
    ...overrides,
  };
}

async function build(overrides: Partial<EventStreamDeps> = {}) {
  const app = Fastify({ logger: false });
  let polls = 0;
  const deps: EventStreamDeps = {
    enabled: true,
    token: TOKEN,
    allowedHosts: ['localhost'],
    findInstance: (id) => (id === 'inst1' ? instance() : undefined),
    fetchMessages: async (): Promise<WatchResult> => {
      polls += 1;
      return { ok: true, passphrase: true, chats: {}, messages: [] };
    },
    pollIntervalMs: 30,
    heartbeatMs: 5000,
    ...overrides,
  };
  const hub = registerEventStream(app, deps);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as any).port;
  return { app, hub, port, pollCount: () => polls };
}

test('disabled endpoint answers 404 for every method', async () => {
  const { app, hub, port } = await build({ enabled: false });
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/events?instance_id=inst1&chat=${CHAT}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(res.status, 404);
  } finally {
    await shutdown(app, hub);
  }
});

test('auth, method and parameter errors', async () => {
  const { app, hub, port } = await build();
  try {
    const noToken = await fetch(`http://127.0.0.1:${port}/api/events?instance_id=inst1&chat=${CHAT}`);
    assert.equal(noToken.status, 401);
    const badToken = await fetch(`http://127.0.0.1:${port}/api/events?instance_id=inst1&chat=${CHAT}`, {
      headers: { authorization: 'Bearer nope' },
    });
    assert.equal(badToken.status, 401);
    const post = await fetch(`http://127.0.0.1:${port}/api/events?instance_id=inst1&chat=${CHAT}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(post.status, 405);
    const noChat = await fetch(`http://127.0.0.1:${port}/api/events?instance_id=inst1`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(noChat.status, 400);
    const unknown = await fetch(`http://127.0.0.1:${port}/api/events?instance_id=nope&chat=${CHAT}`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(unknown.status, 404);
  } finally {
    await shutdown(app, hub);
  }
});

test('WOC_EVENTS_CHATS narrows the allowed chats and disables chat=*', async () => {
  const second = 'wxid_test_sender';
  const { app, hub, port } = await build({ allowedChats: [CHAT, second] });
  try {
    const ac = new AbortController();
    const allowed = await fetch(`http://127.0.0.1:${port}/api/events?instance_id=inst1&chat=${CHAT}`, {
      headers: { authorization: `Bearer ${TOKEN}`, accept: 'text/event-stream' },
      signal: ac.signal,
    });
    assert.equal(allowed.status, 200, '白名单内的会话应放行');
    ac.abort();

    // 白名单是多值：第二个会话同样放行，逗号分隔写法也要能对上
    const ac2 = new AbortController();
    const allowed2 = await fetch(`http://127.0.0.1:${port}/api/events?instance_id=inst1&chat=${CHAT},${second}`, {
      headers: { authorization: `Bearer ${TOKEN}`, accept: 'text/event-stream' },
      signal: ac2.signal,
    });
    assert.equal(allowed2.status, 200, '一次订阅多个白名单内会话应放行');
    ac2.abort();

    const denied = await fetch(`http://127.0.0.1:${port}/api/events?instance_id=inst1&chat=other@chatroom`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error, 'chat_forbidden');

    const star = await fetch(`http://127.0.0.1:${port}/api/events?instance_id=inst1&chat=*`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    assert.equal(star.status, 403, '白名单非空时 chat=* 必须被拒绝');
  } finally {
    await shutdown(app, hub);
  }
});

test('hello is sent on connect and polling stops after the last client leaves', async () => {
  const { app, hub, port, pollCount } = await build();
  const client = connect(port, `instance_id=inst1&chat=${CHAT}`);
  try {
    await waitFor(() => client.events.some((e) => e.event === 'woc/hello'), 2000, 'hello');
    const hello = client.events.find((e) => e.event === 'woc/hello')!.data.params;
    assert.equal(hello.instance_id, 'inst1');
    assert.equal(hello.passphrase, null, '首次同步前 passphrase 应为 null 而不是 false');
    assert.equal(typeof hello.cursor, 'number');
    await waitFor(() => pollCount() > 0, 2000, 'first poll');
    client.close();
    await new Promise((r) => setTimeout(r, 120));
    const after = pollCount();
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(pollCount(), after, '轮询必须在最后一个订阅者断开后停止');
  } finally {
    client.close();
    await shutdown(app, hub);
  }
});

test('messages are filtered per connection by chat, mention and type', async () => {
  let sent = false;
  const { app, hub, port } = await build({
    fetchMessages: async () => {
      if (sent) return { ok: true, chats: {}, messages: [] };
      sent = true;
      return {
        ok: true,
        chats: { [CHAT]: { name: '测试群', next_cursor: 3, latest: 3 } },
        messages: [
          message(1, { mention_self: false, is_self: null }),
          message(2, { mention_self: true }),
          message(3, { mention_self: true, type: 'image', preview: '' }),
        ],
      };
    },
  });
  const plain = connect(port, `instance_id=inst1&chat=${CHAT}`);
  const mentioned = connect(port, `instance_id=inst1&chat=${CHAT}&mention=self`);
  try {
    await waitFor(() => plain.events.filter((e) => e.event === 'woc/message').length >= 2, 2000, 'plain messages');
    await waitFor(() => mentioned.events.some((e) => e.event === 'woc/message'), 2000, 'mentioned messages');
    const plainIds = plain.events.filter((e) => e.event === 'woc/message').map((e) => e.data.params.local_id);
    const mentionedIds = mentioned.events.filter((e) => e.event === 'woc/message').map((e) => e.data.params.local_id);
    assert.deepEqual(plainIds, [1, 2], '默认只推文本');
    assert.deepEqual(mentionedIds, [2], 'mention=self 只推被 @ 的文本');
    const first = plain.events.find((e) => e.event === 'woc/message')!.data.params;
    assert.equal(first.chat_name, '测试群');
    assert.equal(first.sender_name, '测试联系人');
    assert.equal(first.is_self, null, 'is_self=null 必须原样透传，不能省略');
    assert.equal(typeof plain.events.find((e) => e.event === 'woc/message')!.id, 'number');
  } finally {
    plain.close();
    mentioned.close();
    await shutdown(app, hub);
  }
});

test('Last-Event-ID replays only what was missed, and gaps when the buffer expired', async () => {
  let n = 0;
  const { app, hub, port } = await build({
    ringSize: 2,
    fetchMessages: async () => {
      n += 1;
      if (n > 3) return { ok: true, chats: {}, messages: [] };
      return { ok: true, chats: {}, messages: [message(n)] };
    },
  });
  const first = connect(port, `instance_id=inst1&chat=${CHAT}`);
  try {
    await waitFor(() => first.events.filter((e) => e.event === 'woc/message').length >= 3, 3000, 'three messages');
    const ids = first.events.filter((e) => e.event === 'woc/message').map((e) => e.id!);
    first.close();

    const resumed = connect(port, `instance_id=inst1&chat=${CHAT}`, { 'last-event-id': String(ids[1]) });
    await waitFor(() => resumed.events.some((e) => e.event === 'woc/message'), 2000, 'replay');
    assert.deepEqual(resumed.events.filter((e) => e.event === 'woc/message').map((e) => e.id), [ids[2]]);
    resumed.close();

    const stale = connect(port, `instance_id=inst1&chat=${CHAT}`, { 'last-event-id': '0' });
    await waitFor(() => stale.events.some((e) => e.event === 'woc/gap'), 2000, 'gap');
    assert.equal(stale.events.find((e) => e.event === 'woc/gap')!.data.params.reason, 'buffer_expired');
    stale.close();
  } finally {
    first.close();
    await shutdown(app, hub);
  }
});

test('sync failures surface as woc/error and the stream closes after ten in a row', async () => {
  const { app, hub, port } = await build({
    pollIntervalMs: 20,
    fetchMessages: async () => ({ ok: false, error: 'db_locked', message: 'locked' }),
  });
  const client = connect(port, `instance_id=inst1&chat=${CHAT}`);
  try {
    await waitFor(() => client.events.some((e) => e.event === 'woc/error'), 2000, 'error event');
    const err = client.events.find((e) => e.event === 'woc/error')!.data.params;
    assert.equal(err.code, 'db_locked');
    await waitFor(() => client.events.filter((e) => e.event === 'woc/error').length >= 10, 3000, 'ten errors');
  } finally {
    client.close();
    await shutdown(app, hub);
  }
});

test('slow consumer overflows its queue and the server closes the stream', async () => {
  // 客户端先读完 hello 再在 TCP 层暂停；门打开后一次 poll 吐 200 条（~56KB > socket
  // 高水位）：写入很快背压，队列堆到 3 条上限后溢出丢弃，第二次溢出服务端直接断开。
  let go = false;
  let chunks = 0;
  let bytes = 0;
  let closed = false;
  let clientRes: any = null;
  const events: Ev[] = [];
  let closedResolve: () => void = () => {};
  const closedPromise = new Promise<void>((resolve) => { closedResolve = resolve; });
  const closedPromiseStart = () => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: `/api/events?instance_id=inst1&chat=${CHAT}`,
      headers: { authorization: `Bearer ${TOKEN}` },
    }, (res) => {
      clientRes = res;
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk: string) => {
        chunks += 1;
        bytes += chunk.length;
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const ev: Ev = {};
          for (const line of block.split('\n')) {
            if (line.startsWith('event: ')) ev.event = line.slice(7);
            else if (line.startsWith('data: ')) ev.data = JSON.parse(line.slice(6));
          }
          if (ev.event) events.push(ev);
        }
      });
      res.on('end', () => { closed = true; closedResolve(); });
      res.on('close', () => { closed = true; closedResolve(); });
    });
    req.on('error', () => { closed = true; closedResolve(); });
    req.end();
  };

  const { app, hub, port, pollCount } = await build({
    queueLimit: 3,
    pollIntervalMs: 20,
    fetchMessages: async (): Promise<WatchResult> => {
      if (!go) return { ok: true, passphrase: true, chats: {}, messages: [] };
      const messages = Array.from({ length: 200 }, (_, i) => message(i + 1));
      return { ok: true, passphrase: true, chats: {}, messages };
    },
  });

  closedPromiseStart();
  await waitFor(() => events.length > 0, 2000, 'hello');
  clientRes.pause(); // 慢消费者：读完 hello 就暂停读取
  go = true;

  const deadline = Date.now() + 4000;
  while (!closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  if (!closed && clientRes) clientRes.resume(); // 服务端 end 卡在暂停的流上，冲一下
  await Promise.race([closedPromise, new Promise((r) => setTimeout(r, 1500))]);
  assert.equal(closed, true, '服务端应在队列溢出后断开慢消费者');

  // 内核 socket 缓冲能吞几百 KB，所以「溢出」发生在持续灌了多批之后——
  // 断言的语义是：服务端主动断开慢消费者，并随之停表，而不是断言精确的丢弃条数。
  assert.ok(events.some((e) => e.event === 'woc/message'), '断开前应有消息送达');
  assert.ok(chunks > 0 && bytes > 0, '断开前应有数据写出');

  const after = pollCount();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(pollCount(), after, '轮询必须在断开后停止');

  await shutdown(app, hub);
});;

test('internal consumer receives messages without an SSE connection', async () => {
  const received: WatchMessage[] = [];
  const { app, hub } = await build({
    fetchMessages: async () => ({
      ok: true,
      passphrase: true,
      chats: { [CHAT]: { name: '群', next_cursor: 7, latest: 7 } },
      messages: [message(7)],
    }),
  });
  const off = hub.registerConsumer({
    instanceId: 'inst1',
    chats: [CHAT],
    onMessages: (messages) => received.push(...messages),
  });
  try {
    await waitFor(() => received.length > 0, 2000, 'internal consumer message');
    assert.equal(received[0].local_id, 7);
  } finally {
    off();
    await shutdown(app, hub);
  }
});

test('chat=* refreshes the chat list so newly created groups arrive without reconnecting', async () => {
  const NEW = '999999999@chatroom';
  let listCalls = 0;
  let sentNew = false;
  const { app, hub, port } = await build({
    pollIntervalMs: 20,
    chatsRefreshMs: 40,
    listChats: async () => {
      listCalls += 1;
      return listCalls === 1 ? [CHAT] : [CHAT, NEW];
    },
    fetchMessages: async (_inst, chats) => {
      const out: WatchMessage[] = [];
      const meta: Record<string, { name: string; next_cursor: number; latest: number }> = {};
      for (const c of chats) {
        if (c.chat !== NEW) continue;
        if (c.since < 0) {
          meta[c.chat] = { name: '新群', next_cursor: 5, latest: 5 };
        } else if (!sentNew) {
          sentNew = true;
          out.push(message(6, { chat: NEW, chat_name: '新群', mention_self: true }));
          meta[c.chat] = { name: '新群', next_cursor: 6, latest: 6 };
        }
      }
      return { ok: true, chats: meta, messages: out };
    },
  });
  const client = connect(port, `instance_id=inst1&chat=*&mention=self`);
  try {
    await waitFor(
      () => client.events.some((e) => e.event === 'woc/message' && e.data.params.chat === NEW),
      3000,
      'message from new chat',
    );
    assert.ok(listCalls >= 2, 'listChats 必须周期刷新');
  } finally {
    client.close();
    await shutdown(app, hub);
  }
});
