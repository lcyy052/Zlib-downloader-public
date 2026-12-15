// Read-only recovery checks against local fixtures. No external site or profile.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LibraryProvider } from '../src/provider.js';
import { DownloadQueue } from '../src/queue.js';
import { AccessRecovery } from '../src/access-recovery.js';

const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-access-probe-'));
const provider = new LibraryProvider({ getSettings: () => ({ site: origin, browser: 'chrome' }), dataDir: directory, demo: false, headless: true });
let origin, fileRequests = 0, pageRequests = 0, allowDownloads = false, queue, monitor;
const payload = Buffer.from('%PDF-1.7\nLocal recovery fixture\n%%EOF');
const server = http.createServer((req, res) => {
  if (req.url === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (req.url.startsWith('/dl/')) {
    fileRequests++;
    if (!allowDownloads) return res.end('MUST NOT BE REQUESTED');
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="fixture.pdf"', 'content-length': payload.length });
    return res.end(payload);
  }
  pageRequests++;
  const kind = req.url.split('/').at(-1);
  res.setHeader('content-type', 'text/html; charset=utf-8');
  if (req.url === '/login') return res.end('<title>Login</title><form><input type="password"></form>');
  if (kind === 'denied') return res.end('<title>Just a moment | DiamWall</title><p>无法授权此次访问。此请求无法继续。</p>');
  if (kind === 'verify') return res.end('<title>Just a moment</title><p>Verify you are human</p>');
  if (kind === 'login') { res.writeHead(302, { location: '/login' }); return res.end(); }
  if (kind === 'redirect') { res.writeHead(302, { location: '/book/ready' }); return res.end(); }
  if (kind === 'server-error') res.statusCode = 503;
  const quota = kind === 'unknown' ? '' : kind === 'guest' ? '0/10 每日限额' : kind === 'full' ? '999/999 每日限额' : '400/999 每日限额';
  res.end(`<meta charset="utf-8"><title>Fixture book</title><p>${quota}</p><a class="addDownloadedBook" href="/dl/fixture">PDF</a>`);
});
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  for (const kind of ['denied', 'verify', 'login', 'guest', 'full', 'unknown', 'redirect', 'server-error']) {
    const result = await provider.checkSiteAccess({ url: origin + '/book/' + kind, quotaLimit: 999 });
    assert.equal(result.available, false, kind);
    if (kind === 'verify') assert.equal(result.code, 'SITE_VERIFICATION_REQUIRED');
    if (kind === 'denied') assert.equal(result.code, 'SITE_ACCESS_DENIED');
    if (kind === 'login') assert.equal(result.code, 'LOGIN_REQUIRED');
  }
  const noBaseline = await provider.checkSiteAccess({ url: origin + '/book/ready' });
  assert.equal(noBaseline.available, false);
  assert.equal(noBaseline.baselineCandidate, true);
  assert.deepEqual(noBaseline.quota, { used: 400, limit: 999 });
  assert.equal(provider.canReuseDownloadPage(origin + '/book/ready'), true);
  const ready = await provider.checkSiteAccess({ url: origin + '/book/ready', quotaLimit: 999 });
  assert.equal(ready.available, true, JSON.stringify(ready));
  assert.deepEqual(ready.quota, { used: 400, limit: 999 });
  assert.equal(provider.canReuseDownloadPage(origin + '/book/ready'), true);
  assert.equal(fileRequests, 0);
  assert.ok(pageRequests > 0);
  const stopped = new AbortController(); stopped.abort();
  const requests = pageRequests;
  await assert.rejects(provider.checkSiteAccess({ url: origin + '/book/ready', quotaLimit: 999, signal: stopped.signal }), /已停止/);
  assert.equal(pageRequests, requests);
  console.log('PASS access probes never click download; only a normal page with matching available quota is accepted; verification, denial, guest, full, unknown, redirect, HTTP error and cancellation stay paused');
  queue = new DownloadQueue({ file: path.join(directory, 'queue.json'), directory, provider, delayMs: 0 });
  await queue.init();
  queue.jobs = [{ id: 'recovered', status: 'queued', attempts: 0, book: { title: 'Recovered fixture', format: 'PDF', url: origin + '/book/ready' }, sources: [], downloadRoot: directory }];
  queue.pauseForSiteAccess(queue.jobs[0], Object.assign(new Error('Fixture restriction'), { code: 'SITE_ACCESS_DENIED' }));
  assert.equal(queue.autoPause.quotaLimit, undefined);
  let now = 1000000, checks = 0;
  monitor = new AccessRecovery({ queue, provider, getSettings: () => ({ siteAccessAutoResume: true, siteAccessCheckMinutes: 30 }), now: () => now,
    onEvent: event => { if (event === 'access_recovery_check_started') checks++; } });
  const pagesBefore = pageRequests; allowDownloads = true;
  monitor.tick(); now += 30 * 60000 + 1; monitor.tick(); await monitor.pending; await queue.pumpTask;
  assert.equal(checks, 1); assert.equal(queue.jobs[0].status, 'completed'); assert.equal(queue.paused, false);
  assert.equal(pageRequests, pagesBefore + 1, 'The probe document must supply the first download without another navigation or another check');
  assert.equal(fileRequests, 1); assert.deepEqual(await readFile(path.join(directory, queue.jobs[0].filename)), payload);
  console.log('PASS first successful check establishes a missing baseline and immediately saves the correct file using the same page; no extra interval');
} finally {
  await monitor?.close(); await queue?.close();
  await provider.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
