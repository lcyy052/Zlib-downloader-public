const waits = [60000, 120000, 300000, 900000, 1800000];

export function requestLimitPlan(error, previous, now = Date.now()) {
  const prior = Number.isSafeInteger(previous?.attempt) && previous.attempt > 0 ? previous.attempt : 0;
  const attempt = previous && !previous.probing ? Math.max(1, prior) : Math.min(1000000, prior + 1);
  const serverTime = Date.parse(error?.retryAt);
  const previousTime = Date.parse(previous?.nextRetryAt);
  const next = Math.max(now + waits[Math.min(attempt - 1, waits.length - 1)],
    Number.isFinite(serverTime) ? serverTime : 0, Number.isFinite(previousTime) ? previousTime : 0);
  return { attempt, probing: false, nextRetryAt: new Date(next).toISOString() };
}

export class RequestLimitRecovery {
  constructor({ queue, provider, onChange = () => {}, now = Date.now }) {
    Object.assign(this, { queue, provider, onChange, now });
    queue.requestLimitRecovery = this;
  }
  snapshot() {
    const reason = this.queue.autoPause;
    const enabled = !this.closed && !this.queue.closing && reason?.kind === 'request-limit' && !reason.manual && !this.queue.recovery && this.queue.lastError === reason.message;
    return { enabled, nextCheckAt: enabled && !reason.probing ? reason.nextRetryAt || null : null,
      message: !enabled ? '手动暂停会停止自动恢复'
        : reason.probing && !this.queue.paused ? '正在先恢复一本，成功后继续正常并发'
        : '网站限制请求，等待后自动先恢复一本' };
  }
  tick() {
    const q = this.queue, reason = q.autoPause;
    if (this.closed || this.pending || !q.paused || q.closing || q.recovery || reason?.kind !== 'request-limit'
      || reason.manual || q.lastError !== reason.message
      || !q.jobs.some(job => job.status === 'queued' && (!job.sources?.length || job.sources.some(s => (s.state || 'active') === 'active')))) return;
    if (q.busy || this.provider.active || this.provider.launching) return;
    const due = Date.parse(reason.nextRetryAt);
    if (!reason.probing && Number.isFinite(due) && due > this.now()) return;
    this.pending = (reason.probing || !Number.isFinite(due) ? q.armRequestLimitRecovery(reason) : q.resumeAfterRequestLimit(reason))
      .catch(() => {}).finally(() => { this.pending = null; this.onChange(); });
  }
  start() { this.tick(); this.timer = setInterval(() => this.tick(), 1000); this.timer.unref?.(); }
  async close() { this.closed = true; clearInterval(this.timer); await this.pending; }
}
