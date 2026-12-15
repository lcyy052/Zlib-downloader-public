import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DownloadQueue } from '../src/queue.js';
import { AccessRecovery, accessRecoverySettings } from '../src/access-recovery.js';

test('access recovery defaults on, preserves an explicit opt-out and bounds intervals', () => {
  assert.deepEqual(accessRecoverySettings(), { siteAccessAutoResume: true, siteAccessCheckMinutes: 30 });
  assert.deepEqual(accessRecoverySettings({ siteAccessAutoResume: false, siteAccessCheckMinutes: 60 }), { siteAccessAutoResume: false, siteAccessCheckMinutes: 60 });
  assert.deepEqual(accessRecoverySettings({ siteAccessCheckMinutes: 60 }), { siteAccessAutoResume: true, siteAccessCheckMinutes: 60 });
  assert.equal(accessRecoverySettings({ siteAccessAutoResume: true, siteAccessCheckMinutes: 60 }).siteAccessCheckMinutes, 60);
  for (const minutes of [0, 4, 1441, 5.5, '30']) assert.throws(() => accessRecoverySettings({ siteAccessCheckMinutes: minutes }));
  assert.throws(() => accessRecoverySettings({ siteAccessAutoResume: 1 }));
});

async function setup(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-access-recovery-'));
  let clock = 1000000, checks = 0, downloads = 0;
  const settings = { siteAccessAutoResume: true, siteAccessCheckMinutes: 30 };
  const provider = { active: 0, lastKnownQuotaLimit: 999, checkSiteAccess: async () => { checks++; return { available: false, message: 'Still restricted' }; }, download: async () => { downloads++; return { filename: 'fixture.pdf', bytes: 42 }; } };
  const events = [];
  const queue = new DownloadQueue({ file: path.join(directory, 'queue.json'), directory, provider, delayMs: 0, onEvent: (event, details) => events.push({ event, ...details }) });
  await queue.init();
  queue.jobs = ['active', 'paused', 'active'].map((state, id) => ({ id: String(id), status: 'queued', attempts: 0, book: { title: 'Fixture ' + id, url: 'https://fixture.example/book/' + id }, sources: [{ id: String(id), title: 'Fixture list', state }], downloadRoot: directory }));
  queue.pauseForSiteAccess(queue.jobs[0], Object.assign(new Error('Website restricted'), { code: 'SITE_ACCESS_DENIED' }));
  const monitor = new AccessRecovery({ queue, provider, getSettings: () => settings, now: () => clock, onEvent: (event, details) => events.push({ event, ...details }) });
  t.after(async () => { await monitor.close(); await queue.close(); await rm(directory, { recursive: true, force: true }); });
  return { queue, provider, settings, monitor, events, get checks() { return checks; }, get downloads() { return downloads; }, advance(ms) { clock += ms; }, async due() { clock += settings.siteAccessCheckMinutes * 60000 + 1; monitor.tick(); await monitor.pending; } };
}

test('waits the configured interval, requires positive evidence, and resumes active lists only', async t => {
  const f = await setup(t); f.monitor.tick();
  assert.equal(f.checks, 0); assert.ok(f.monitor.snapshot().nextCheckAt);
  await f.due(); assert.equal(f.checks, 1); assert.equal(f.downloads, 0); assert.equal(f.queue.paused, true);
  f.provider.checkSiteAccess = async () => ({ available: true, quota: { used: 400, limit: 999 } });
  await f.due(); await f.queue.pumpTask;
  assert.equal(f.queue.paused, false); assert.equal(f.downloads, 2);
  assert.deepEqual(f.queue.jobs.map(job => job.status), ['completed', 'queued', 'completed']);
});

test('changing the interval re-arms from now rather than retaining the previous deadline', async t => {
  const f = await setup(t); f.monitor.tick();
  const old = f.monitor.snapshot().nextCheckAt;
  f.advance(10 * 60000); f.settings.siteAccessCheckMinutes = 60; f.monitor.configure();
  assert.ok(Date.parse(f.monitor.snapshot().nextCheckAt) > Date.parse(old));
  f.advance(25 * 60000); f.monitor.tick(); assert.equal(f.checks, 0);
  await f.due(); assert.equal(f.checks, 1);
});

test('unknown, full and changed guest allowance or missing baseline never resume', async t => {
  const f = await setup(t); f.monitor.tick();
  for (const quota of [null, { used: 0, limit: 10 }, { used: 999, limit: 999 }, { used: -1, limit: 999 }]) {
    f.provider.checkSiteAccess = async () => ({ available: true, quota });
    await f.due(); assert.equal(f.downloads, 0); assert.equal(f.queue.paused, true);
  }
  delete f.queue.autoPause.quotaLimit;
  f.provider.checkSiteAccess = async () => ({ available: true, quota: { used: 0, limit: 999 } });
  await f.due(); assert.equal(f.downloads, 0); assert.equal(f.queue.paused, true);
});

test('manual pause, disabled recovery, quota holds, busy browser and storage warnings win', async t => {
  const f = await setup(t); f.settings.siteAccessAutoResume = false; f.monitor.tick(); await f.due(); assert.equal(f.checks, 0);
  f.settings.siteAccessAutoResume = true; f.provider.active = 1; f.monitor.tick(); await f.due(); assert.equal(f.checks, 0);
  f.provider.active = 0; f.queue.lastError = 'Saving failed'; f.monitor.tick(); await f.due(); assert.equal(f.checks, 0);
  f.queue.lastError = f.queue.autoPause.message; f.queue.autoPause.kind = 'quota'; f.monitor.tick(); await f.due(); assert.equal(f.checks, 0);
  f.queue.autoPause.kind = 'site-access'; await f.queue.action('pause'); f.monitor.tick(); await f.due(); assert.equal(f.checks, 0);
});

