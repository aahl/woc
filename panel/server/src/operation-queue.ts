import { randomBytes } from 'node:crypto';

export type QueueOutcome =
  | { state: 'opened'; header_digest: string }
  | { state: 'sent'; return_dispatched: true; send_verified: true }
  | { state: 'dispatched'; dispatched: true; return_dispatched: true; send_verified: false; stage: string }
  | { state: 'failed'; error: string; dispatched: 'no' }
  | { state: 'blocked'; error: string; dispatched: 'no' | 'unknown' | true };

type JobStatus = { state: 'queued' | 'running' | 'canceled' | 'expired' } | QueueOutcome;
type Kind = 'open' | 'text' | 'image' | 'video';
type QueueWait = { reason: 'human_in_control' | 'input_busy' | 'rate_limited' | 'send_in_progress' | 'desktop_not_ready'; retryAfterMs: number };
export type QueueAttempt = QueueOutcome | QueueWait;
interface WaitView { wait_reason?: QueueWait['reason']; retry_after_ms?: number }
interface QueueError { ok: false; error: string }
interface QueueSnapshot { paused: boolean; blocked_job_id: string | null }
type JobView = { ok: true; job_id: string; instance_id: string; kind: Kind;
  queued_at: number; finished_at?: number; duplicate?: true; position?: number } & QueueSnapshot & JobStatus & WaitView;
type Admission = { ok: false; error: string } | { ok: true; run: () => Promise<QueueAttempt> };
interface Job {
  job_id: string;
  instance_id: string;
  kind: Kind;
  queued_at: number;
  status: JobStatus;
  finished_at?: number;
  request?: { key: string; digest: string };
  bytes: number;
  run?: () => Promise<QueueAttempt>;
}
interface InstanceQueue {
  pending: Job[];
  running?: Job;
  blocked?: Job;
  retry?: { reason: QueueWait['reason']; at: number };
}

const PENDING_TTL_MS = 10 * 60_000;
const FINISHED_TTL_MS = 60 * 60_000;
const MAX_PER_INSTANCE = 50;
const MAX_OUTSTANDING = 500;
const MAX_FINISHED = 500;
const MAX_RUNNING = 2;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

// Queue memory owns a payload only until execution, cancellation or expiration.
// A blocked job retains only its public outcome and fences its instance until explicit acknowledgement.
export class OperationQueue {
  private readonly instances = new Map<string, InstanceQueue>();
  private readonly jobs = new Map<string, Job>();
  private readonly finished = new Map<string, Job>();
  private readonly requests = new Map<string, Map<string, Job>>();
  // 实例级暂停：账号可疑时停止派发新任务，已排队任务保留，人工确认后恢复。
  private readonly suspended = new Map<string, string>();
  private active = 0;
  private running = 0;
  private bytes = 0;
  private timer?: NodeJS.Timeout;
  private scheduled = false;
  private closed = false;

  constructor(private readonly now: () => number, private readonly dispatchWait: (kind: Kind) => QueueWait | undefined) {}

  enqueue(instanceId: string, kind: Kind, bytes: number, request: Job['request'], admit: () => Admission): JobView | QueueError {
    this.expire();
    if (this.closed) return { ok: false, error: 'queue_closed' };
    const suspension = this.suspended.get(instanceId);
    if (suspension) return { ok: false, error: suspension };
    const existing = request && this.requests.get(instanceId)?.get(request.key);
    if (request && existing) {
      if (existing.request?.digest !== request.digest) return { ok: false, error: 'request_id_conflict' };
      return { ...this.view(existing), duplicate: true };
    }
    const queue: InstanceQueue = this.instances.get(instanceId) ?? { pending: [] };
    if (queue.pending.length + Number(!!queue.running) + Number(!!queue.blocked) >= MAX_PER_INSTANCE ||
        this.active >= MAX_OUTSTANDING || this.bytes + bytes > MAX_IMAGE_BYTES) {
      return { ok: false, error: 'queue_full' };
    }
    const admission = admit();
    if (!admission.ok) return admission;
    const job: Job = { job_id: randomBytes(16).toString('hex'), instance_id: instanceId, kind,
      queued_at: this.now(), status: { state: 'queued' }, request, bytes, run: admission.run };
    this.active++;
    this.bytes += bytes;
    this.jobs.set(job.job_id, job);
    if (request) {
      let keys = this.requests.get(instanceId);
      if (!keys) this.requests.set(instanceId, keys = new Map());
      keys.set(request.key, job);
    }
    this.instances.set(instanceId, queue);
    queue.pending.push(job);
    this.schedule();
    return this.view(job);
  }

