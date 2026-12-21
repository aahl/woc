import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountGuard } from '../src/agent-account.js';

const INSTANCE = 'inst1';
const WXID = 'wxid_self';

function probe(overrides: Partial<{
  data: Array<{ wxid: string; newest_db_mtime: number }>;
  login: Array<{ wxid: string; key_mtime: number | null; dir_mtime: number }>;
}> = {}) {
  return {
    ok: true,
    data_accounts: overrides.data ?? [{ wxid: WXID, newest_db_mtime: 1_700_000_000 }],
    login_accounts: overrides.login ?? [{ wxid: WXID, key_mtime: 1_700_000_000, dir_mtime: 1_700_000_000 }],
  };
}

test('account guard: binding, normal activity, and fail-closed suspicion', () => {
  let now = 1_700_000_000_000; // checkedAt = 1_700_000_000
  const guard = new AccountGuard(() => now);
  assert.equal(guard.status(INSTANCE).state, 'unbound');

  guard.bind(INSTANCE, WXID);
  assert.deepEqual(guard.status(INSTANCE), { state: 'ok', wxid: WXID, reason: null, since: null });

  // 绑定之后没有新活动：正常
  now += 30_000;
  assert.equal(guard.observe(INSTANCE, probe()).state, 'ok');

  // 另一个号在绑定之后写入了库：可疑
  now += 30_000;
  const other = guard.observe(INSTANCE, probe({
    data: [
      { wxid: WXID, newest_db_mtime: 1_700_000_010 },
      { wxid: 'wxid_other', newest_db_mtime: 1_700_000_100 },
    ],
  }));
  assert.equal(other.state, 'suspect');
  assert.equal(other.reason, 'other_account_active');

  // 可疑状态不会因为下一次探测干净就自动恢复
  assert.equal(guard.observe(INSTANCE, probe()).state, 'suspect');

  // 人工重新确认后恢复
  guard.bind(INSTANCE, WXID);
  assert.equal(guard.status(INSTANCE).state, 'ok');
});

test('account guard: new login, missing and ambiguous account', () => {
  let now = 1_700_000_000_000;
  const guard = new AccountGuard(() => now);
  guard.bind(INSTANCE, WXID);

  now += 10_000;
  const login = guard.observe(INSTANCE, probe({
    login: [
      { wxid: WXID, key_mtime: 1_700_000_000, dir_mtime: 1_700_000_000 },
      { wxid: 'wxid_other', key_mtime: 1_700_000_020, dir_mtime: 1_700_000_020 },
    ],
  }));
  assert.equal(login.reason, 'new_login');

  guard.bind(INSTANCE, WXID);
  assert.equal(guard.observe(INSTANCE, probe({ data: [] })).reason, 'account_not_found');

  guard.bind(INSTANCE, WXID);
  assert.equal(guard.observe(INSTANCE, probe({
    data: [
      { wxid: WXID, newest_db_mtime: 1_700_000_000 },
      { wxid: WXID, newest_db_mtime: 1_700_000_001 },
    ],
  })).reason, 'account_ambiguous');
});
