import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgentStateStore } from '../src/agent-state.js';

test('agent state: cursors and suggestions survive a reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'woc-agent-state-'));
  const file = join(dir, 'agent-state.json');
  try {
    const store = new AgentStateStore(file);
    assert.equal(store.cursor('inst1', 'a@chatroom'), null);
    store.setCursor('inst1', 'a@chatroom', 42);
    store.setSuggestion('inst1', 'a@chatroom', { text: '建议回复', at: 123 });
    store.flush();

    const reloaded = new AgentStateStore(file);
    assert.equal(reloaded.cursor('inst1', 'a@chatroom'), 42);
    assert.deepEqual(reloaded.suggestion('inst1', 'a@chatroom'), { text: '建议回复', at: 123 });

    reloaded.setSuggestion('inst1', 'a@chatroom', null);
    reloaded.flush();
    assert.equal(new AgentStateStore(file).suggestion('inst1', 'a@chatroom'), null);

    reloaded.forget('inst1');
    reloaded.flush();
    assert.equal(new AgentStateStore(file).cursor('inst1', 'a@chatroom'), null);
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).instances.inst1, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agent state: corrupt file is ignored', () => {
  const dir = mkdtempSync(join(tmpdir(), 'woc-agent-state-'));
  const file = join(dir, 'agent-state.json');
  try {
    writeFileSync(file, '{not json');
    const store = new AgentStateStore(file);
    assert.equal(store.cursor('inst1', 'x'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
