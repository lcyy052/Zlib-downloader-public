import test from 'node:test';
import assert from 'node:assert/strict';
import { importBooklistPages } from '../src/booklist-import.js';
import { extractBooksDom } from '../src/book-extract.js';
import { fetchBooklistApiPage } from '../src/booklist-pagination.js';

const site = 'https://fixture.example';
const url = `${site}/booklist/1/hash/list.html`;
const book = id => ({ id: `/book/${id}/hash`, url: `${site}/book/${id}/hash`, title: `Book ${id}` });
const json = (current, total = 3) => JSON.stringify({ books: [book(current)], pagination: { current, next: current < total ? current + 1 : null, total_pages: total, total_items: total } });

function fixture(responses) {
  const requests = [], waits = [], navigations = [], events = new Map();
  let closed = false, paginationHandler;
  const page = {
    isClosed: () => closed,
    close: async () => { closed = true; },
    url: () => url,
    title: async () => 'Fixture',
    goto: async target => { navigations.push(target); return { status: () => 200 }; },
    on: (name, handler) => events.set(name, handler),
    off: name => events.delete(name),
    route: async (_pattern, handler) => { paginationHandler = handler; }, unroute: async () => { paginationHandler = null; }, waitForFunction: async () => {},
    locator: selector => ({ first() { return this; }, waitFor: async () => {}, count: async () => 1, isVisible: async () => requests.length === 0, textContent: async () => 'Fixture', click: async () => {} }),
    waitForResponse: async () => {
      let requestUrl = `${site}/papi/booklist/1/get-books/2`;
      const request = { url: () => requestUrl, method: () => 'GET', postData: () => null, headers: () => ({ accept: 'application/json', cookie: 'private' }) };
      await paginationHandler?.({ request: () => request, fallback: async options => { requestUrl = options?.url || requestUrl; } });
      const data = receive(Number(new URL(requestUrl).pathname.split('/').at(-1)));
      return { status: () => data.status, headers: () => ({ 'retry-after': data.retryAfter }), text: async () => data.text, url: () => requestUrl, request: () => request };
    },
    evaluate: async (fn, args) => {
      if (fn === extractBooksDom) return { books: [book(1)] };
      if (fn === fetchBooklistApiPage) return receive(args.page);
      return { count: 1, visible: true };
    },
  };
  function receive(number) {
    requests.push(number);
    const result = responses.shift();
    if (!result) throw new Error('Unexpected request');
    return { status: 200, ...result };
  }
  const provider = {
    active: 0, browser: async () => ({}), operationPage: async () => page,
    getSettings: () => ({ booklistPageSeconds: 4 }), checkPage: async () => {},
    holdForUser: async held => { provider.recoveryPage = held; return true; },
    waitForBooklistPage: async (ms, signal) => { waits.push(ms); signal.throwIfAborted(); },
  };
  return { provider, requests, waits, navigations, page };
}

test('429 stops without a reload and a saved checkpoint resumes only the failed page', async () => {
  const first = fixture([{ text: json(2) }, { status: 429, retryAfter: '3600', text: 'Too Many Requests' }]);
  let saved;
  await assert.rejects(importBooklistPages(first.provider, url, { signal: new AbortController().signal, onProgress: update => { saved = JSON.parse(JSON.stringify(update)); } }), { code: 'BOOKLIST_RATE_LIMITED' });
  assert.deepEqual(first.requests, [2, 3]);
  assert.deepEqual(first.waits, [4000, 4000]);
  assert.equal(first.navigations.length, 1);
  assert.equal(saved.books.length, 2); assert.equal(saved.checkpoint.cursor.page, 3);
  assert.deepEqual(saved.checkpoint.cursor.headers, { accept: 'application/json' });
  assert.ok(Date.parse(saved.checkpoint.retryAt) > Date.now() + 3500000);
  const blocked = fixture([]);
  await assert.rejects(importBooklistPages(blocked.provider, url, { resume: saved, signal: new AbortController().signal, onProgress() {} }), /尚未到/);
  assert.deepEqual(blocked.requests, []); assert.deepEqual(blocked.navigations, []);
  saved.checkpoint.retryAt = new Date(0).toISOString();
  const restarted = fixture([{ text: json(3) }]);
  const result = await importBooklistPages(restarted.provider, url, { resume: saved, signal: new AbortController().signal, onProgress() {} });
  assert.deepEqual(restarted.requests, [3]);
  assert.deepEqual(result.books.map(item => item.title), ['Book 1', 'Book 2', 'Book 3']);
  assert.equal(result.pages, 3); assert.equal(result.checkpoint, null);
  assert.equal(restarted.provider.active, 0);
});

test('a challenge returned as HTTP 200 pauses and preserves the page for manual verification', async () => {
  const f = fixture([{ text: '<title>Verify</title><h1>只差一次点击。</h1><p>DiamWall 连接会经过一次简短的验证</p>' }]);
  let saved;
  await assert.rejects(importBooklistPages(f.provider, url, { signal: new AbortController().signal, onProgress: update => { saved = update; } }), { code: 'SITE_VERIFICATION_REQUIRED', needsUser: true });
  assert.deepEqual(f.requests, [2]); assert.equal(f.navigations.length, 1);
  assert.equal(f.page.isClosed(), false); assert.equal(f.provider.recoveryPage, f.page);
  assert.equal(f.provider.booklistVerificationUrl, url);
  assert.equal(saved.checkpoint.cursor.page, 2);
  assert.match(saved.message, /保留当前页面和读取进度/);
});

test('stop during pacing keeps the next cursor and emits no extra page request', async () => {
  const f = fixture([{ text: json(2) }]);
  const controller = new AbortController();
  let saved;
  await assert.rejects(importBooklistPages(f.provider, url, { signal: controller.signal, onProgress: update => {
    saved = update;
    if (update.checkpoint?.cursor?.page === 3) controller.abort();
  } }), /已停止读取书单/);
  assert.deepEqual(f.requests, [2]); assert.equal(saved.checkpoint.cursor.page, 3);
  assert.equal(saved.books.length, 2); assert.equal(f.provider.active, 0);
});

test('a gateway failure pauses once instead of replaying earlier batches', async () => {
  const f = fixture([{ text: json(2) }, { status: 503, text: 'Service unavailable' }]);
  let saved;
  await assert.rejects(importBooklistPages(f.provider, url, { signal: new AbortController().signal, onProgress: update => { saved = update; } }), /HTTP 503/);
  assert.deepEqual(f.requests, [2, 3]); assert.equal(f.navigations.length, 1);
  assert.equal(saved.checkpoint.cursor.page, 3); assert.equal(saved.books.length, 2);
});
