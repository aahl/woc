import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isRequestHostAllowed, parseHost } from '../src/host-guard.js';

test('host guard: single-label container names and IP literals are allowed', () => {
  assert.equal(parseHost('woc-panel:8080'), 'woc-panel');
  assert.equal(isRequestHostAllowed('woc-panel:8080', undefined, []), true);
  assert.equal(isRequestHostAllowed('panel:8080', undefined, []), true);
  assert.equal(isRequestHostAllowed('127.0.0.1:36080', undefined, []), true);
  assert.equal(isRequestHostAllowed('192.168.172.2:8080', undefined, []), true);
  assert.equal(isRequestHostAllowed('evil.example.com', undefined, []), false);
  assert.equal(isRequestHostAllowed('evil.example.com', 'woc-panel:8080', []), false);
});
