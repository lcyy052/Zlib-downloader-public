import test from 'node:test';
import assert from 'node:assert/strict';
import { booklistRecoveryPlan, runBooklistImport } from '../src/booklist-recovery.js';

const url = 'https://fixture.example/booklist/1/hash/list.html';
const book = n => ({ id: `/book/${n}/hash`, url: `https://fixture.example/book/${n}/hash`, title: `Book ${n}` });
const update = n => ({ title: 'Fixture', books: Array.from({ length: n }, (_, i) => book(i + 1)), pages: n,
  checkpoint: { url, cursor: { url: `https://fixture.example/papi/booklist/1/get-books/${n + 1}`, page: n + 1, method: 'POST' }, retryAt: null } });
const http = status => Object.assign(new Error(`HTTP ${status}`), { httpStatus: status });

function fixture(job = { id: 'same-batch', url, title: 'Fixture', books: [], pages: 0 }) {
  let time = 1000000, calls = 0, resets = 0;
  const controller = new AbortController(), saves = [], waits = [], resumes = [], events = [];
  const provider = {
    async importBooklist(_url, options) { calls++; resumes.push(structuredClone(options.resume)); return f.read(options, calls); },
    async resetBooklistRecovery() { resets++; },
  };
  const f = { job, provider, controller, saves, waits, resumes, events,
    get calls() { return calls; }, get resets() { return resets; }, get time() { return time; },
    read: async () => ({ ...update(3), checkpoint: null }),
    persist: async value => { saves.push(structuredClone(value)); },
    async run(resume) {
      return runBooklistImport({ job, provider, signal: controller.signal, resume, now: () => time,
        persist: value => f.persist(value), onEvent: (event, details) => events.push({ event, ...details }),
        wait: async (ms, signal) => { waits.push(ms); time += ms; await f.onWait?.(ms); signal.throwIfAborted(); },
      });
    },
  };
  return f;
}

test('HTTP 500 automatically retries the saved page with backoff and the original batch identity', async () => {
  const f = fixture();
  f.read = async (options, attempt) => {
    if (attempt === 1) await options.onProgress(update(2));
    if (attempt <= 2) throw http(500);
    assert.equal(options.resume.checkpoint.cursor.page, 3);
    return { ...update(3), checkpoint: null };
  };
  await f.run();
  assert.deepEqual(f.waits, [5000, 15000]); assert.equal(f.resets, 2);
  assert.equal(f.job.id, 'same-batch'); assert.equal(f.job.complete, true);
  assert.equal(f.job.books.length, 3); assert.equal(f.job.error, '');
  assert.equal(f.job.running, false); assert.equal(f.job.recovery.automatic, false);
  const waiting = f.saves.filter(job => job.recovery?.state === 'waiting');
  assert.equal(waiting.length, 2); assert.ok(waiting.every(job => job.running && !job.error && job.checkpoint.cursor.page === 3));
  assert.ok(waiting.every(job => /自动重试/.test(job.message)));
});

test('newly read pages reset consecutive-failure backoff', async () => {
  const f = fixture();
  f.read = async (options, attempt) => {
    if (attempt <= 2) { await options.onProgress(update(attempt)); throw http(502); }
    return { ...update(3), checkpoint: null };
  };
  await f.run(); assert.deepEqual(f.waits, [5000, 5000]);
});

test('rate limits and server Retry-After deadlines are never skipped', async () => {
  const f = fixture();
  f.read = async (options, attempt) => {
    if (attempt === 1) {
      const progress = update(2); progress.checkpoint.retryAt = new Date(f.time + 90000).toISOString();
      await options.onProgress(progress); throw http(429);
    }
    assert.ok(Date.parse(options.resume.checkpoint.retryAt) <= f.time);
    return { ...update(3), checkpoint: null };
  };
  await f.run(); assert.deepEqual(f.waits, [90000]);
  const plan = booklistRecoveryPlan(http(503), { checkpoint: { retryAt: new Date(2000000).toISOString() } }, 1, 1000000);
  assert.equal(Date.parse(plan.nextRetryAt), 2000000);
});

