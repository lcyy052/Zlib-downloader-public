export function accessRecoverySettings(input = {}) {
  const enabled = input.siteAccessAutoResume ?? false;
  const minutes = input.siteAccessCheckMinutes ?? 30;
  if (typeof enabled !== 'boolean') throw new Error('访问恢复选项必须为布尔值');
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) throw new Error('访问检查间隔必须为 5–1440 分钟');
  return { siteAccessAutoResume: enabled, siteAccessCheckMinutes: minutes };
}

export class AccessRecovery {
  constructor({ queue, provider, getSettings, onChange = () => {}, onEvent = () => {}, now = Date.now }) {
    Object.assign(this, { queue, provider, getSettings, onChange, onEvent, now });
    queue.accessRecovery = this;
    this.state = { enabled: false, intervalMinutes: 30, nextCheckAt: null, message: '未开启访问恢复后自动继续' };
    this.generation = 0;
  }
  snapshot() { return { ...this.state }; }
  eligible() {
    const q = this.queue, reason = q.autoPause;
    return this.getSettings().siteAccessAutoResume && q.paused && reason?.kind === 'site-access'
      && reason.code === 'SITE_ACCESS_DENIED' && !reason.manual && !q.recovery && !q.closing
      && q.lastError === reason.message && q.jobs.some(job => job.status === 'queued' && (!job.sources?.length || job.sources.some(source => (source.state || 'active') === 'active')));
  }
  configure() {
    this.generation++; this.controller?.abort();
    this.state.nextCheckAt = this.eligible() ? new Date(this.now() + this.getSettings().siteAccessCheckMinutes * 60000).toISOString() : null;
    this.state.message = '设置已更新，等待按新间隔检查网站';
    this.tick(); this.onChange();
  }
  start() { this.tick(); this.timer = setInterval(() => this.tick(), 60000); this.timer.unref?.(); }
  tick() {
    if (this.closed) return;
    const settings = accessRecoverySettings(this.getSettings());
    this.state.enabled = settings.siteAccessAutoResume; this.state.intervalMinutes = settings.siteAccessCheckMinutes;
    if (!this.eligible()) {
      this.state.nextCheckAt = null;
      this.state.message = !settings.siteAccessAutoResume ? '未开启访问恢复后自动继续'
        : this.queue.autoPause?.manual ? '已手动保持暂停，不会自动恢复'
        : ['SITE_VERIFICATION_REQUIRED', 'LOGIN_REQUIRED'].includes(this.queue.autoPause?.code) ? '需要手动登录或验证，保持暂停'
        : '仅在因网站拒绝访问而自动暂停时检查';
      this.onChange(); return;
    }
    if (this.pending) return;
    if (!this.state.nextCheckAt) {
      this.state.nextCheckAt = new Date(this.now() + settings.siteAccessCheckMinutes * 60000).toISOString();
      this.state.message = this.queue.autoPause.quotaLimit ? '等待检查网站；确认正常书籍页面及原账号额度后自动继续' : '旧记录缺少基准；确认正常页面和可用额度后，当次建立基准并继续';
      this.onChange(); return;
    }
    if (this.now() >= Date.parse(this.state.nextCheckAt)) {
      this.pending = this.check().catch(() => { this.state.message = '访问检查失败，保持暂停'; }).finally(() => { this.pending = null; this.onChange(); });
    }
  }
  async check() {
    const reason = this.queue.autoPause, generation = this.generation;
    this.controller = new AbortController();
    this.state.message = '正在只读检查网站访问状态…'; this.onChange();
    this.onEvent('access_recovery_check_started');
    try {
      if (this.queue.busy || this.provider.active || this.provider.launching) { this.state.message = '浏览器正在处理任务，稍后再检查'; this.onEvent('access_recovery_check_completed', { outcome: 'skipped-busy' }); return; }
      const runnable = job => job.status === 'queued' && (!job.sources?.length || job.sources.some(source => (source.state || 'active') === 'active'));
      const target = this.queue.jobs.find(job => job.id === reason.jobId && runnable(job)) || this.queue.jobs.find(runnable);
      if (!target) return;
      const result = await this.provider.checkSiteAccess({ url: target.book.url, quotaLimit: reason.quotaLimit, signal: this.controller.signal });
      if (this.closed || generation !== this.generation || !this.eligible() || this.queue.autoPause !== reason) { this.onEvent('access_recovery_check_completed', { outcome: 'ignored-stale' }); return; }
      this.state.lastCheckedAt = new Date(this.now()).toISOString();
      let outcome = 'not-recovered';
      if (['SITE_VERIFICATION_REQUIRED', 'LOGIN_REQUIRED'].includes(result.code)) {
        await this.queue.requireSiteAccessUser(reason, result);
        this.state.message = '需要手动登录或验证，已停止自动检查并保持暂停';
        outcome = 'manual-action-required';
      } else if (result.baselineCandidate) {
        const facts = { ...result, jobId: target.id, bookUrl: target.book.url };
        const established = await this.queue.establishSiteAccessBaseline(reason, facts);
        if (established) this.onEvent('access_recovery_baseline_established');
        if (established && !this.closed && generation === this.generation && this.eligible() && this.queue.autoPause === established
          && await this.queue.resumeAfterSiteAccessCheck(established, { ...facts, available: true })) {
          this.state.message = '已建立账号限额基准并确认可下载，本次检查已自动继续';
          outcome = 'resumed';
        } else {
          this.state.message = '未完成恢复或队列状态已变化，保持当前状态';
          outcome = established ? 'baseline-established' : 'not-recovered';
        }
      } else if (result.available === true && await this.queue.resumeAfterSiteAccessCheck(reason, { ...result, jobId: target.id, bookUrl: target.book.url })) {
        this.state.message = '已确认网站访问及账号额度恢复，已自动继续下载';
        outcome = 'resumed';
      } else this.state.message = result.message || '网站仍受限或无法确认账号状态，保持暂停';
      this.state.lastOutcome = outcome;
      this.onEvent('access_recovery_check_completed', { outcome, ...(result.code && /^[A-Z_]{1,80}$/.test(result.code) ? { code: result.code } : {}) });
    } catch {
      if (!this.closed && generation === this.generation) { this.state.message = '网站访问检查未成功，保持暂停'; this.state.lastOutcome = 'error'; }
      this.onEvent('access_recovery_check_completed', { outcome: 'error' });
    } finally {
      this.controller = null;
      if (!this.closed && generation === this.generation) this.state.nextCheckAt = this.eligible() ? new Date(this.now() + this.getSettings().siteAccessCheckMinutes * 60000).toISOString() : null;
    }
  }
  async close() { this.closed = true; this.generation++; clearInterval(this.timer); this.controller?.abort(); await this.pending; }
}
