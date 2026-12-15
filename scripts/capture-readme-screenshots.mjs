import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { readFile, mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { readmeScreenshotState } from './readme-screenshot-data.mjs';

// No production state is read, including saved files or running local services.
// Keep the user-selected search image unchanged; regenerate the other views.
const snapshot = readmeScreenshotState();
let currentSnapshot = snapshot;
const sessionShots = [
  { view: 'search', filename: 'readme-open-login-browser.png', button: '#login' },
  { view: 'queue', filename: 'readme-exit-app.png', button: '#exit-app' },
];
const settingsShot = { view: 'settings', filename: 'readme-settings.png' };
const featureShots = [
  settingsShot,
  { view: 'settings', filename: 'app-settings.png' },
  { view: 'settings', filename: 'readme-recovery-settings.png', focus: 'recovery' },
  { view: 'booklist', filename: 'readme-booklist.png' },
  { view: 'booklist', filename: 'readme-booklist-recovery.png', recovering: true },
  { view: 'queue', filename: 'readme-download-manager.png' },
];
let shots = [sessionShots[0], ...featureShots, sessionShots[1]];
if (process.argv.includes('--session-only')) shots = sessionShots;
if (process.argv.includes('--settings-only')) shots = featureShots.filter(shot => shot.view === 'settings');
const assets = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'], '/favicon.svg': ['favicon.svg', 'image/svg+xml'] };
const server = createServer(async (req, res) => {
  const asset = assets[new URL(req.url, 'http://localhost').pathname];
  if (req.method !== 'GET' || !asset) { res.writeHead(404); res.end(); return; }
  try {
    res.writeHead(200, { 'Content-Type': asset[1] + '; charset=utf-8' });
    res.end(await readFile(new URL('../public/' + asset[0], import.meta.url)));
  } catch { res.writeHead(500); res.end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const previewOrigin = 'http://127.0.0.1:' + server.address().port;
let browser, mutationAttempts = 0, externalRequests = 0;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1080 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== previewOrigin) { externalRequests++; return route.abort(); }
    if (request.method() !== 'GET') { mutationAttempts++; return route.abort(); }
    if (url.pathname === '/api/state') return route.fulfill({ json: currentSnapshot });
    if (url.pathname === '/api/events') return route.fulfill({ contentType: 'text/event-stream', body: ': fictional screenshot\n\n' });
    if (url.pathname.startsWith('/api/')) throw new Error('Unexpected screenshot API request');
    return route.continue();
  });
  await page.goto(previewOrigin);
  await page.waitForFunction(() => document.querySelector('#queue-control-title').textContent !== '正在读取队列状态…');
  const output = new URL('../docs/images/', import.meta.url);
  await mkdir(output, { recursive: true });
  for (const { view, filename, button, focus, recovering } of shots) {
    currentSnapshot = recovering ? readmeScreenshotState({ recovering: true }) : snapshot;
    await page.setViewportSize({ width: 1440, height: view === 'settings' ? 1280 : 1080 });
    await page.reload();
    await page.waitForFunction(() => document.querySelector('#queue-control-title').textContent !== '正在读取队列状态…');
    if (view !== 'search') await page.locator('.nav[data-view="' + view + '"]').click();
    if (view === 'queue' && !button) await page.locator('#queue-control-panel').scrollIntoViewIfNeeded();
    else await page.evaluate(() => scrollTo(0, 0));
    await page.evaluate(() => document.fonts.ready);
    if (view === 'settings') {
      await page.locator('#view-settings').evaluate(section => {
        for (const selector of ['#site-url', '#download-directory-input']) {
          const input = section.querySelector(selector);
          input.value = '（已隐藏）';
          input.placeholder = '';
        }
        section.querySelector('#download-directory').textContent = '（已隐藏）';
      });
      if (focus === 'recovery') {
        await page.locator('#quota-recovery-form').evaluate(panel => scrollTo(0, scrollY + panel.getBoundingClientRect().top - 12));
      }
    }
    const visibleText = await page.locator('body').innerText();
    const visibleInputs = await page.locator('input:visible').evaluateAll(inputs => inputs.map(input => input.value).join('\n'));
    assert.doesNotMatch(visibleText + '\n' + visibleInputs, /(?:gh[pousr]_[a-z\d]{30,}|github_pat_[a-z\d_]{50,}|Bearer\s+[a-z\d._-]{20,}|[?&](?:token|signature|x-amz-signature)=[^\s]+|[a-z]:[\\/]+Users[\\/]+)/i, 'Visible credentials or personal machine paths must not be published');
    assert.equal(await page.locator('#connection-error').isVisible(), false);
    assert.equal(await page.locator('#demo-banner').isVisible(), true);
    if (view === 'booklist' || view === 'queue') assert.match(visibleText, /示例书单/);
    assert.doesNotMatch(visibleInputs, /https?:\/\/(?!demo\.example(?:\/|$))/i);
    const options = { path: fileURLToPath(new URL(filename, output)), fullPage: false };
    if (button) {
      assert.equal(await page.locator(button).isVisible(), true);
      options.style = button + ' { outline: 3px solid #bf6408; outline-offset: 4px; }';
      options.clip = { x: 0, y: 0, width: 1440, height: 550 };
    }
    if (view === 'settings') {
      assert.equal(await page.locator('#site-url').inputValue(), '（已隐藏）');
      assert.equal(await page.locator('#download-directory-input').inputValue(), '（已隐藏）');
      assert.doesNotMatch(visibleText + '\n' + visibleInputs, /https?:\/\/|[a-z]:[\\/]|downloads\/demo/i);
      assert.equal(await page.locator('#booklist-page-seconds').inputValue(), '4');
      assert.equal(await page.locator('#quota-auto-resume').inputValue(), 'on');
      assert.equal(await page.locator('#access-auto-resume').inputValue(), 'on');
      const panel = await page.locator(focus === 'recovery' ? '#access-recovery-form' : '#settings-form').boundingBox();
      assert.ok(panel, 'The settings form must be visible');
      options.clip = { x: 0, y: 0, width: 1440, height: Math.ceil(panel.y + panel.height + 14) };
      assert.ok(options.clip.height <= page.viewportSize().height, 'Settings screenshot must include complete panels');
    }
    if (recovering) {
      assert.equal(await page.locator('#resume-website-booklist').isVisible(), false);
      assert.match(await page.locator('#stop-website-booklist').innerText(), /自动恢复/);
      assert.match(await page.locator('#website-booklist-message').innerText(), /自动重试/);
    }
    await page.screenshot(options);
  }
  assert.equal(mutationAttempts, 0);
  assert.equal(externalRequests, 0);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ result: 'PASS', files: shots.map(shot => shot.filename), source: 'fixed fictional data', searchImage: 'unchanged', productionStateReads: 0, mutationAttempts, externalRequests, realDownloads: 0 }));
} finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); }
