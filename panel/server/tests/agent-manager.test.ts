import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergePendingMessages } from '../src/agent-manager.js';
import type { WatchMessage } from '../src/events.js';

const msg = (id: number): WatchMessage => ({
  chat: 'a', chat_name: 'A', local_id: id, ts: 1, sender: 'u', sender_name: 'U',
  type: 'text', preview: String(id), mention_self: false, is_self: false,
});

test('pending turns merge and keep only the newest messages', () => {
  assert.deepEqual(mergePendingMessages(undefined, [msg(1), msg(2)]).map((m) => m.local_id), [1, 2]);
  assert.deepEqual(mergePendingMessages([msg(1), msg(2)], [msg(3)]).map((m) => m.local_id), [1, 2, 3]);
  const many = Array.from({ length: 60 }, (_, i) => msg(i + 1));
  assert.deepEqual(mergePendingMessages(undefined, many).map((m) => m.local_id), many.slice(-50).map((m) => m.local_id));
});
