import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildColdStart, buildTurnPrompt, type PromptMessage } from '../src/agent-prompt.js';

const now = new Date('2026-12-12T10:30:00+08:00');
const messages: PromptMessage[] = Array.from({ length: 25 }, (_, i) => ({
  local_id: i + 1,
  ts: 1_700_000_000 + i,
  sender: i % 2 ? 'wxid_other' : 'wxid_self',
  sender_name: i % 2 ? '小B' : '我自己',
  type: 'text',
  preview: `第 ${i + 1} 条`,
  is_self: i % 2 === 0,
}));

test('cold start: identity, rules, mode and at most 20 history lines', () => {
  const observe = buildColdStart({
    mode: 'observe',
    instanceName: 'AnBot',
    chat: '123@chatroom',
    chatName: '示例群',
    isGroup: true,
    username: '123@chatroom',
    now,
    messages,
    trigger: 'mention',
  });
  assert.match(observe, /示例群/);
  assert.match(observe, /123@chatroom/);
  assert.match(observe, /观察模式/);
  assert.match(observe, /<no_reply>/);
  assert.match(observe, /@对方昵称/);
  assert.equal((observe.match(/第 \d+ 条/g) ?? []).length, 20);
  assert.ok(observe.includes('第 25 条'));
  assert.ok(!observe.includes('第 5 条'));

  const auto = buildColdStart({
    mode: 'auto',
    instanceName: 'AnBot',
    chat: 'wxid_other',
    chatName: '小B',
    isGroup: false,
    username: 'wxid_other',
    now,
    messages: [],
    trigger: 'private',
  });
  assert.match(auto, /woc_queue_send/);
  assert.match(auto, /私聊不要加 @/);
  assert.match(auto, /没有历史消息/);
});

test('turn prompt: new messages, trigger reason and mode reminder', () => {
  const observe = buildTurnPrompt({
    mode: 'observe', isGroup: false, username: 'wxid_other',
    messages: [messages[1]], trigger: 'private',
  });
  assert.match(observe, /触发原因：private/);
  assert.match(observe, /观察模式/);
  assert.ok(observe.includes('第 2 条'));

  const auto = buildTurnPrompt({
    mode: 'auto', isGroup: true, username: '123@chatroom',
    messages: [messages[0]], trigger: 'mention',
  });
  assert.match(auto, /woc_queue_send/);
  assert.match(auto, /username=123@chatroom/);
});
