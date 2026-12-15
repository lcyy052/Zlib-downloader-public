import { setTimeout as delay } from 'node:timers/promises';

const ordinaryDelays = [5000, 15000, 30000, 60000, 120000, 300000];
const protectionDelays = [300000, 900000, 1800000];
const rateDelays = [60000, 120000, 300000, 900000];

export function booklistRecoveryPlan(error, job, attempt = 1, now = Date.now()) {
  if (error?.code === 'BOOKLIST_STORAGE_FAILED') return null;
  const status = Number(error?.httpStatus) || Number(error?.message?.match(/HTTP\s+(\d{3})\b/i)?.[1]) || 0;
  const code = error?.code || (status ? `HTTP_${status}` : 'BOOKLIST_NETWORK_ERROR');
  let kind, waits, state = 'waiting';
  if (['LOGIN_REQUIRED', 'SITE_VERIFICATION_REQUIRED'].includes(code)) {
    kind = 'verification'; state = 'verification'; waits = [30000];
  } else if (code === 'SITE_ACCESS_DENIED') {
    kind = 'protection'; waits = protectionDelays;
  } else if (status === 429 || code === 'BOOKLIST_RATE_LIMITED') {
    kind = 'rate-limit'; waits = rateDelays;
  } else if ([408, 425].includes(status) || status >= 500 && status <= 599 || ['BOOKLIST_PAGE_TIMEOUT', 'BOOKLIST_RESPONSE_FAILED'].includes(code)
    || /Timeout/i.test(error?.name || '') || /net::ERR_|fetch failed|failed to fetch|networkerror|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|Target page, context or browser has been closed/i.test(error?.message || '')) {
    kind = 'network'; waits = ordinaryDelays;
  } else return null;
  const waitMs = waits[Math.min(Math.max(0, attempt - 1), waits.length - 1)];
  const deadline = Date.parse(job?.checkpoint?.retryAt);
  return { automatic: true, state, kind, code, ...(status ? { httpStatus: status } : {}), attempt,
    nextRetryAt: new Date(Math.max(now + waitMs, Number.isFinite(deadline) ? deadline : 0)).toISOString() };
}

