import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeMounts, normalizePreinstall } from '../src/store.js';

test('agent mounts: read-only by default, rw opt-in, rejects dangerous paths', () => {
  const mounts = normalizeMounts([
    { hostPath: '/volume1/auth/opencode', containerPath: '/home/agent/.local/share/opencode' },
    { hostPath: '/volume1/cache', containerPath: '/cache', readOnly: false },
  ]);
  assert.deepEqual(mounts, [
    { hostPath: '/volume1/auth/opencode', containerPath: '/home/agent/.local/share/opencode', readOnly: true },
    { hostPath: '/volume1/cache', containerPath: '/cache', readOnly: false },
  ]);

  for (const bad of [
    [{ hostPath: '/var/run/docker.sock', containerPath: '/sock' }],
    [{ hostPath: '/proc', containerPath: '/proc2' }],
    [{ hostPath: '/', containerPath: '/data' }],
    [{ hostPath: '/data', containerPath: '/' }],
    [{ hostPath: '/data', containerPath: '/tmp' }],
    [{ hostPath: 'relative', containerPath: '/x' }],
    [{ hostPath: '/data', containerPath: 'relative' }],
    [{ hostPath: '/data:ro', containerPath: '/x' }],
    [{ hostPath: '/a', containerPath: '/x' }, { hostPath: '/b', containerPath: '/x' }],
  ]) {
    assert.throws(() => normalizeMounts(bad), 'should reject dangerous mount');
  }
});

test('agent preinstall: trims blank lines and enforces bounds', () => {
  assert.deepEqual(normalizePreinstall([' npm i -g x ', '', '  ']), ['npm i -g x']);
  assert.deepEqual(normalizePreinstall(undefined), []);
  assert.throws(() => normalizePreinstall(['a'.repeat(501)]));
  assert.throws(() => normalizePreinstall([1 as any]));
  assert.throws(() => normalizePreinstall(Array.from({ length: 21 }, () => 'echo hi')));
});
