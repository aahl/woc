import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { AcpClient } from '../src/agent-acp.js';

const AGENT = String.raw`
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
rl.on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, authMethods: [] } });
    send({ jsonrpc: '2.0', id: 900, method: 'session/request_permission',
      params: { sessionId: 's1', options: [{ optionId: 'allow-once', kind: 'allow_once' }] } });
    return;
  }
  if (m.id === 900 && m.result) {
    send({ jsonrpc: '2.0', method: 'test/permission', params: m.result });
    return;
  }
  if (m.method === 'session/new') {
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's1', configOptions: [] } });
    return;
  }
  if (m.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: m.id, result: { configOptions: [] } });
    return;
  }
  if (m.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update',
      params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } } });
    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    return;
  }
  if (m.method === 'session/cancel') {
    send({ jsonrpc: '2.0', method: 'test/cancel', params: m.params });
  }
});
`;

async function waitFor<T>(fn: () => T | undefined, ms = 2000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < ms) {
    const value = fn();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timeout waiting for condition');
}

test('ACP v1: initialize, session/new, prompt, cancel and permission replies', async () => {
  const child = spawn(process.execPath, ['-e', AGENT], { stdio: ['pipe', 'pipe', 'pipe'] });
  const notifications: Array<{ method: string; params: any }> = [];
  const client = new AcpClient(child.stdout, child.stdin, {
    requestPermission: (req) => req.options?.[0]?.optionId ?? null,
    onNotification: (method, params) => notifications.push({ method, params: params as any }),
    timeoutMs: 3000,
  });
  try {
    const init = (await client.initialize()) as any;
    assert.equal(init.protocolVersion, 1);
    const permission = await waitFor(() => notifications.find((n) => n.method === 'test/permission'));
    assert.deepEqual(permission.params, { outcome: { outcome: 'selected', optionId: 'allow-once' } });

    const session = (await client.newSession('/tmp', [{
      type: 'http',
      name: 'woc',
      url: 'http://127.0.0.1:1/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer test' }],
    }])) as any;
    assert.equal(session.sessionId, 's1');
    const applied = (await client.setConfigOption('s1', 'model', 'test/model')) as any;
    assert.deepEqual(applied, { configOptions: [] });

    const result = (await client.prompt('s1', [{ type: 'text', text: 'hello' }])) as any;
    assert.equal(result.stopReason, 'end_turn');
    const chunk = await waitFor(() => notifications.find((n) => n.method === 'session/update'));
    assert.equal(chunk.params.update.content.text, 'hi');

    client.cancel('s1');
    await waitFor(() => notifications.find((n) => n.method === 'test/cancel'));
    assert.deepEqual(notifications.find((n) => n.method === 'test/cancel')!.params, { sessionId: 's1' });
  } finally {
    client.close();
    child.kill();
  }
});

test('ACP v1: permission without a matching option is cancelled', async () => {
  const child = spawn(process.execPath, ['-e', AGENT], { stdio: ['pipe', 'pipe', 'pipe'] });
  const notifications: Array<{ method: string; params: any }> = [];
  const client = new AcpClient(child.stdout, child.stdin, {
    requestPermission: () => null,
    onNotification: (method, params) => notifications.push({ method, params: params as any }),
    timeoutMs: 3000,
  });
  try {
    await client.initialize();
    const permission = await waitFor(() => notifications.find((n) => n.method === 'test/permission'));
    assert.deepEqual(permission.params, { outcome: { outcome: 'cancelled' } });
  } finally {
    client.close();
    child.kill();
  }
});
