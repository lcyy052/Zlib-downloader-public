// Local HTTP fixtures and a disposable Chrome profile; no real site or quota use.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LibraryProvider } from '../src/provider.js';
import { DownloadQueue } from '../src/queue.js';

const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-access-'));
const provider = new LibraryProvider({ getSettings: () => ({ browser: 'chrome' }), dataDir: directory, demo: false, headless: true });
let detailRequests = 0, fileRequests = 0;
const firewall = '<title>307 Temporary Redirect</title><h1>307 Temporary Redirect</h1><hr>DiamWall';
const recoveredPayload = Buffer.from('%PDF-1.7\nLocal recovered download\n%%EOF');
const server = http.createServer((req, res) => {
  if (req.url === '/favicon.ico') { res.writeHead(204); return res.end(); }
  if (req.url === '/dl/recovered') {
    fileRequests++;
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="recovered.pdf"', 'content-length': recoveredPayload.length });
    return res.end(recoveredPayload);
  }
  res.setHeader('content-type', 'text/html');
  if (req.url.startsWith('/dl/')) { fileRequests++; return res.end(firewall); }
  detailRequests++;
  if (req.url === '/book/loop') { res.writeHead(307, { location: '/book/loop' }); return res.end(firewall); }
  if (req.url === '/book/late') return res.end('<title>Book</title><body>Loading<script>setTimeout(()=>{document.title="307 Temporary Redirect";document.body.innerHTML="307 Temporary Redirect DiamWall"},100)</script>');
  if (req.url === '/book/click') return res.end('<title>Book</title><a class="addDownloadedBook" href="/dl/blocked">PDF, 1 MB</a>');
  return res.end(firewall);
});
let queue;
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  queue = new DownloadQueue({ file: path.join(directory, 'queue.json'), directory, provider, delayMs: 0 });
  await queue.init();
  await queue.add([1, 2, 3].map(id => ({ title: `Fixture ${id}`, url: `${origin}/book/${id}`, format: 'PDF' })));
  await queue.pumpTask;
  assert.equal(detailRequests, 1);
  assert.equal(fileRequests, 0);
  assert.equal(queue.autoPause?.kind, 'site-access');
  assert.ok(queue.jobs.every(job => job.status === 'queued'));
  assert.equal(provider.recoveryPage.isClosed(), false);
  assert.match(await provider.recoveryPage.title(), /307/);
  console.log('PASS firewall page retains evidence and pauses all later books without file requests');
  // Simulate the user returning a local fixture to its normal detail document.
  // No real challenge is accessed or solved by this test.
  const recovered = provider.recoveryPage;
  await recovered.evaluate(() => history.replaceState(null, '', '?dsource=recommend'));
  await recovered.setContent('<title>Recovered book</title><a class="addDownloadedBook" href="/dl/recovered">PDF</a>');
  const beforeRecovery = detailRequests;
  await queue.action('resume'); await queue.pumpTask;
  assert.equal(queue.jobs[0].status, 'completed');
  assert.deepEqual(await readFile(path.join(directory, queue.jobs[0].filename)), recoveredPayload);
  assert.equal(detailRequests, beforeRecovery + 1, 'The recovered book must not reload; the different next book must navigate normally');
  assert.ok(queue.jobs.slice(1).every(job => job.status === 'queued'));
  assert.equal(queue.autoPause.kind, 'site-access');
  console.log('PASS manual recovery reuses the correct document without reload, saves real bytes, and does not reuse it for another book');
  for (const kind of ['loop', 'late', 'click']) {
    await assert.rejects(provider.download({ title: `Fixture ${kind}`, url: `${origin}/book/${kind}`, format: 'PDF' }, directory, new AbortController().signal, () => {}), error => error.code === 'SITE_ACCESS_DENIED' && error.needsUser);
    assert.equal(provider.recoveryPage.isClosed(), false);
    console.log(`PASS ${kind}: site access error preserved for manual handling`);
  }
  assert.equal(fileRequests, 2, 'Only recovered and explicit-click fixtures reach local file endpoints');
} finally {
  await queue?.close();
  await provider.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  await rm(directory, { recursive: true, force: true });
}
