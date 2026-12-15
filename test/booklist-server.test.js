import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import os from 'node:os';

test('server restores automatic booklist recovery across restart and preserves explicit manual stop', { timeout: 30000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'zlib-booklist-server-'));
  let child, origin;
  const url = 'https://zh.z-library.sk/booklist/1/hash/list.html';
  const file = path.join(directory, '.data', 'demo', 'website-booklist.json');
  const post = (endpoint, body) => fetch(origin + '/api/' + endpoint, { method: 'POST', headers: { 'content-type': 'application/json', 'x-local-client': '1' }, body: JSON.stringify(body) });
  const state = async () => (await (await fetch(origin + '/api/state')).json()).websiteBooklist;
  async function waitFor(predicate) {
    for (let i = 0; i < 100; i++) { const value = await state(); if (predicate(value)) return value; await delay(30); }
    throw new Error('Timed out waiting for booklist state');
  }
  async function start() {
    child = spawn(process.execPath, [path.join(directory, 'src', 'server.js'), '--demo'], { env: { ...process.env, PORT: '59210', OPEN_BROWSER: '0' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', errors = '';
    child.stderr.on('data', chunk => { errors += chunk; });
    const ready = new Promise((resolve, reject) => {
      child.stdout.on('data', chunk => { output += chunk; const match = output.match(/http:\/\/127\.0\.0\.1:\d+/); if (match) { origin = match[0]; resolve(); } });
      child.once('exit', () => reject(new Error('Fixture server exited: ' + errors)));
    });
    await ready;
  }
  async function stop() {
    if (!child || child.exitCode !== null) return;
    const exited = once(child, 'exit');
    await post('shutdown', {}); await exited; child = null;
  }
  try {
    await cp(new URL('../src/', import.meta.url), path.join(directory, 'src'), { recursive: true });
    await writeFile(path.join(directory, 'package.json'), '{"type":"module"}');
    // Exercise the real HTTP server and disk persistence without external traffic.
    await writeFile(path.join(directory, 'src', 'provider.js'), `
      export class LibraryProvider {
        constructor() {} sessionStatus() { return {}; } async close() {}
        async importBooklist(url, { resume, onProgress }) {
          const book = n => ({ id: '/book/'+n+'/hash', url: new URL('/book/'+n+'/hash', url).href, title: 'Book '+n });
          if (resume) {
            if (resume.books.length !== 2 || resume.checkpoint.cursor.page !== 3) throw Error('Wrong saved checkpoint');
            return { title: resume.title, books: [...resume.books, book(3)], pages: 3, checkpoint: null };
          }
          await onProgress({ title: 'Fixture list', books: [book(1), book(2)], pages: 2, checkpoint: { url, cursor: { url: new URL('/papi/booklist/1/get-books/3', url).href, method: 'GET', page: 3 }, retryAt: new Date(Date.now()+60000).toISOString() } });
          throw Error('HTTP 429 fixture');
        }
      }
    `);
    await start();
    const firstSettings = (await (await fetch(origin + '/api/state')).json()).settings;
    assert.equal(firstSettings.quotaAutoResume, true);
    assert.equal(firstSettings.siteAccessAutoResume, true);
    assert.equal(firstSettings.quotaCheckMinutes, 30);
    assert.equal(firstSettings.siteAccessCheckMinutes, 30);
    assert.equal((await post('quota-recovery', { quotaAutoResume: false, quotaCheckMinutes: 60 })).status, 200);
    assert.equal((await post('access-recovery', { siteAccessAutoResume: false, siteAccessCheckMinutes: 90 })).status, 200);
    assert.equal((await post('booklist/import', { url })).status, 200);
    const saved = await waitFor(job => job?.recovery?.state === 'waiting');
    assert.equal(saved.running, true);
    assert.equal(saved.books.length, 2);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).checkpoint.cursor.page, 3);
    for (const [endpoint, input] of [['booklist/import-resume', { booklistId: saved.id }], ['booklist/import', { url: url.replace('/1/', '/2/') }]]) assert.equal((await post(endpoint, input)).status, 400);
    await stop(); await start();
    const restoredSettings = (await (await fetch(origin + '/api/state')).json()).settings;
    assert.equal(restoredSettings.quotaAutoResume, false);
    assert.equal(restoredSettings.siteAccessAutoResume, false);
    assert.equal(restoredSettings.quotaCheckMinutes, 60);
    assert.equal(restoredSettings.siteAccessCheckMinutes, 90);
    assert.equal((await state()).id, saved.id);
    assert.equal((await post('booklist/import-resume', { booklistId: saved.id })).status, 400);
    await stop();
    saved.checkpoint.retryAt = new Date(0).toISOString();
    saved.recovery.nextRetryAt = new Date(0).toISOString();
    await writeFile(file, JSON.stringify(saved));
    await start();
    assert.equal((await post('booklist/import-resume', { booklistId: 'stale' })).status, 400);
    const finished = await waitFor(job => job.complete && !job.running);
    assert.equal(finished.id, saved.id); assert.equal(finished.createdAt, saved.createdAt);
    assert.equal(finished.books.length, 3); assert.equal(finished.checkpoint, null);
    assert.equal(finished.error, '');
    assert.equal(JSON.parse(await readFile(file, 'utf8')).books.length, 3);
    assert.equal((await post('booklist/import', { url: url.replace('/1/', '/2/') })).status, 200);
    await waitFor(job => job.recovery?.state === 'waiting');
    assert.equal((await post('booklist/import-stop', {})).status, 200);
    const manuallyStopped = await waitFor(job => !job.running);
    assert.equal(manuallyStopped.recovery.automatic, false);
    await stop(); await start();
    assert.equal((await state()).running, false);
    assert.equal((await state()).recovery.state, 'stopped');
  } finally {
    await stop().catch(() => { child?.kill(); });
    assert.ok(path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(directory).startsWith('zlib-booklist-server-'));
    await rm(directory, { recursive: true, force: true });
  }
});
