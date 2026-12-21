import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { OperationQueue, type QueueAttempt } from '../src/operation-queue.js';

const opened = { state: 'opened', header_digest: 'test' } as const;

function enqueue(queue: OperationQueue, instance: string, run: () => Promise<QueueAttempt>) {
  const result = queue.enqueue(instance, 'open', 0, undefined, () => ({ ok: true, run }));
  assert.ok('job_id' in result);
  return result.job_id;
}

test('starts at most two instances and never starts the next job on a busy instance', async () => {
  const queue = new OperationQueue(Date.now, () => undefined);
  const first = Promise.withResolvers<QueueAttempt>();
  const second = Promise.withResolvers<QueueAttempt>();
  const starts: string[] = [];
  const run = (label: string, result: Promise<QueueAttempt>) => () => { starts.push(label); return result; };
  try {
    const a1 = enqueue(queue, 'a', run('a1', first.promise));
    const a2 = enqueue(queue, 'a', run('a2', Promise.resolve(opened)));
    enqueue(queue, 'b', run('b1', second.promise));
    enqueue(queue, 'c', run('c1', Promise.resolve(opened)));
    await setImmediate();
    assert.deepEqual(starts, ['a1', 'b1']);
    const running = queue.status('a', a1);
    const cancel = queue.cancel('a', a1);
    const wrongInstance = queue.status('b', a2);
    assert.ok('state' in running);
    assert.equal(running.state, 'running');
    assert.ok(!cancel.ok && !wrongInstance.ok);
    assert.equal(cancel.error, 'job_not_queued');
    assert.equal(wrongInstance.error, 'job_not_found');
    first.resolve(opened);
    await setImmediate();
    assert.deepEqual(starts, ['a1', 'b1', 'c1', 'a2']);
    const finished = queue.status('a', a2);
    assert.ok('state' in finished);
    assert.equal(finished.state, 'opened');
  } finally {
    first.resolve(opened);
    second.resolve(opened);
    queue.close();
  }
});

test('paused work expires without dispatch, while the blocked marker survives until explicit resume', async () => {
  let now = 1000;
  const queue = new OperationQueue(() => now, () => undefined);
  try {
    const blocked = enqueue(queue, 'a', async () => ({ state: 'blocked', error: 'focus_mismatch', dispatched: 'no' }));
    await setImmediate();
    let executed = 0;
    const run = async () => { executed++; return opened; };
    const pending = enqueue(queue, 'a', run);
    now += 3_600_000;
    const expired = queue.status('a', pending);
    const paused = queue.status('a', blocked);
    assert.ok('state' in expired && 'state' in paused);
    assert.equal(expired.state, 'expired');
    assert.equal(paused.paused, true);
    const fresh = enqueue(queue, 'a', run);
    const resumed = queue.resume('a', blocked);
    assert.ok('paused' in resumed);
    assert.equal(resumed.paused, false);
    await setImmediate();
    assert.equal(executed, 1);
    const latest = queue.status('a', fresh);
    const retained = queue.status('a', blocked);
    assert.ok('state' in latest && 'state' in retained);
    assert.equal(latest.state, 'opened');
    assert.equal(retained.state, 'blocked');
  } finally {
    queue.close();
  }
});

test('pending image quota is released on cancellation and oversize admission has no side effects', () => {
  const queue = new OperationQueue(Date.now, () => ({ reason: 'send_in_progress', retryAfterMs: Infinity }));
  try {
    let admitted = 0;
    const admit = () => { admitted++; return { ok: true, run: async () => opened } as const; };
    const bytes = 4 * 1024 * 1024;
    const jobs = Array.from({ length: 8 }, (_, i) => queue.enqueue(String(i), 'image', bytes, undefined, admit));
    const first = jobs[0];
    assert.ok('job_id' in first);
    const full = queue.enqueue('last', 'image', bytes, undefined, admit);
    assert.ok(!full.ok);
    assert.equal(full.error, 'queue_full');
    assert.equal(admitted, 8);
    const canceled = queue.cancel('0', first.job_id);
    assert.ok(canceled.ok);
    assert.equal(canceled.state, 'canceled');
    assert.equal(queue.enqueue('last', 'image', bytes, undefined, admit).ok, true);
    assert.equal(admitted, 9);
  } finally {
    queue.close();
  }
});

