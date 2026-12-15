import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { fileURLToPath } from 'node:url';
import { readmeScreenshotState } from './readme-screenshot-data.mjs';

const state = readmeScreenshotState();
state.websiteBooklist.complete = false;
state.websiteBooklist.error = '网站要求人工验证，完成后点击“继续读取书单”。';
state.websiteBooklist.checkpoint = { url: state.websiteBooklist.url, cursor: { page: 3 }, retryAt: null };
const assets = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'], '/favicon.svg': ['favicon.svg', 'image/svg+xml'] };
const server = createServer(async (req, res) => {
  const asset = assets[new URL(req.url, 'http://localhost').pathname];
  if (!asset) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': asset[1] + '; charset=utf-8' });
  res.end(await readFile(new URL('../public/' + asset[0], import.meta.url)));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + server.address().port;
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  const errors = []; let resumed = 0, settings;
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/api/state') return route.fulfill({ json: state });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fixture\n\n' });
    if (url.pathname === '/api/booklist/import-resume') {
      assert.deepEqual(route.request().postDataJSON(), { booklistId: state.websiteBooklist.id });
      resumed++;
      Object.assign(state.websiteBooklist, { running: true, error: '' });
      return route.fulfill({ json: state.websiteBooklist });
    }
    if (url.pathname === '/api/settings') {
      settings = route.request().postDataJSON();
      Object.assign(state.settings, settings);
      return route.fulfill({ json: { settings: state.settings } });
    }
    if (url.pathname === '/api/booklist/import-stop') {
      Object.assign(state.websiteBooklist, { running: false, recovery: { automatic: false, state: 'stopped', nextRetryAt: null } });
      return route.fulfill({ json: { message: '正在停止书单读取和自动恢复' } });
    }
    if (url.pathname.startsWith('/api/')) throw new Error('Unexpected API call');
    return route.continue();
  });
  await page.goto(origin);
  await page.locator('.nav[data-view="booklist"]').click();
  await page.locator('#resume-website-booklist').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.website-book-row').count(), 4);
  await page.locator('.website-book-row input').first().uncheck();
  await page.locator('#resume-website-booklist').click();
  await page.waitForFunction(() => document.querySelector('#resume-website-booklist').hidden);
  assert.equal(resumed, 1);
  assert.equal(await page.locator('#stop-website-booklist').isVisible(), true);
  assert.equal(await page.locator('.website-book-row input').first().isChecked(), false);
  Object.assign(state.websiteBooklist, { running: false, checkpoint: { retryAt: new Date(Date.now() + 60000).toISOString() }, error: 'HTTP 429：请等待后继续读取。' });
  await page.reload(); await page.locator('.nav[data-view="booklist"]').click();
  await page.waitForFunction(() => document.querySelector('#resume-website-booklist').textContent.includes('等待至'));
  assert.equal(await page.locator('#resume-website-booklist').isDisabled(), true);
  await mkdir(new URL('../test-results/', import.meta.url), { recursive: true });
  await page.screenshot({ path: fileURLToPath(new URL('../test-results/booklist-recovery.png', import.meta.url)), fullPage: true });
  state.websiteBooklist.checkpoint.retryAt = new Date(0).toISOString();
  await page.reload(); await page.locator('.nav[data-view="booklist"]').click();
  assert.equal(await page.locator('#resume-website-booklist').isEnabled(), true);
  Object.assign(state.websiteBooklist, { running: true, error: '', recovery: { automatic: true, state: 'waiting', nextRetryAt: new Date(Date.now() + 300000).toISOString() }, message: '加载暂时失败（HTTP 500）；稍后自动重试，无需点击继续。' });
  await page.reload(); await page.locator('.nav[data-view="booklist"]').click();
  await page.waitForFunction(() => document.querySelector('#website-booklist-meta').textContent.includes('等待自动重试'));
  assert.equal(await page.locator('#resume-website-booklist').isVisible(), false);
  assert.equal(await page.locator('#stop-website-booklist').innerText(), '停止读取与自动恢复');
  assert.match(await page.locator('#website-booklist-message').innerText(), /无需点击继续/);
  await page.screenshot({ path: fileURLToPath(new URL('../test-results/booklist-auto-recovery.png', import.meta.url)), fullPage: true });
  await page.locator('#stop-website-booklist').click();
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('停止书单读取和自动恢复'));
  await page.reload(); await page.locator('.nav[data-view="booklist"]').click();
  await page.locator('#resume-website-booklist').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#stop-website-booklist').isVisible(), false);
  await page.locator('.nav[data-view="settings"]').click();
  assert.equal(await page.locator('#booklist-page-seconds').inputValue(), '4');
  await page.locator('#booklist-page-seconds').fill('7');
  await page.locator('#settings-form button').click();
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('设置已保存'));
  assert.equal(settings.booklistPageSeconds, 7);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ result: 'PASS', cases: ['resume button and job identity', 'selection retained during resume', 'cooldown button disabled across reload', 'expired cooldown allows resume', 'automatic retry shows waiting state without a continue button', 'manual stop cancels recovery', 'pacing setting saved'] }));
} finally {
  await browser?.close();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
}
