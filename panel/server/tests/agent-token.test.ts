import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AgentSessions, AUTO_TOOLS, OBSERVE_TOOLS } from '../src/agent-token.js';

test('agent token: observe/auto caps, bump, revoke and expiry', () => {
  let now = 1_700_000_000_000;
  const sessions = new AgentSessions('secret', () => now);
  const observe = sessions.create({ instance: 'inst1', wxid: 'wxid_a', chat: 'a@chatroom', mode: 'observe' });

  const scope = sessions.verify(observe.token);
  assert.ok(scope);
  assert.equal(scope.instance, 'inst1');
  assert.equal(scope.wxid, 'wxid_a');
  assert.equal(scope.chat, 'a@chatroom');
  assert.deepEqual([...scope.tools].sort(), [...OBSERVE_TOOLS].sort());
  assert.equal(scope.tools.has('woc_queue_send'), false);

  const auto = sessions.create({ instance: 'inst1', wxid: 'wxid_a', chat: 'a@chatroom', mode: 'auto', allowMedia: true });
  const autoScope = sessions.verify(auto.token);
  assert.deepEqual([...autoScope!.tools].sort(), [...AUTO_TOOLS].sort());
  assert.equal(autoScope!.allowMedia, true);

  // bump：旧 token 立即失效，新 token 的 gen 变了
  assert.equal(sessions.bump(observe.scope.sid), true);
  assert.equal(sessions.verify(observe.token), null);
  const fresh = sessions.create({ instance: 'inst1', wxid: 'wxid_a', chat: 'a@chatroom', mode: 'observe' });

  // 篡改 payload / 签名都被拒绝
  const parts = fresh.token.split('.');
  assert.equal(sessions.verify(`${parts[0]}.${parts[1]}x.${parts[2]}`), null);
  assert.equal(sessions.verify(`${parts[0]}.${parts[1]}.${parts[2]}x`), null);

  // revoke 是终态：再 bump 也不能复活
  assert.equal(sessions.revoke(fresh.scope.sid), true);
  assert.equal(sessions.verify(fresh.token), null);
  assert.equal(sessions.bump(fresh.scope.sid), false);
  assert.equal(sessions.setMode(fresh.scope.sid, 'auto'), false);

  // 过期
  const expiring = sessions.create({ instance: 'inst1', wxid: 'wxid_a', chat: 'a@chatroom', mode: 'auto', ttlMs: 1000 });
  assert.ok(sessions.verify(expiring.token));
  now += 1001;
  assert.equal(sessions.verify(expiring.token), null);
});

test('agent token: one accepted send per turn, with a 3-attempt budget', () => {
  const sessions = new AgentSessions('secret');
  const a = sessions.create({ instance: 'inst1', wxid: 'wxid_a', chat: 'a@chatroom', mode: 'auto' });
  const sid = a.scope.sid;

  // 没有 beginTurn：拒绝
  assert.deepEqual(sessions.reserveSend(sid), { ok: false, error: 'turn_closed' });

  sessions.beginTurn(sid);
  assert.deepEqual(sessions.reserveSend(sid), { ok: true });
  sessions.commitSend(sid);
  assert.deepEqual(sessions.reserveSend(sid), { ok: false, error: 'turn_already_sent' });

  sessions.endTurn(sid);
  assert.deepEqual(sessions.reserveSend(sid), { ok: false, error: 'turn_closed' });

  // 校验失败可以重试 3 次，第 4 次拒绝
  sessions.beginTurn(sid);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(sessions.reserveSend(sid), { ok: true });
    sessions.releaseSend(sid);
  }
  assert.deepEqual(sessions.reserveSend(sid), { ok: false, error: 'turn_attempts_exceeded' });

  // 多发送/不限发送
  sessions.beginTurn(sid, 3);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(sessions.reserveSend(sid), { ok: true });
    sessions.commitSend(sid);
  }
  assert.deepEqual(sessions.reserveSend(sid), { ok: false, error: 'turn_send_limit' });

  sessions.beginTurn(sid, 0);
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(sessions.reserveSend(sid), { ok: true });
    sessions.commitSend(sid);
  }
});

test('agent token: job ownership is per session', () => {
  const sessions = new AgentSessions('secret');
  const a = sessions.create({ instance: 'inst1', wxid: 'wxid_a', chat: 'a@chatroom', mode: 'auto' });
  const b = sessions.create({ instance: 'inst1', wxid: 'wxid_a', chat: 'b@chatroom', mode: 'auto' });

  const scopeA = sessions.verify(a.token)!;
  assert.equal(scopeA.ownsJob('job1'), false);
  scopeA.rememberJob('job1');
  assert.equal(scopeA.ownsJob('job1'), true);

  const scopeB = sessions.verify(b.token)!;
  assert.equal(scopeB.ownsJob('job1'), false);
});
