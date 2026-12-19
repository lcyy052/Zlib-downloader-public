import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { DownloadQueue } from '../src/queue.js';
import { RequestLimitRecovery, requestLimitPlan } from '../src/request-limit-recovery.js';
import { downloadHttpError, downloadRetryAt } from '../src/download-errors.js';

const until = async predicate => {
  for (let i = 0; i < 200; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw Error('Fixture timed out');
};
async function setup(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-request-limit-'));
  let now = 1000000, downloads = 0;
  const provider = { active: 0, download: async () => { downloads++; return { filename: 'fixture.pdf', bytes: 42 }; } };
  const q = new DownloadQueue({ file: path.join(directory, 'queue.json'), directory, provider, concurrency: 3, delayMs: 0, retryDelays: [], now: () => now });
  await q.init();
  q.jobs = ['active', 'active', 'active', 'paused'].map((state, i) => ({
    id: String(i), book: { title: 'Fixture '+i, url: 'https://fixture.example/book/'+i }, status: 'queued', attempts: 0,
    downloadRoot: directory, sources: [{ id: 'list-'+i, title: 'Fixture list '+i, state }],
  }));
  q.pauseForDownloadLimit(q.jobs[0], downloadHttpError(429));
  await q.save();
  const monitor = new RequestLimitRecovery({ queue: q, provider, now: () => now });
  const instances = [q], monitors = [monitor];
  t.after(async () => { for (const m of monitors) await m.close(); for (const queue of instances) await queue.close(); await rm(directory, { recursive: true, force: true }); });
  return { q, provider, monitor, get now() { return now; }, get downloads() { return downloads; },
    advance(ms) { now += ms; }, async due(queue = q, m = monitor) {
      now = Math.max(now, Date.parse(queue.autoPause.nextRetryAt)); m.tick(); await m.pending; await queue.pumpTask;
    }, async restart() {
      const fresh = new DownloadQueue({ file: q.file, directory, provider, concurrency: 3, delayMs: 0, retryDelays: [], now: () => now });
      await fresh.init(); const m = new RequestLimitRecovery({ queue: fresh, provider, now: () => now });
      instances.push(fresh); monitors.push(m); return { fresh, m };
    },
  };
}

test('Retry-After accepts seconds and HTTP dates, rejecting malformed or overflowing input', () => {
  const now = Date.UTC(2026, 0, 1);
  assert.equal(Date.parse(downloadRetryAt('3600', now)), now+3600000);
  assert.equal(Date.parse(downloadRetryAt(new Date(now+7200000).toUTCString(), now)), now+7200000);
  assert.equal(Date.parse(downloadRetryAt(new Date(now-1000).toUTCString(), now)), now);
  for (const value of ['', null, 'NaN', '-1', '2.5', '9'.repeat(100)]) assert.equal(downloadRetryAt(value, now), null);
});

test('one queue cooldown backs off across failed probes and never shortens a server deadline', () => {
  let previous, now = 1000000;
  for (const minutes of [1, 2, 5, 15, 30, 30]) {
    const plan = requestLimitPlan({}, previous, now);
    assert.equal(Date.parse(plan.nextRetryAt)-now, minutes*60000);
    now = Date.parse(plan.nextRetryAt);
    previous = { ...plan, probing: true };
  }
  const longer = requestLimitPlan({ retryAt: new Date(now+3600000).toISOString() }, previous, now);
  assert.equal(Date.parse(longer.nextRetryAt), now+3600000);
  assert.equal(requestLimitPlan({}, longer, now).attempt, longer.attempt, 'Parallel responses share one waiting attempt');
});

test('429 recovery waits without requests, resumes one file first and preserves paused lists', async t => {
  const f = await setup(t), { q, provider, monitor } = f, calls = [];
  let release;
  provider.download = async (book, dir, signal, progress, options) => {
    calls.push({ url: book.url, probe: options.resumeProbe });
    if (calls.length === 1) await new Promise(resolve => { release = resolve; });
    return { filename: 'fixture.pdf', bytes: 42 };
  };
  monitor.tick(); assert.equal(calls.length, 0);
  f.advance(59999); monitor.tick(); assert.equal(calls.length, 0);
  f.advance(1); monitor.tick(); await monitor.pending; await until(() => calls.length === 1);
  assert.equal(q.controllers.size, 1);
  assert.equal(q.autoPause.probing, true);
  assert.equal(calls[0].probe, true);
  release(); await q.pumpTask;
  assert.equal(calls.length, 3);
  assert.ok(calls.slice(1).every(c => !c.probe));
  assert.equal(q.autoPause, null);
  assert.equal(q.jobs[3].status, 'queued');
  assert.equal(q.jobs[3].sources[0].state, 'paused');
});

test('repeated download 429 increases the persisted queue cooldown, respecting Retry-After', async t => {
  const f = await setup(t), { q, provider } = f;
  provider.download = async () => { throw downloadHttpError(429); };
  for (const minutes of [2, 5, 15, 30, 30]) {
    await f.due();
    assert.equal(q.paused, true);
    assert.equal(Date.parse(q.autoPause.nextRetryAt)-f.now, minutes*60000);
    assert.equal(JSON.parse(await readFile(q.file+'.state.json', 'utf8')).autoPause.attempt, q.autoPause.attempt);
  }
  provider.download = async () => { throw downloadHttpError(429, { retryAfter: '7200', now: f.now }); };
  await f.due(); assert.equal(Date.parse(q.autoPause.nextRetryAt)-f.now, 7200000);
});

test('reusing a local file or failing one book cannot reopen parallel downloads', async t => {
  const f = await setup(t), { q, provider } = f;
  const calls = [];
  provider.download = async (book, dir, signal, progress, options) => {
    assert.equal(q.controllers.size, 1);
    assert.equal(options.resumeProbe, true);
    calls.push(book.url);
    if (calls.length === 1) return { filename: 'existing.pdf', bytes: 42, reused: true };
    if (calls.length === 2) throw Error('Fixture unavailable book');
    return { filename: 'downloaded.pdf', bytes: 42 };
  };
  await f.due();
  assert.equal(calls.length, 3); assert.equal(q.autoPause, null);
  assert.deepEqual(q.jobs.map(j => j.status), ['completed', 'failed', 'completed', 'queued']);
});

test('manual pause and restart preserve a hold and never allow early manual retries', async t => {
  const f = await setup(t), { q, monitor } = f;
  await assert.rejects(q.action('resume'), /等待/);
  await q.action('pause');
  f.advance(3600000); monitor.tick(); await monitor.pending;
  assert.equal(f.downloads, 0);
  const { fresh, m } = await f.restart(); m.tick(); await m.pending;
  assert.equal(fresh.autoPause.manual, true); assert.equal(f.downloads, 0);
  await fresh.action('resume'); await fresh.pumpTask;
  assert.equal(f.downloads, 3);
});

test('restart preserves a waiting deadline and rearms an interrupted probe before any request', async t => {
  const f = await setup(t), { q } = f;
  q.autoPause.nextRetryAt = new Date(f.now+7200000).toISOString(); await q.save();
  const { fresh, m } = await f.restart(); m.tick(); await m.pending;
  assert.equal(f.downloads, 0); assert.equal(fresh.autoPause.nextRetryAt, q.autoPause.nextRetryAt);
  fresh.autoPause.probing = true; fresh.autoPause.nextRetryAt = new Date(f.now-1000).toISOString(); await fresh.save();
  const again = await f.restart(); again.m.tick(); await again.m.pending;
  assert.equal(again.fresh.autoPause.probing, false);
  assert.equal(Date.parse(again.fresh.autoPause.nextRetryAt), f.now+60000);
  assert.equal(f.downloads, 0);
  await f.due(again.fresh, again.m); assert.equal(f.downloads, 3);
});

test('manual pause while the probe intent is being saved wins over automatic recovery', async t => {
  const f = await setup(t), { q, monitor } = f;
  let release, intercepted = false; const save = q.save.bind(q);
  q.save = async () => {
    if (!intercepted && q.autoPause?.probing) { intercepted = true; await new Promise(resolve => { release = resolve; }); }
    return save();
  };
  f.advance(60000); monitor.tick(); await until(() => !!release);
  await q.action('pause'); release(); await monitor.pending; await q.pumpTask;
  assert.equal(q.paused, true); assert.equal(q.autoPause.manual, true); assert.equal(f.downloads, 0);
});

test('storage failures, verification, quota holds and busy browsers block 429 recovery', async t => {
  const f = await setup(t), { q, provider, monitor } = f;
  f.advance(60000);
  provider.active = 1; monitor.tick(); assert.equal(f.downloads, 0);
  provider.active = 0; q.lastError = 'Fixture storage failure'; monitor.tick(); assert.equal(f.downloads, 0);
  q.lastError = q.autoPause.message; q.recovery = { message: 'Storage recovery warning' }; monitor.tick(); assert.equal(f.downloads, 0); q.recovery = null;
  provider.download = async () => { throw Object.assign(Error('Fixture verification'), { code: 'SITE_VERIFICATION_REQUIRED', needsUser: true }); };
  await f.due(); assert.equal(q.autoPause.kind, 'site-access'); monitor.tick(); assert.equal(q.paused, true);
  q.autoPause = { kind: 'quota', message: 'Fixture full quota' }; q.lastError = q.autoPause.message;
  monitor.tick(); assert.equal(q.paused, true);
});

test('a failed checkpoint write cannot start the one-file probe', async t => {
  const f = await setup(t), { q, monitor } = f;
  q.save = async () => { q.lastError = '任务记录保存失败：fixture'; throw Error(q.lastError); };
  f.advance(60000); monitor.tick(); await monitor.pending;
  assert.equal(q.paused, true); assert.equal(f.downloads, 0);
  monitor.tick(); await monitor.pending; assert.equal(f.downloads, 0);
});

test('shutdown while the probe intent is being saved never starts a request', async t => {
  const f = await setup(t), { q, monitor } = f;
  let release; const save = q.save.bind(q);
  q.save = async () => { await new Promise(resolve => { release = resolve; }); return save(); };
  f.advance(60000); monitor.tick(); await until(() => !!release);
  const closing = monitor.close(); release(); await closing;
  assert.equal(f.downloads, 0); assert.equal(q.paused, true);
});

test('an older manually held 429 without a deadline can be continued after a fresh cooldown', async t => {
  const f = await setup(t), { q } = f;
  q.autoPause.manual = true; delete q.autoPause.nextRetryAt; await q.save();
  await assert.rejects(q.action('resume'), /等待/);
  assert.equal(Date.parse(q.autoPause.nextRetryAt), f.now+60000);
  assert.equal(q.autoPause.manual, true);
  f.advance(60000); await q.action('resume'); await q.pumpTask;
  assert.equal(f.downloads, 3);
});
