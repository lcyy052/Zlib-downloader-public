import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LibraryProvider } from '../src/provider.js';
import { runBooklistImport } from '../src/booklist-recovery.js';

const dir = await mkdtemp(path.join(os.tmpdir(), 'zlib-pagination-test-'));
const provider = new LibraryProvider({ getSettings: () => ({ site: 'https://fixture.example', browser: 'chrome' }), dataDir: dir, demo: false, headless: true });
provider.waitForBooklistPage = async () => {};
provider.booklistPageTimeoutMs = 400;
const attempts = new Map();
const requestedPages = new Map();
const card = id => `<z-bookcard href="/book/${id}/hash" extension="pdf"><div slot="title">Book ${id}</div><div slot="author">Author</div></z-bookcard>`;
const results = [];
try {
  const context = await provider.browser();
  await context.route('https://fixture.example/**', async route => {
    const url = new URL(route.request().url());
    const id = url.pathname.split('/')[url.pathname.startsWith('/papi/') ? 3 : 2];
    if (url.pathname.startsWith('/booklist/')) {
      if (['114', '115', '116', '117', '119'].includes(id)) {
        // The API objects deliberately have no url/href/title. Only the site's
        // renderer knows how these objects become the public book-card DOM.
        const render = `fetch('/papi/booklist/${id}/get-books/'+(this.dataset.page||2),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({limit:20})}).then(async r=>{
          if(!r.ok)return;
          const data=await r.json(), root=document.querySelector('.readlist-view');
          root.insertAdjacentHTML('beforeend',data.books[0].cardMarkup);
          if('${id}'==='117')setTimeout(()=>root.insertAdjacentHTML('beforeend',data.books[1].cardMarkup),180);
          this.dataset.page=Number(this.dataset.page||2)+1;
          if(data.pagination.current===data.pagination.total_pages)this.style.display='none';
        })`;
        return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<title>Renderer ${id}</title><div class="booklist-header__title-value">Renderer ${id}</div><div class="booklist-main"><div class="readlist-view">${card(1)}</div><button class="page-load-more" onclick="${render}">More</button></div>` });
      }
      const script = `fetch('/papi/booklist/${id}/get-books/'+(this.dataset.page||2)).then(async r=>{
        const body=await r.text();
        if(['108','110','111'].includes('${id}')){
          const data=JSON.parse(body);
          if(data.books.length){document.querySelector('.readlist-view').insertAdjacentHTML('beforeend',data.books.join(''));this.dataset.page=data.pagination.next;}
          return;
        }
        if('${id}'==='107'){
          const current=Number(this.dataset.page||2);this.dataset.page=current+1;
          document.querySelector('.readlist-view').insertAdjacentHTML('beforeend',body);
          if(current===27)this.parentElement.style.display='none';
          return;
        }
        if('${id}'==='103')return;
        if('${id}'==='104' && body==='stalled')return;
        if('${id}'==='105')return;
        this.parentElement.style.display='none';
        if('${id}'==='102'){setTimeout(()=>document.querySelector('.readlist-view').insertAdjacentHTML('beforeend',body),180);return;}
        document.querySelector('.readlist-view').insertAdjacentHTML('beforeend',body);
      })`;
      const initial = ['107','111'].includes(id) ? Array.from({ length: 20 }, (_, i) => card(i + 1)).join('') : card(1);
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<title>Pagination ${id}</title><div class="booklist-header__title-value">Pagination ${id}</div><div class="booklist-main"><div class="readlist-view">${initial}</div><div><button class="page-load-more" onclick="${script}">More</button></div></div>` });
    }
    if (url.pathname.startsWith('/papi/')) {
      const attempt = (attempts.get(id) || 0) + 1; attempts.set(id, attempt);
      const batch = Number(url.pathname.split('/').at(-1));
      requestedPages.set(id, [...(requestedPages.get(id) || []), batch]);
      if (['114', '115', '116', '117', '119'].includes(id)) {
        assert.equal(route.request().method(), 'POST');
        assert.deepEqual(route.request().postDataJSON(), { limit: 20 });
        const hits = requestedPages.get(id).filter(page => page === batch).length;
        if (id === '119' && batch === 3 && hits <= 2) return route.fulfill({ status: 500, body: 'Temporary server error' });
        if (id === '115' && batch === 3 && hits === 1) return route.fulfill({ status: 429, headers: { 'Retry-After': '0' }, body: 'Too Many Requests' });
        const total = ['115', '119'].includes(id) ? 5 : ['116', '117'].includes(id) ? 2 : 4;
        const books = ['116', '117'].includes(id) ? [2, 3].map(n => ({ cardMarkup: card(n), order: n })) : [{ cardMarkup: card(batch), order: batch }];
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: 1, books, pagination: { current: batch, next: batch < total ? batch + 1 : null, total_pages: total, total_items: ['116', '117'].includes(id) ? 3 : total } }) });
      }
      if (['112','113'].includes(id)) {
        const hits = requestedPages.get(id).filter(page => page === batch).length;
        if (batch === 3 && hits === 1) return route.fulfill(id === '112' ? { status: 429, headers: { 'Retry-After': '0' }, body: 'Too Many Requests' } : { contentType: 'text/html', body: '<title>Verify</title><h1>只差一次点击。</h1><p>DiamWall 连接会经过一次简短的验证</p>' });
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ books: [card(batch)], pagination: { current: batch, next: batch < 4 ? batch + 1 : null, total_pages: 4, total_items: 4 } }) });
      }
      if (['108','110','111'].includes(id)) {
        const current = id === '110' ? 2 : batch;
        const total = id === '111' ? 32 : 4;
        const books = id === '111' ? batch >= 28 ? [] : Array.from({ length: batch === 27 ? 19 : 20 }, (_, i) => card((batch - 1) * 20 + i + 1)) : batch === 2 ? [] : batch === 3 ? [card(2)] : [{ id: 3, hash: 'hash', title: 'Book 3', author: 'Author', extension: 'pdf' }];
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: 1, books, pagination: { current, next: current === total ? null : current + 1, total_items: id === '111' ? 626 : 3, total_pages: total } }) });
      }
      const body = id === '107' ? Array.from({ length: batch === 27 ? 19 : 20 }, (_, i) => card((batch - 1) * 20 + i + 1)).join('') : id === '101' ? '' : id === '103' ? '{"success":true,"data":{"books":[],"hasMore":false}}' : id === '104' && attempt === 1 ? 'stalled' : card(2);
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    }
    return route.fulfill({ status: 404 });
  });
  async function read(id, options = {}) {
    const updates = [];
    const result = await provider.importBooklist(`https://fixture.example/booklist/${id}/hash/test.html`, { signal: options.signal || new AbortController().signal, onProgress: update => { updates.push(update); options.onProgress?.(update); } });
    return { result, updates };
  }
  // Empty last page hides only the parent, not the button itself.
  const hidden = await read('101');
  assert.equal(hidden.result.books.length, 1); assert.equal(attempts.get('101'), 1);
  results.push('parent-hidden EOF');
  // Button hides before a delayed DOM update: do not lose the final card.
  const delayed = await read('102');
  assert.deepEqual(delayed.result.books.map(book => book.title), ['Book 1', 'Book 2']);
  results.push('delayed final card retained');
  const empty = await read('103');
  assert.equal(empty.result.books.length, 1); assert.equal(attempts.get('103'), 1);
  results.push('explicit empty EOF');
  // A stalled DOM now pauses once instead of reloading and replaying pages.
  for (const id of ['104', '105']) {
    const partial = [];
    await assert.rejects(provider.importBooklist('https://fixture.example/booklist/'+id+'/hash/test.html', { signal: new AbortController().signal, onProgress: update => partial.push(update) }), /书籍内容未正常更新，已保留读取结果/);
    assert.equal(attempts.get(id), 1);
    assert.equal(partial.at(-1).books.length, 1);
    assert.equal(partial.at(-1).checkpoint.cursor.page, 2);
    assert.ok(!partial.some(update => /重新载入/.test(update.message)));
  }
  results.push('stalled 200 pauses once with a saved cursor');
  const long = await read('107');
  assert.equal(long.result.books.length, 539);
  assert.equal(long.result.pages, 27);
  assert.equal(new Set(long.result.books.map(book => book.id)).size, 539);
  assert.equal(attempts.get('107'), 26);
  results.push('539 books across 27 batches complete without duplicates');
  const afterEmpty = await read('108');
  assert.deepEqual(afterEmpty.result.books.map(book => book.title), ['Book 1', 'Book 2', 'Book 3']);
  assert.deepEqual(requestedPages.get('108'), [2, 3, 4]);
  assert.equal(afterEmpty.result.pages, 4); assert.equal(afterEmpty.result.warning, '');
  results.push('empty intermediate page followed by HTML and metadata books');
  const realShape = await read('111');
  assert.equal(realShape.result.books.length, 539); assert.equal(realShape.result.pages, 32);
  assert.equal(realShape.result.sourceTotal, 626); assert.match(realShape.result.warning, /626.*539/);
  assert.deepEqual(requestedPages.get('111'), Array.from({ length: 31 }, (_, i) => i + 2));
  results.push('real 539/626 shape: pages 28-32 empty, all pages visited and discrepancy disclosed');
  await assert.rejects(read('110'), /未推进到指定页/);
  results.push('repeated API page rejected instead of false completion');
  for (const id of ['112', '113']) {
    let saved;
    await assert.rejects(read(id, { onProgress: update => { saved = JSON.parse(JSON.stringify(update)); } }), error => error.code === (id === '112' ? 'BOOKLIST_RATE_LIMITED' : 'SITE_VERIFICATION_REQUIRED'));
    assert.deepEqual(requestedPages.get(id), [2, 3]);
    assert.equal(saved.books.length, 2); assert.equal(saved.checkpoint.cursor.page, 3);
    if (id === '113') {
      await provider.login(); // Explicit user action opens the normal document for verification.
    } else {
      await provider.booklistRecovery.page.close();
      provider.booklistRecovery = null; // Resume without a surviving DOM, as after restart.
    }
    const resumed = await provider.importBooklist('https://fixture.example/booklist/'+id+'/hash/test.html', { resume: saved, signal: new AbortController().signal, onProgress() {} });
    assert.deepEqual(requestedPages.get(id), [2, 3, 3, 4]);
    assert.equal(resumed.books.length, 4); assert.equal(resumed.checkpoint, null);
  }
  results.push('429 and HTTP-200 challenge pause once; resume requests only failed and subsequent pages');
  const rendered = await read('114');
  assert.equal(rendered.result.books.length, 4);
  assert.deepEqual(requestedPages.get('114'), [2, 3, 4]);
  results.push('native rendering accepts API records without assumed URL/title fields');
  let rendererCheckpoint;
  await assert.rejects(read('115', { onProgress: update => { rendererCheckpoint = structuredClone(update); } }), { code: 'BOOKLIST_RATE_LIMITED' });
  assert.equal(rendererCheckpoint.books.length, 2);
  assert.equal(rendererCheckpoint.checkpoint.cursor.page, 3);
  await provider.booklistRecovery.page.close(); provider.booklistRecovery = null;
  const resumedRenderer = await provider.importBooklist('https://fixture.example/booklist/115/hash/test.html', { resume: rendererCheckpoint, signal: new AbortController().signal, onProgress() {} });
  assert.equal(resumedRenderer.books.length, 5);
  assert.deepEqual(requestedPages.get('115'), [2, 3, 3, 4, 5]);
  results.push('POST native renderer resumes saved page after DOM loss despite stale button counters');
  let incompletePage;
  await assert.rejects(read('116', { onProgress: update => { incompletePage = update; } }), /无法识别/);
  assert.equal(incompletePage.books.length, 1);
  assert.equal(incompletePage.checkpoint.cursor.page, 2);
  assert.deepEqual(requestedPages.get('116'), [2]);
  results.push('incomplete rendering keeps failed-page checkpoint without claiming completion');
  const completeDelayed = await read('117');
  assert.equal(completeDelayed.result.books.length, 3);
  results.push('all records in a delayed DOM batch must render before advancing');
  const automaticJob = { id: 'automatic-recovery-fixture', url: 'https://fixture.example/booklist/119/hash/test.html', title: 'Automatic fixture', books: [], pages: 0 };
  const automaticWaits = []; let automaticClock = Date.now();
  await runBooklistImport({ job: automaticJob, provider, signal: new AbortController().signal, persist: async () => {}, now: () => automaticClock,
    wait: async ms => { automaticWaits.push(ms); automaticClock += ms; } });
  assert.equal(automaticJob.complete, true); assert.equal(automaticJob.books.length, 5);
  assert.deepEqual(automaticWaits, [5000, 15000]);
  assert.deepEqual(requestedPages.get('119'), [2, 3, 3, 3, 4, 5]);
  results.push('HTTP 500 twice recovers automatically from the same POST page without manual continuation');
  const controller = new AbortController();
  await assert.rejects(read('106', { signal: controller.signal, onProgress: () => setTimeout(() => controller.abort(), 20) }), /已停止读取书单/);
  assert.equal(provider.active, 0);
  results.push('cancel cleans up operation');
  console.log(JSON.stringify({ result: 'PASS', cases: results }));
} finally {
  await provider.close();
  const target = path.resolve(dir);
  assert.ok(target.startsWith(path.resolve(os.tmpdir()) + path.sep) && path.basename(target).startsWith('zlib-pagination-test-'));
  await rm(target, { recursive: true, force: true });
}