// Waiting belongs to the import, so stop/shutdown can abort it without races.
// Tests inject a clock and wait function; production waits never issue requests.
export async function runBooklistImport({ job, provider, signal, resume, persist, onChange = () => {}, onEvent = () => {}, now = Date.now, wait = (ms, signal) => delay(ms, undefined, { signal }) }) {
  let attempt = job.recovery?.automatic ? job.recovery.attempt || 0 : 0;
  let pending = job.recovery?.automatic && ['waiting', 'verification'].includes(job.recovery.state) ? { ...job.recovery } : null;
  if (!pending && resume && job.recovery?.automatic && job.recovery.state === 'reading') pending = { automatic: true, state: 'waiting', kind: 'network', attempt, nextRetryAt: new Date(now() + 30000).toISOString() };
  let checkpointKey = `${job.pages || 0}:${job.books.length}`;
  const snapshot = () => structuredClone({ url: job.url, title: job.title, books: job.books, pages: job.pages, checkpoint: job.checkpoint });
  const save = async (final = false) => {
    try { await persist({ ...job, running: !final }); }
    catch (error) { throw Object.assign(new Error(`保存书单失败：${error.message}`), { code: 'BOOKLIST_STORAGE_FAILED' }); }
    if (final) job.running = false;
    onChange(job);
  };
  const waitingMessage = recovery => recovery.state === 'verification'
    ? '等待浏览器完成登录或验证；若页面要求人工操作，请在“打开登录浏览器”中处理，完成后会自动续读。'
    : `已读取 ${job.books.length} 本，${recovery.kind === 'protection' ? '网站防护暂时限制访问' : recovery.kind === 'rate-limit' ? '网站限制请求频率' : `加载暂时失败${recovery.httpStatus ? `（HTTP ${recovery.httpStatus}）` : ''}`}；将在 ${new Date(recovery.nextRetryAt).toLocaleString('zh-CN')} 自动重试，无需点击继续。`;
  job.running = true; job.complete = false;
  job.checkpoint ||= { url: job.url, cursor: null, retryAt: null };
  try {
    for (;;) {
      signal.throwIfAborted();
      if (pending) {
        job.recovery = pending; job.error = ''; job.message = waitingMessage(pending);
        await save();
        await wait(Math.max(0, Date.parse(pending.nextRetryAt) - now()), signal);
        signal.throwIfAborted();
        if (pending.state === 'verification') {
          // Inspect the held page only. Never refresh or click a challenge.
          const ready = await provider.booklistVerificationState?.(job.url).catch(() => null);
          signal.throwIfAborted();
          if (ready?.missing) {
            // After a browser/app restart no held document exists to inspect.
            // Re-establish it once after a long wait, then inspect it passively.
            pending = { ...pending, state: 'waiting', kind: 'protection', nextRetryAt: new Date(now() + 300000).toISOString() };
            continue;
          }
          if (!ready?.available) {
            pending = { ...pending, nextRetryAt: new Date(now() + 30000).toISOString() };
            continue;
          }
        } else {
          const verified = pending.kind === 'protection' && await provider.booklistVerificationState?.(job.url).catch(() => null);
          if (!verified?.available) await provider.resetBooklistRecovery?.();
        }
        signal.throwIfAborted();
        resume = snapshot(); pending = null;
      }
      job.recovery = { automatic: true, state: 'reading', attempt, nextRetryAt: null };
      job.error = ''; job.message = `已读取 ${job.books.length} 本，正在读取后续书籍…`;
      await save();
      try {
        const result = await provider.importBooklist(job.url, { signal, resume, onProgress: async update => {
          Object.assign(job, update);
          const next = `${job.pages || 0}:${job.books.length}`;
          if (next !== checkpointKey) { attempt = 0; checkpointKey = next; }
          await save();
        } });
        signal.throwIfAborted();
        Object.assign(job, result, { complete: true, error: '', recovery: { automatic: false, state: 'completed', attempt: 0, nextRetryAt: null }, message: `书单读取完成，共 ${result.books.length} 本` });
        await save(true);
        onEvent('booklist_import_completed', { books: job.books.length, pages: job.pages });
        return;
      } catch (error) {
        signal.throwIfAborted();
        pending = job.checkpoint && booklistRecoveryPlan(error, job, attempt + 1, now());
        if (!pending) throw error;
        attempt++;
        onEvent('booklist_retry_scheduled', { kind: pending.kind, code: pending.code, attempt, page: job.checkpoint?.cursor?.page, ...(pending.httpStatus ? { httpStatus: pending.httpStatus } : {}) });
      }
    }
  } catch (error) {
    if (signal.aborted) {
      const restarting = signal.reason?.code === 'APP_SHUTDOWN';
      job.error = '';
      const previous = pending || job.recovery;
      job.recovery = restarting
        ? { ...previous, automatic: true, state: previous?.state === 'verification' ? 'verification' : 'waiting', kind: previous?.kind || 'network', nextRetryAt: new Date(Math.max(now() + 30000, Date.parse(previous?.nextRetryAt) || 0)).toISOString() }
        : { automatic: false, state: 'stopped', attempt, nextRetryAt: null };
      job.message = restarting ? '读取进度已保存，下次启动后会自动续读' : '已停止读取和自动恢复，已读取的书籍与断点保留';
      onEvent(restarting ? 'booklist_import_suspended' : 'booklist_import_stopped');
    } else {
      job.error = error.message; job.message = error.message;
      job.recovery = { automatic: false, state: 'failed', attempt, nextRetryAt: null };
      onEvent('booklist_import_failed', { code: /^[A-Z_0-9]{1,80}$/.test(error.code || '') ? error.code : 'BOOKLIST_IMPORT_ERROR' });
    }
    await save(true);
  }
}
