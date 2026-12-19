import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { LibraryProvider } from '../src/provider.js';
import { DownloadQueue } from '../src/queue.js';
import { QuotaRecovery } from '../src/quota-recovery.js';
import { RequestLimitRecovery } from '../src/request-limit-recovery.js';

const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-quota-browser-'));
const provider = new LibraryProvider({ getSettings: () => ({ site: 'https://quota.fixture', browser: 'chrome', downloadConcurrency: 3 }), dataDir: directory, demo: false, headless: true });
provider.downloadTimeouts = { startTimeoutMs: 5000, idleTimeoutMs: 1000, totalTimeoutMs: 10000 };
const payload = Buffer.from('%PDF-1.7\nfixture\n%%EOF');
let clicks = 0, nativeDownloads = 0;
let probeMode = 'full', probes = 0;
let restored = false, detailReads = 0;
let rateRecovered = false, rateFileRequests = 0;
const server = http.createServer((req, res) => {
  if (req.url === '/file') { res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': payload.length }); res.end(payload); return; }
  if (req.url === '/quota-html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end('<div role="alert">今日下载额度已用完</div>'); return; }
  if (req.url === '/limited') {
    rateFileRequests++;
    if (rateRecovered) { res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': payload.length }); res.end(payload); return; }
    res.writeHead(429, { 'content-type': 'text/plain', 'retry-after': '120' }); res.end('Too many requests'); return;
  }
  res.writeHead(404); res.end();
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
const book = tag => ({ title: 'Quota fixture ' + tag, format: 'PDF', url: 'https://quota.fixture/book/1/' + tag });
const results = [];
try {
  const context = await provider.browser();
  if (process.env.QUOTA_FIXTURE_DEBUG === '1') context.on('request', request => console.log('FIXTURE_REQUEST', new URL(request.url()).pathname));
  context.on('page', page => page.on('download', () => nativeDownloads++));
  await context.route('https://quota.fixture/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/') {
      probes++;
      assert.equal(route.request().headers()['cache-control'], 'no-cache');
      if (probeMode === '503') return route.fulfill({ status: 503, body: 'Unavailable' });
      if (probeMode === 'login') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<title>Login fixture</title><form action="/login"><input type="password"></form><div>0/999 每日限额</div>' });
      if (probeMode === '429') return route.fulfill({ status: 429, body: 'Too many requests' });
      const counter = ['full', 'delayed', 'until-reload', 'reload-limited'].includes(probeMode) ? '999/999' : probeMode === 'missing' ? '' : '0/999';
      if (probeMode === 'until-reload') probeMode = 'available';
      if (probeMode === 'reload-limited') probeMode = '429';
      const update = probeMode === 'delayed' ? '<script>setTimeout(() => document.querySelector("b").textContent = "0/999", 650)</script>'
        : probeMode === 'late-login' ? '<script>setTimeout(() => document.body.insertAdjacentHTML("beforeend", \'<form action="/login"><input type="password"></form>\'), 300)</script>' : '';
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<title>Quota probe fixture</title><div style="display:none"><b>' + counter + '</b><span>每日限额</span></div>' + (probeMode === 'contradictory' ? '<div role="alert">今日下载额度已用完</div>' : '') + update });
    }
    if (url.pathname === '/quota-popup') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<div role="alert">You have reached your daily download limit</div>' });
    if (url.pathname.startsWith('/clicked/')) { clicks++; return route.fulfill({ body: '' }); }
    if (url.pathname.startsWith('/dl/')) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<body><script>location.href=' + JSON.stringify(origin + '/' + url.pathname.split('/').at(-1)) + '</script>' });
    const tag = url.pathname.split('/').at(-1);
    if (tag === 'detail-429') return route.fulfill({ status: 429, headers: { 'retry-after': '3600' }, body: 'Too many requests' });
    const recovery = ['full', 'scheduled'].includes(tag);
    if (recovery) {
      detailReads++;
      if (restored) assert.equal(route.request().headers()['cache-control'], 'no-cache');
    }
    const counter = recovery ? (restored ? '0/999' : '999/999') : '2/3';
    const script = tag === 'inline' ? "fetch('/clicked/inline');setTimeout(()=>document.querySelector('#alert').innerHTML='今日下载额度已用完',100);return false"
      : tag === 'popup' ? "fetch('/clicked/popup');window.open('/quota-popup');return false" : '';
    const destination = ['node-quota', 'chrome-quota'].includes(tag) ? 'quota-html' : ['node-429', 'chrome-429', 'rate-probe'].includes(tag) ? 'limited' : 'file';
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<title>Fixture detail</title><div style="display:none"><b>' + counter + '</b><span>每日限额</span></div><div class="bookDetailsBox"><h1>Fixture</h1></div><div class="description">You have reached your daily download limit</div><div class="alert" style="display:none">今日下载额度已用完</div><div role="alert" id="alert"></div><a class="addDownloadedBook" href="/dl/' + destination + '"' + (script ? ' onclick="' + script + '"' : '') + '>Download</a>' });
  });
  const invoke = tag => provider.download(book(tag), directory, new AbortController().signal, update => { if (process.env.QUOTA_FIXTURE_DEBUG === '1') console.log('FIXTURE_PROGRESS', tag, typeof update === 'string' ? update : update.message); });
  const start = Date.now();
  await assert.rejects(invoke('full'), error => error.code === 'DOWNLOAD_QUOTA_EXHAUSTED' && error.quota.used === 999);
  assert.equal(clicks, 0, 'Full counter must be detected before clicking');
  assert.ok(Date.now() - start < 5000); results.push('999/999 preflight blocks click');

  const pagesBefore = context.pages().length, clicksBefore = clicks;
  for (const mode of ['full', 'available', 'delayed', 'missing', 'contradictory', '503', '429', 'login', 'late-login', 'reload-limited']) {
    probeMode = mode;
    const before = probes;
    const probe = await provider.checkDownloadQuota();
    assert.equal(probe.available, ['available', 'delayed'].includes(mode), mode);
    assert.equal(probes - before, ['full', 'reload-limited'].includes(mode) ? 2 : 1, mode);
    if (mode === 'full') assert.deepEqual(probe.quota, { used: 999, limit: 999 });
    if (mode === 'available') assert.deepEqual(probe.quota, { used: 0, limit: 999 });
    assert.equal(context.pages().length, pagesBefore, 'Probe closes its own page');
  }
  assert.equal(clicks, clicksBefore, 'Recovery probes never click downloads');
  assert.equal(provider.active, 0);
  results.push('fresh probes: full, recovered, delayed, missing, contradictory, 503, 429, login');

  restored = true;
  const manual = await invoke('full');
  assert.equal(detailReads, 2, 'Manual resume must refresh the held full document');
  assert.deepEqual(await readFile(path.join(directory, manual.filename)), payload);
  results.push('manual resume refreshes the retained full book page');

  restored = false;
  const queue = new DownloadQueue({ file: path.join(directory, 'queue.json'), directory, provider, delayMs: 0 });
  let clock = 0;
  const monitor = new QuotaRecovery({ queue, provider, getSettings: () => ({ quotaAutoResume: true, quotaCheckMinutes: 5 }), now: () => clock });
  try {
    await queue.init();
    await queue.add([book('scheduled')]); await queue.pumpTask;
    assert.equal(queue.autoPause?.kind, 'quota');
    monitor.tick(); clock += 300001;
    restored = true; probeMode = 'until-reload';
    const before = probes;
    monitor.tick(); await monitor.pending; await queue.pumpTask;
    assert.equal(probes - before, 2, 'A stale full probe must reload once');
    assert.equal(queue.jobs[0].status, 'completed', queue.jobs[0].message);
    assert.equal(queue.autoPause, null);
    assert.equal(detailReads, 4, 'Scheduled resume must also refresh the old book document');
    assert.deepEqual(await readFile(path.join(directory, queue.jobs[0].filename)), payload);
    results.push('scheduled check refreshes stale homepage and resumes the same book without user action');
  } finally { await monitor.close(); await queue.close(); }

  const saved = await invoke('available');
  assert.deepEqual(await readFile(path.join(directory, saved.filename)), payload);
  results.push('available counter ignores hidden alert and description');

  for (const tag of ['inline', 'popup', 'node-quota']) {
    const started = Date.now();
    await assert.rejects(invoke(tag), error => error.code === 'DOWNLOAD_QUOTA_EXHAUSTED');
    assert.ok(Date.now() - started < 4500, tag + ' must be detected without waiting for start timeout');
    results.push(tag + ' quota detected');
  }
  let start429 = Date.now();
  await assert.rejects(invoke('node-429'), error => error.code === 'DOWNLOAD_REQUEST_LIMITED' && Date.parse(error.retryAt) >= start429+120000);
  start429 = Date.now();
  await assert.rejects(invoke('detail-429'), error => error.code === 'DOWNLOAD_REQUEST_LIMITED' && Date.parse(error.retryAt) >= start429+3600000);
  results.push('Node 429 distinct from daily quota');
  const transfer = provider.transferHttp;
  provider.transferHttp = async () => { throw Object.assign(new Error('Fixture unavailable direct path'), { code: 'ECONNREFUSED' }); };
  await assert.rejects(invoke('chrome-quota'), error => error.code === 'DOWNLOAD_QUOTA_EXHAUSTED');
  start429 = Date.now();
  await assert.rejects(invoke('chrome-429'), error => error.code === 'DOWNLOAD_REQUEST_LIMITED' && Date.parse(error.retryAt) >= start429+120000);
  provider.transferHttp = transfer;
  results.push('Chrome HTML quota and 429 detected');
  let rateClock = Date.now();
  const rateQueue = new DownloadQueue({ file: path.join(directory, 'rate-queue.json'), directory, provider, concurrency: 3, delayMs: 0, now: () => rateClock });
  const rateMonitor = new RequestLimitRecovery({ queue: rateQueue, provider, now: () => rateClock });
  try {
    await rateQueue.init(); await rateQueue.add([book('rate-probe')]); await rateQueue.pumpTask;
    assert.equal(rateQueue.autoPause.kind, 'request-limit');
    assert.ok(Date.parse(rateQueue.autoPause.nextRetryAt) >= rateClock+120000);
    await rateQueue.add([book('after-429')]);
    const before = rateFileRequests; rateMonitor.tick(); await rateMonitor.pending;
    assert.equal(rateFileRequests, before, 'Waiting must not issue file requests');
    rateClock = Date.parse(rateQueue.autoPause.nextRetryAt);
    rateRecovered = true; rateMonitor.tick(); await rateMonitor.pending; await rateQueue.pumpTask;
    assert.equal(rateQueue.autoPause, null);
    assert.ok(rateQueue.jobs.every(job => job.status === 'completed'));
    assert.equal(rateFileRequests, before+1);
    for (const job of rateQueue.jobs) assert.deepEqual(await readFile(path.join(directory, job.filename)), payload);
    results.push('queue-wide 429 cooldown respects server deadline and automatically downloads the first file before the rest');
  } finally { await rateMonitor.close(); await rateQueue.close(); }
  assert.equal((await readdir(directory)).some(name => name.endsWith('.part')), false);
  assert.equal(nativeDownloads, 0);
  console.log(JSON.stringify({ result: 'PASS', cases: results, nativeDownloads, productionRequests: 0 }));
} finally {
  await provider.close();
  await new Promise(resolve => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
