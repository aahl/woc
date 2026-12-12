import assert from 'node:assert/strict';
import { test } from 'node:test';
import { keywordHit, pickTrigger, shouldTrigger, type TriggerMessage } from '../src/agent-trigger.js';

const now = 1_700_000_000;
const msg = (overrides: Partial<TriggerMessage> = {}): TriggerMessage => ({
  local_id: 1,
  ts: now - 10,
  type: 'text',
  preview: '你好',
  is_self: false,
  mention_self: false,
  ...overrides,
});

test('trigger: self, unknown, non-text and backlog never wake the agent', () => {
  const cfg = { mode: 'auto' as const };
  assert.equal(shouldTrigger(cfg, false, msg({ is_self: true }), { nowSec: now }).reason, 'self');
  assert.equal(shouldTrigger(cfg, false, msg({ is_self: null }), { nowSec: now }).reason, 'unknown');
  assert.equal(shouldTrigger(cfg, false, msg({ type: 'system' }), { nowSec: now }).reason, 'ignored');
  assert.equal(shouldTrigger(cfg, false, msg({ ts: now - 16 * 60 }), { nowSec: now }).reason, 'backlog');
});

test('trigger: private, mention, keyword, all and cooldown', () => {
  assert.equal(shouldTrigger({ mode: 'auto' }, false, msg(), { nowSec: now }).reason, 'private');

  const group = { mode: 'auto' as const, keywords: ['TODO', '值班'] };
  assert.equal(shouldTrigger(group, true, msg({ mention_self: true }), { nowSec: now }).reason, 'mention');
  assert.equal(shouldTrigger(group, true, msg({ preview: '今天 todo 很多' }), { nowSec: now }).reason, 'keyword');
  assert.equal(shouldTrigger(group, true, msg({ preview: '今天 TODO 很多' }), { nowSec: now }).keyword, 'TODO');
  assert.equal(shouldTrigger(group, true, msg({ preview: '无关' }), { nowSec: now }).trigger, false);
  assert.equal(shouldTrigger(group, true, msg(), { nowSec: now, all: true }).reason, 'all');

  const cooled = shouldTrigger({ mode: 'auto' }, false, msg(), { nowSec: now, lastTriggerAt: now - 5 });
  assert.equal(cooled.reason, 'cooldown');
});

test('trigger: pick the first matching message in a batch', () => {
  const batch = [
    msg({ local_id: 1, preview: '普通' }),
    msg({ local_id: 2, preview: '@AnBot 在吗', mention_self: true }),
    msg({ local_id: 3, preview: '再来' }),
  ];
  const picked = pickTrigger({ mode: 'observe' }, true, batch, { nowSec: now });
  assert.equal(picked?.message.local_id, 2);
  assert.equal(picked?.decision.reason, 'mention');
  assert.equal(keywordHit('ABC', ['abc']), 'abc');
});
