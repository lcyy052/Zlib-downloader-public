import test from 'node:test';
import assert from 'node:assert/strict';
import { LibraryProvider } from '../src/provider.js';

function provider() {
  return new LibraryProvider({
    getSettings: () => ({ browserMode: 'background' }),
    dataDir: '.',
    demo: false,
  });
}

test('Chrome fallback transfers are serialized', async () => {
  const library = provider();
  let active = 0;
  let peak = 0;
  const order = [];
  const transfer = id => library.runBrowserTransfer(async () => {
    active++;
    peak = Math.max(peak, active);
    order.push(`start-${id}`);
    await new Promise(resolve => setTimeout(resolve, 15));
    order.push(`end-${id}`);
    active--;
    return id;
  });

  assert.deepEqual(await Promise.all([transfer(1), transfer(2), transfer(3)]), [1, 2, 3]);
  assert.equal(peak, 1);
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);
});

test('a failed Chrome fallback does not block the next transfer', async () => {
  const library = provider();
  await assert.rejects(library.runBrowserTransfer(async () => { throw new Error('first failed'); }), /first failed/);
  assert.equal(await library.runBrowserTransfer(async () => 'second completed'), 'second completed');
});

test('verification recovery reads the held page without treating an API challenge as cleared', async () => {
  const library = provider(), url = 'https://fixture.example/booklist/1/hash/list.html';
  let inspections = 0;
  library.checkPage = async () => { inspections++; };
  library.booklistRecovery = { url, page: { isClosed: () => false, url: () => url, locator: () => ({ count: async () => 1 }) } };
  library.booklistVerificationUrl = url;
  assert.equal((await library.booklistVerificationState(url)).available, false);
  assert.equal(inspections, 0);
  library.booklistVerificationUrl = null;
  assert.equal((await library.booklistVerificationState(url)).available, true);
  library.checkPage = async () => { throw Object.assign(new Error('Verify'), { code: 'SITE_VERIFICATION_REQUIRED' }); };
  assert.equal((await library.booklistVerificationState(url)).available, false);
});

test('retry resets only its own held booklist page and preserves another recovery tab', async () => {
  const library = provider(); let closed = 0;
  const other = {};
  library.recoveryPage = other;
  library.booklistRecovery = { page: { isClosed: () => false, close: async () => { closed++; } } };
  await library.resetBooklistRecovery();
  assert.equal(closed, 1); assert.equal(library.booklistRecovery, null);
  assert.equal(library.recoveryPage, other);
});