test('protection uses long bounded intervals while ordinary failures back off to five minutes', async () => {
  const now = 1000000, denied = Object.assign(new Error('Protected'), { code: 'SITE_ACCESS_DENIED' });
  assert.deepEqual([1, 2, 3, 100].map(n => Date.parse(booklistRecoveryPlan(denied, {}, n, now).nextRetryAt) - now), [300000, 900000, 1800000, 1800000]);
  assert.equal(Date.parse(booklistRecoveryPlan(http(500), {}, 100, now).nextRetryAt) - now, 300000);
  assert.equal(Date.parse(booklistRecoveryPlan(http(429), {}, 100, now).nextRetryAt) - now, 900000);
  assert.equal(Date.parse(booklistRecoveryPlan({ code: 'BOOKLIST_RESPONSE_FAILED' }, {}, 1, now).nextRetryAt) - now, 5000);
});

test('manual stop aborts waiting and prevents any subsequent attempt', async () => {
  const f = fixture();
  f.read = async options => { await options.onProgress(update(2)); throw http(500); };
  f.onWait = () => f.controller.abort(Object.assign(new Error('Stop'), { code: 'BOOKLIST_STOPPED' }));
  await f.run();
  assert.equal(f.calls, 1); assert.equal(f.resets, 0);
  assert.equal(f.job.recovery.automatic, false); assert.equal(f.job.recovery.state, 'stopped');
  assert.equal(f.job.running, false); assert.equal(f.job.checkpoint.cursor.page, 3);
});

test('shutdown preserves automatic intent and restart waits before resuming the saved page', async () => {
  const f = fixture();
  f.read = async options => { await options.onProgress(update(2)); throw http(500); };
  f.onWait = () => f.controller.abort(Object.assign(new Error('Shutdown'), { code: 'APP_SHUTDOWN' }));
  await f.run();
  assert.equal(f.job.recovery.automatic, true); assert.equal(f.job.running, false);
  assert.ok(Date.parse(f.job.recovery.nextRetryAt) >= f.time + 30000);
  const restored = fixture(structuredClone(f.saves.at(-1)));
  restored.read = async options => {
    assert.equal(restored.waits.length, 1);
    assert.equal(options.resume.books.length, 2); assert.equal(options.resume.checkpoint.cursor.page, 3);
    return { ...update(3), checkpoint: null };
  };
  await restored.run(structuredClone(restored.job));
  assert.equal(restored.calls, 1); assert.equal(restored.job.complete, true);
});

test('verification only inspects the held page and automatically continues once it becomes normal', async () => {
  const f = fixture(); let inspections = 0;
  f.provider.booklistVerificationState = async () => ({ available: ++inspections === 3 });
  f.read = async (options, attempt) => {
    if (attempt === 1) { await options.onProgress(update(2)); throw Object.assign(new Error('Verify'), { code: 'SITE_VERIFICATION_REQUIRED' }); }
    return { ...update(3), checkpoint: null };
  };
  await f.run();
  assert.deepEqual(f.waits, [30000, 30000, 30000]); assert.equal(f.calls, 2);
  assert.equal(f.resets, 0); assert.equal(inspections, 3); assert.equal(f.job.complete, true);
});

test('a verification wait restored without its browser document reconnects slowly instead of waiting forever', async () => {
  const job = { id: 'same-batch', url, ...update(2), recovery: { automatic: true, state: 'verification', attempt: 1, nextRetryAt: new Date(1030000).toISOString() } };
  const f = fixture(job);
  f.provider.booklistVerificationState = async () => ({ available: false, missing: true });
  await f.run(structuredClone(job));
  assert.deepEqual(f.waits, [30000, 300000]);
  assert.equal(f.calls, 1); assert.equal(f.job.complete, true);
});

test('permanent HTTP errors and unsupported record formats do not start retry loops', async () => {
  for (const error of [http(400), http(404), new Error('后续分页中有无法识别的书籍')]) {
    const f = fixture(); f.read = async () => { throw error; };
    await f.run(); assert.equal(f.calls, 1); assert.deepEqual(f.waits, []);
    assert.equal(f.job.recovery.automatic, false); assert.equal(f.job.recovery.state, 'failed');
  }
});

test('persistence failure stops requests rather than retrying without durable progress', async () => {
  const f = fixture(); let failed = false;
  f.persist = async job => {
    if (job.books.length && !failed) { failed = true; throw new Error('disk unavailable'); }
    f.saves.push(structuredClone(job));
  };
  f.read = async options => { await options.onProgress(update(2)); throw http(500); };
  await f.run(); assert.equal(f.calls, 1); assert.deepEqual(f.waits, []);
  assert.match(f.job.error, /保存书单失败/); assert.equal(f.job.recovery.automatic, false);
});