test('only the queue head reports its wait and a canceled head does not carry its wait forward', async () => {
  let now = 1000;
  const queue = new OperationQueue(() => now, () => undefined);
  try {
    for (const reason of ['human_in_control', 'input_busy', 'rate_limited', 'desktop_not_ready'] as const) {
      const head = enqueue(queue, 'a', async () => ({ reason, retryAfterMs: 10_000 }));
      const next = enqueue(queue, 'a', async () => opened);
      await setImmediate();
      now += 1000;
      const summary = queue.status('a');
      assert.ok('head_job_id' in summary);
      assert.equal(summary.head_job_id, head);
      assert.equal(summary.wait_reason, reason);
      assert.equal(summary.retry_after_ms, reason === 'rate_limited' ? 9000 : undefined);
      const headStatus = queue.status('a', head);
      assert.ok('position' in headStatus);
      assert.equal(headStatus.position, 1);
      assert.equal(headStatus.wait_reason, reason);
      const nextStatus = queue.status('a', next);
      assert.ok('position' in nextStatus);
      assert.equal(nextStatus.position, 2);
      assert.equal(nextStatus.wait_reason, undefined);
      queue.cancel('a', head);
      await setImmediate();
      const finished = queue.status('a', next);
      assert.ok('state' in finished);
      assert.equal(finished.state, 'opened');
    }
  } finally {
    queue.close();
  }
});

test('a send waiting on the global limiter reports the remaining delay without running', () => {
  let now = 1000;
  const queue = new OperationQueue(() => now, () => ({ reason: 'rate_limited', retryAfterMs: 10_000 - now }));
  try {
    const job = queue.enqueue('a', 'text', 0, undefined, () => ({ ok: true, run: async () => assert.fail('rate limited') }));
    assert.ok('job_id' in job);
    now += 500;
    const status = queue.status('a', job.job_id);
    assert.ok('position' in status);
    assert.equal(status.wait_reason, 'rate_limited');
    assert.equal(status.retry_after_ms, 8500);
  } finally {
    queue.close();
  }
});

test('suspended instance rejects new jobs and pauses pending dispatch until resumed', async () => {
  const queue = new OperationQueue(Date.now, () => undefined);
  const gate = Promise.withResolvers<QueueAttempt>();
  const starts: string[] = [];
  try {
    queue.suspend('a', 'account_suspect');
    const rejected = queue.enqueue('a', 'open', 0, undefined, () => ({
      ok: true,
      run: async () => { starts.push('rejected'); return opened; },
    }));
    assert.equal(rejected.ok, false);
    if (rejected.ok === false) assert.equal(rejected.error, 'account_suspect');
    assert.equal(queue.suspension('a'), 'account_suspect');

    queue.resumeSuspended('a');
    const first = enqueue(queue, 'a', () => { starts.push('first'); return gate.promise; });
    enqueue(queue, 'a', async () => { starts.push('second'); return opened; });
    await setImmediate();
    assert.deepEqual(starts, ['first']);

    queue.suspend('a', 'account_suspect');
    gate.resolve(opened);
    await setImmediate();
    assert.deepEqual(starts, ['first'], '暂停期间不能派发下一条');
    const paused = queue.status('a', first);
    assert.ok('state' in paused);

    queue.resumeSuspended('a');
    await setImmediate();
    assert.deepEqual(starts, ['first', 'second']);
  } finally {
    gate.resolve(opened);
    queue.close();
  }
});