  jobStatus(instanceId: string, jobId: string): JobView | QueueError {
    this.expire();
    const job = this.jobs.get(jobId);
    return job?.instance_id === instanceId ? this.view(job) : this.notFound();
  }

  status(instanceId: string, jobId?: string) {
    if (jobId !== undefined) return this.jobStatus(instanceId, jobId);
    this.expire();
    const queue = this.instances.get(instanceId);
    return { ok: true, instance_id: instanceId, ...this.queueStatus(queue),
      blocked_reason: queue?.blocked?.status.state === 'blocked' ? queue.blocked.status.error : null,
      running_job_id: queue?.running?.job_id ?? null,
      head_job_id: queue?.pending[0]?.job_id ?? null, ...this.headWait(queue),
      queued_job_ids: queue?.pending.map((job) => job.job_id) ?? [],
      suspended: this.suspended.get(instanceId) ?? null };
  }

  suspend(instanceId: string, reason: string): void {
    this.suspended.set(instanceId, reason);
    this.schedule();
  }

  resumeSuspended(instanceId: string): void {
    this.suspended.delete(instanceId);
    this.schedule();
  }

  suspension(instanceId: string): string | null {
    return this.suspended.get(instanceId) ?? null;
  }

  cancel(instanceId: string, jobId: string): JobView | QueueError {
    this.expire();
    const job = this.jobs.get(jobId);
    if (job?.instance_id !== instanceId) return this.notFound();
    if (job.status.state !== 'queued') return { ok: false, error: 'job_not_queued' };
    const queue = this.instances.get(instanceId)!;
    const index = queue.pending.indexOf(job);
    queue.pending.splice(index, 1);
    if (index === 0) queue.retry = undefined;
    this.finish(job, { state: 'canceled' });
    this.schedule();
    return this.view(job);
  }

  resume(instanceId: string, blockedJobId: string) {
    const queue = this.instances.get(instanceId);
    if (!queue?.blocked) return { ok: false, error: 'queue_not_paused' };
    if (queue.blocked.job_id !== blockedJobId) return { ok: false, error: 'blocked_job_id_mismatch' };
    queue.blocked.finished_at = this.now();
    this.retain(queue.blocked);
    queue.blocked = undefined;
    this.schedule();
    return { ok: true, instance_id: instanceId, ...this.queueStatus(queue) };
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.instances.clear();
    this.suspended.clear();
    this.jobs.clear();
    this.finished.clear();
    this.requests.clear();
  }

  private notFound(): QueueError { return { ok: false, error: 'job_not_found' }; }

  private queueStatus(queue?: InstanceQueue) {
    return { paused: !!queue?.blocked, blocked_job_id: queue?.blocked?.job_id ?? null };
  }

  private headWait(queue?: InstanceQueue): WaitView {
    const head = queue?.pending[0];
    if (!head || !queue || queue.running || queue.blocked) return {};
    const retry = queue.retry;
    const remaining = retry ? retry.at - this.now() : 0;
    const dispatch = this.dispatchWait(head.kind);
    const wait = retry && remaining > (dispatch?.retryAfterMs ?? 0)
      ? { reason: retry.reason, retryAfterMs: remaining } : dispatch;
    if (!wait) return {};
    return wait.reason === 'rate_limited'
      ? { wait_reason: wait.reason, retry_after_ms: wait.retryAfterMs }
      : { wait_reason: wait.reason };
  }

