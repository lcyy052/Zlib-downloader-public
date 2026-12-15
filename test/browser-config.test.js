import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { browserPreference, browserCandidates, resolveBrowser, pageAccessProblem, suppressDownloadBubble } from '../src/browser-config.js';

test('dedicated profile suppresses download bubbles and preserves existing preferences', async t => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'zlib-profile-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  await suppressDownloadBubble(profile);
  const file = path.join(profile, 'Default', 'Preferences');
  const preferences = { download_bubble: { partial_view_enabled: true, partial_view_impressions: 6 }, custom: { preserved: true }, safebrowsing: { enabled: true } };
  await writeFile(file, JSON.stringify(preferences));
  await suppressDownloadBubble(profile);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(saved, { ...preferences, download_bubble: { ...preferences.download_bubble, partial_view_enabled: false } });
  assert.deepEqual(JSON.parse(await readFile(file + '.bak', 'utf8')), preferences);
  await suppressDownloadBubble(profile);
  assert.deepEqual(JSON.parse(await readFile(file + '.bak', 'utf8')), preferences, 'Unchanged preferences must not rotate the backup');
  await writeFile(file, '{"invalid":');
  await assert.rejects(suppressDownloadBubble(profile), /配置损坏/);
  assert.equal(await readFile(file, 'utf8'), '{"invalid":');
});

test('defaults to Chrome and auto prefers Chrome before Edge', async () => {
  assert.equal(browserPreference(), 'chrome');
  assert.equal(browserCandidates('auto', {})[0].name, 'Chrome');
  const selected = await resolveBrowser('auto', { env: {}, exists: async () => {} });
  assert.equal(selected.name, 'Chrome');
  assert.equal(selected.profile, 'browser-profile-chrome');
});
test('explicit Chrome selection never silently falls back to Edge', async () => {
  await assert.rejects(() => resolveBrowser('chrome', { env: {}, exists: async p => { if (!p.includes('Edge')) throw new Error('missing'); } }), /未找到 Chrome/);
  assert.ok(browserCandidates('chrome', {}).every(c => c.name === 'Chrome'));
  assert.ok(browserCandidates('edge', {}).every(c => c.profile === 'browser-profile'));
});
test('user-local installs and explicit executable paths are supported', async () => {
  const sampleProfile = ['C:', 'Users', 'test', 'AppData', 'Local'].join('/');
  assert.ok(browserCandidates('chrome', { LOCALAPPDATA: sampleProfile }).some(c => c.executablePath.includes('Users')));
  const selected = await resolveBrowser('chrome', { env: { BROWSER_PATH: 'D:/custom/chrome.exe' }, exists: async () => {} });
  assert.equal(selected.executablePath, 'D:/custom/chrome.exe');
  assert.throws(() => browserPreference('unknown'));
});
test('distinguishes access denial, verification and login from a normal page', () => {
  assert.equal(pageAccessProblem('Access Denied | DiamWall', '', 'https://example.com/s/a').code, 'SITE_ACCESS_DENIED');
  assert.equal(pageAccessProblem('Loading', 'Checking your browser', 'https://example.com').code, 'SITE_VERIFICATION_REQUIRED');
  assert.equal(pageAccessProblem('DiamWall', '只差一次点击。连接会经过一次简短的验证。此网站使用 DiamWall 过滤自动化流量。', 'https://example.com/book/1').code, 'SITE_VERIFICATION_REQUIRED');
  const rejected = pageAccessProblem('Just a moment | DiamWall', '无法授权此次访问。此请求无法继续。该决定由系统自动作出，网站可以复核。参考编号：DW-FIXTURE', 'https://example.com');
  assert.equal(rejected.code, 'SITE_ACCESS_DENIED');
  assert.match(rejected.message, /联系网站.*参考编号/);
  assert.doesNotMatch(rejected.message, /手动完成.*验证/);
  assert.equal(pageAccessProblem('Sign in', '', 'https://example.com/login').code, 'LOGIN_REQUIRED');
  assert.equal(pageAccessProblem('Books', 'Welcome', 'https://example.com'), null);
  assert.equal(pageAccessProblem('307 Temporary Redirect', '307 Temporary Redirect DiamWall', 'https://example.com').code, 'SITE_ACCESS_DENIED');
  assert.equal(pageAccessProblem('DiamWall: a technical book', 'A book description', 'https://example.com').code, 'SITE_ACCESS_DENIED');
  assert.equal(pageAccessProblem('A technical book', 'Chapter 2: DiamWall. 307 Temporary Redirect examples.', 'https://example.com'), null);
});