test('manual pause during a probe prevents resuming and probes never overlap', async t => {
  const f = await setup(t); let release, calls = 0;
  f.provider.checkSiteAccess = () => { calls++; return new Promise(resolve => { release = resolve; }); };
  f.monitor.tick(); const pending = f.due(); await new Promise(resolve => setImmediate(resolve));
  f.monitor.tick(); assert.equal(calls, 1);
  await f.queue.action('pause'); release({ available: true, quota: { used: 0, limit: 999 } });
  await pending; assert.equal(f.downloads, 0); assert.equal(f.queue.paused, true);
});

for (const code of ['SITE_VERIFICATION_REQUIRED', 'LOGIN_REQUIRED']) {
  test(`${code} stops periodic checks, persists the hold and requires manual action`, async t => {
    const f = await setup(t); let checks = 0;
    f.provider.checkSiteAccess = async () => { checks++; return { available: false, code, message: 'Manual action required' }; };
    f.monitor.tick(); await f.due(); await f.due();
    assert.equal(checks, 1); assert.equal(f.queue.autoPause.code, code); assert.equal(f.monitor.snapshot().nextCheckAt, null);
    const restarted = new DownloadQueue({ file: f.queue.file, directory: f.queue.directory, provider: f.provider });
    await restarted.init(); assert.equal(restarted.autoPause.code, code); await restarted.close();
    assert.equal(f.downloads, 0);
  });
}

test('configuration changes and shutdown invalidate an in-flight successful result', async t => {
  const f = await setup(t);
  for (const mode of ['configure', 'disable', 'close']) {
    f.settings.siteAccessAutoResume = true; f.monitor.configure();
    let release; f.provider.checkSiteAccess = () => new Promise(resolve => { release = resolve; });
    const pending = f.due(); await new Promise(resolve => setImmediate(resolve));
    if (mode === 'configure') f.monitor.configure();
    if (mode === 'disable') { f.settings.siteAccessAutoResume = false; f.monitor.configure(); }
    const closing = mode === 'close' ? f.monitor.close() : null;
    release({ available: true, quota: { used: 0, limit: 999 } });
    await pending; await closing; assert.equal(f.downloads, 0); assert.equal(f.queue.paused, true);
  }
});

test('cancelling the probed book prevents that stale result from resuming other lists', async t => {
  const f = await setup(t); let release;
  f.provider.checkSiteAccess = () => new Promise(resolve => { release = resolve; });
  f.monitor.tick(); const pending = f.due(); await new Promise(resolve => setImmediate(resolve));
  await f.queue.action('cancel', '0'); release({ available: true, quota: { used: 0, limit: 999 } });
  await pending; assert.equal(f.downloads, 0); assert.equal(f.queue.paused, true);
  assert.equal(f.queue.jobs[0].status, 'cancelled');
});

test('legacy holds persist a fresh baseline and resume in the very first successful check', async t => {
  const f = await setup(t); delete f.queue.autoPause.quotaLimit;
  let checks = 0, savedBaseline = false;
  const establish = f.queue.establishSiteAccessBaseline.bind(f.queue);
  f.queue.establishSiteAccessBaseline = async (...args) => {
    const reason = await establish(...args);
    const metadata = JSON.parse(await readFile(f.queue.file + '.state.json', 'utf8'));
    assert.equal(metadata.autoPause.quotaLimit, 999); assert.equal(metadata.autoPause.baselineSource, 'fresh-page');
    savedBaseline = true; return reason;
  };
  f.provider.checkSiteAccess = async () => { checks++; return { available: false, baselineCandidate: true, quota: { used: 400, limit: 999 } }; };
  f.monitor.tick();
  await f.due(); await f.queue.pumpTask;
  assert.equal(checks, 1); assert.equal(savedBaseline, true); assert.equal(f.downloads, 2);
  assert.equal(f.queue.autoPause, null); assert.equal(f.monitor.state.nextCheckAt, null);
  assert.ok(f.events.some(e => e.event === 'access_recovery_baseline_established'));
  assert.ok(f.events.some(e => e.event === 'queue_resumed' && e.source === 'access-recovery'));
  assert.ok(f.events.some(e => e.outcome === 'resumed'));
});

for (const mode of ['manual-pause', 'disable']) {
  test(`${mode} while saving the new baseline still prevents immediate recovery`, async t => {
    const f = await setup(t); delete f.queue.autoPause.quotaLimit;
    const establish = f.queue.establishSiteAccessBaseline.bind(f.queue);
    f.queue.establishSiteAccessBaseline = async (...args) => {
      const reason = await establish(...args);
      if (mode === 'manual-pause') await f.queue.action('pause');
      else { f.settings.siteAccessAutoResume = false; f.monitor.configure(); }
      return reason;
    };
    f.provider.checkSiteAccess = async () => ({ available: false, baselineCandidate: true, quota: { used: 400, limit: 999 } });
    f.monitor.tick(); await f.due();
    assert.equal(f.downloads, 0); assert.equal(f.queue.paused, true);
    assert.ok(!f.events.some(e => e.event === 'queue_resumed'));
  });
}

test('manual resume is recorded separately from automatic recovery', async t => {
  const f = await setup(t); await f.queue.action('resume'); await f.queue.pumpTask;
  assert.ok(f.events.some(e => e.event === 'queue_resumed' && e.source === 'manual'));
  assert.ok(!f.events.some(e => e.source === 'access-recovery'));
});