  private view(job: Job): JobView {
    const queue = this.instances.get(job.instance_id);
    const position = job.status.state === 'queued' && queue ? queue.pending.indexOf(job) + 1 : 0;
    return { ok: true, job_id: job.job_id, instance_id: job.instance_id, kind: job.kind,
      queued_at: job.queued_at, ...(job.finished_at === undefined ? {} : { finished_at: job.finished_at }),
      ...this.queueStatus(queue), ...job.status,
      ...(position ? { position, ...(position === 1 ? this.headWait(queue) : {}) } : {}) };
  }

  private forget(job: Job): void {
    this.finished.delete(job.job_id);
    this.jobs.delete(job.job_id);
    if (job.request) {
      const keys = this.requests.get(job.instance_id)!;
      keys.delete(job.request.key);
      if (keys.size === 0) this.requests.delete(job.instance_id);
    }
  }

  private retain(job: Job): void {
    this.active--;
    this.finished.set(job.job_id, job);
    if (this.finished.size > MAX_FINISHED) this.forget(this.finished.values().next().value!);
  }

  private finish(job: Job, status: JobStatus): void {
    job.status = status;
    job.finished_at = this.now();
    job.run = undefined;
    this.bytes -= job.bytes;
    if (status.state !== 'blocked') this.retain(job);
  }

  private expire(): void {
    const now = this.now();
    for (const [id, queue] of this.instances) {
      while (queue.pending.length && queue.pending[0].queued_at + PENDING_TTL_MS <= now) {
        this.finish(queue.pending.shift()!, { state: 'expired' });
        queue.retry = undefined;
      }
      if (!queue.pending.length && !queue.running && !queue.blocked) this.instances.delete(id);
    }
    for (const job of this.finished.values()) {
      if (job.finished_at! + FINISHED_TTL_MS <= now) this.forget(job);
    }
  }

  private schedule(): void {
    if (this.scheduled || this.closed) return;
    this.scheduled = true;
    queueMicrotask(() => { this.scheduled = false; if (!this.closed) this.pump(); });
  }

  private pump(): void {
    this.expire();
    clearTimeout(this.timer);
    let next = Infinity;
    for (const [instanceId, queue] of this.instances) {
      const job = queue.pending[0];
      if (job && !this.suspended.has(instanceId) && !queue.running && !queue.blocked && this.running < MAX_RUNNING) {
        const delay = Math.max((queue.retry?.at ?? 0) - this.now(), this.dispatchWait(job.kind)?.retryAfterMs ?? 0);
        if (delay <= 0) {
          queue.pending.shift();
          queue.retry = undefined;
          queue.running = job;
          this.running++;
          job.status = { state: 'running' };
          void this.run(queue, job);
        } else {
          next = Math.min(next, this.now() + delay);
        }
      }
      const pending = queue.pending[0];
      if (pending) next = Math.min(next, pending.queued_at + PENDING_TTL_MS);
    }
    for (const job of this.finished.values()) next = Math.min(next, job.finished_at! + FINISHED_TTL_MS);
    if (next !== Infinity) {
      this.timer = setTimeout(() => this.pump(), Math.max(1, next - this.now()));
      this.timer.unref();
    }
  }

  private async run(queue: InstanceQueue, job: Job): Promise<void> {
    let outcome: QueueAttempt;
    try {
      outcome = await job.run!();
    } catch {
      outcome = { state: 'blocked', error: 'operation_uncertain', dispatched: 'unknown' };
    }
    if (this.closed) return;
    this.running--;
    queue.running = undefined;
    if ('retryAfterMs' in outcome) {
      job.status = { state: 'queued' };
      queue.pending.unshift(job);
      queue.retry = { reason: outcome.reason, at: this.now() + outcome.retryAfterMs };
      this.schedule();
      return;
    }
    if (outcome.state === 'blocked') queue.blocked = job;
    this.finish(job, outcome);
    // Give already waiting instances the next available slot before this instance starts again.
    this.instances.delete(job.instance_id);
    this.instances.set(job.instance_id, queue);
    this.schedule();
  }
}
