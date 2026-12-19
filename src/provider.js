import { extractBooksDom } from './book-extract.js';
import { chromium } from 'playwright-core';
import { mkdir, writeFile, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { buildSearchUrl } from './utils.js';
import { demoBooks } from './demo.js';
import { resolveBrowser, pageAccessProblem, suppressDownloadBubble } from './browser-config.js';
import { findDownloadButton } from './download-link.js';
import { downloadHttpError } from './download-errors.js';
import { bookFilename, reserveFilename } from './download-name.js';
import { validateBooklistUrl } from './booklist.js';
import { importBooklistPages } from './booklist-import.js';
import { watchDownload } from './download-watch.js';
import { downloadHttp, isDownloadNetworkError } from './http-download.js';
import { downloadWithBrowserStream } from './browser-stream-download.js';
import { waitForDownloadStart } from './download-start.js';
import { TaskLimiter } from './task-limiter.js';
import { downloadLimitOnPage, downloadLimitFromText, dailyQuotaFromText, extractDownloadLimitNotice } from './download-limit.js';
import { findExistingDownload } from './existing-download.js';

async function closePage(page, timeoutMs = 2000) {
  if (!page || page.isClosed()) return;
  let timer;
  await Promise.race([
    page.close().catch(() => {}),
    new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  clearTimeout(timer);
}

function sameBookPage(left, right) {
  try {
    const key = value => {
      const url = new URL(value);
      url.hash = ''; url.searchParams.delete('dsource');
      return url.href;
    };
    return key(left) === key(right);
  } catch { return false; }
}

// The account panel can render yesterday's counter before its asynchronous update.
// Require two matching samples for a positive decision, with a bounded wait for missing data.
async function readSettledQuota(page) {
  await page.waitForLoadState('load', { timeout: 10000 });
  const start = Date.now();
  let previous;
  for (;;) {
    const text = await page.evaluate(extractDownloadLimitNotice);
    const quota = dailyQuotaFromText(text);
    const exhausted = downloadLimitFromText(text);
    const elapsed = Date.now() - start;
    if (quota && previous?.used === quota.used && previous.limit === quota.limit &&
        elapsed >= (exhausted ? 2000 : 1000)) return { quota, exhausted };
    if (exhausted && !exhausted.quota) return { quota, exhausted };
    if (elapsed >= 8000) return { quota: null, exhausted };
    previous = quota;
    await page.waitForTimeout(500);
  }
}

async function needsLogin(page) {
  return /\/(?:login|signin|auth)(?:[/?#]|$)/i.test(page.url()) ||
    await page.locator('form[action*="login"] input[type="password"], form[action*="signin"] input[type="password"]').count() > 0;
}

export class LibraryProvider {
  quotaPages = new WeakMap();

  constructor({ getSettings, dataDir, demo, headless = false }) { Object.assign(this, { getSettings, dataDir, demo, headless }); this.context = null; this.launching = null; this.active = 0; this.recoveryPage = null; this.browserName = ''; this.sessionMessage = ''; this.pageCreation = Promise.resolve(); this.browserTransferQueue = Promise.resolve(); this.chromeTransfers = new TaskLimiter(() => Math.min(2, this.getSettings().downloadConcurrency || 1)); this.visible = false; this.visibleBounds = null; }

  async runBrowserTransfer(task, signal) {
    if (signal?.aborted) throw new Error('已取消');
    const current = this.browserTransferQueue.then(() => {
      if (signal?.aborted) throw new Error('已取消');
      return task();
    });
    this.browserTransferQueue = current.catch(() => {});
    if (!signal) return current;
    let onAbort;
    const aborted = new Promise((_, reject) => {
      onAbort = () => reject(new Error('已取消'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try { return await Promise.race([current, aborted]); }
    finally { signal.removeEventListener('abort', onAbort); }
  }

  transferHttp(options) { return downloadHttp(options); }
  runChromeTransfer(task, signal) { return this.chromeTransfers.run(task, signal); }
  canReuseDownloadPage(url) { return !!this.recoveryPage && !this.recoveryPage.isClosed() && sameBookPage(this.recoveryPage.url(), url); }

  backgroundMode() { return !this.headless && (this.getSettings().browserMode || 'background') === 'background'; }

  async hideWindowWithSession(session, targetId) {
    const { windowId } = await session.send('Browser.getWindowForTarget', targetId ? { targetId } : {});
    const { bounds } = await session.send('Browser.getWindowBounds', { windowId });
    const onScreen = Number.isFinite(bounds.left) && Number.isFinite(bounds.top) && bounds.left > -10000 && bounds.top > -10000;
    if (onScreen && bounds.width > 0 && bounds.height > 0) this.visibleBounds = { left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height };
    if (bounds.windowState !== 'normal') await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    await session.send('Browser.setWindowBounds', { windowId, bounds: { left: -32000, top: -32000, width: 1280, height: 900 } });
    await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    this.visible = false;
  }

  async hideWindow(page) {
    if (this.headless || !page || page.isClosed()) return false;
    let session;
    try {
      session = await this.context.newCDPSession(page);
      await this.hideWindowWithSession(session);
      return true;
    } catch { return false; }
    finally { await session?.detach().catch(() => {}); }
  }

  async showWindow(page) {
    if (this.headless || !page || page.isClosed()) return false;
    let session;
    try {
      session = await this.context.newCDPSession(page);
      const { windowId } = await session.send('Browser.getWindowForTarget');
      await session.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
      await session.send('Browser.setWindowBounds', { windowId, bounds: this.visibleBounds || { left: 100, top: 80, width: 1280, height: 900 } });
      this.visible = true;
      return true;
    } catch { return false; }
    finally { await session?.detach().catch(() => {}); }
  }

  async operationPage(context) {
    if (!this.backgroundMode()) return context.newPage();
    const create = this.pageCreation.then(async () => {
      const anchor = context.pages().find(page => !page.isClosed()) || await context.newPage();
      let session;
      try {
        session = await context.newCDPSession(anchor);
        const created = context.waitForEvent('page');
        const { targetId } = await session.send('Target.createTarget', { url: 'about:blank', background: true });
        const page = await created;
        await this.hideWindowWithSession(session, targetId);
        this.sessionMessage = `${this.browserName} 正在后台运行；搜索、书单读取和下载不会主动弹出窗口。`;
        return page;
      } finally { await session?.detach().catch(() => {}); }
    });
    this.pageCreation = create.catch(() => {});
    return create;
  }

  async browser(interactive = false) {
    if (this.launching) await this.launching;
    if (this.context && interactive && this.active && !this.visible) throw new Error('正在搜索或下载，请等待完成后打开登录浏览器');
    if (this.context) return this.context;
    this.launching = (async () => {
      this.lastKnownQuotaLimit = null;
      const selected = await resolveBrowser(this.getSettings().browser || 'chrome');
      const background = this.backgroundMode() && !interactive;
      if (this.backgroundMode()) await suppressDownloadBubble(path.join(this.dataDir, selected.profile));
      this.context = await chromium.launchPersistentContext(path.join(this.dataDir, selected.profile), { executablePath: selected.executablePath, chromiumSandbox: true, headless: this.headless, args: background ? ['--start-minimized', '--window-position=-32000,-32000', '--window-size=1280,900', '--no-first-run', '--no-default-browser-check'] : [], acceptDownloads: true, downloadsPath: path.join(this.dataDir, 'transfers'), viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
      this.browserName = selected.name;
      this.visible = !background && !this.headless;
      this.sessionMessage = background ? `${selected.name} 正在后台运行；搜索、书单读取和下载不会主动弹出窗口。` : '浏览器已打开；请在独立窗口中登录，搜索和下载将共用此会话。';
      const context = this.context;
      context.on('close', () => { if (this.context === context) { this.context = null; this.recoveryPage = null; this.booklistRecovery = null; this.booklistVerificationUrl = null; this.sessionMessage = '浏览器已关闭，登录状态保存在本机。'; } });
      if (background) await this.hideWindow(context.pages()[0]);
      return context;
    })();
    try { return await this.launching; } finally { this.launching = null; }
  }

  async login() {
    if (this.demo) return { message: '演示模式不需要登录' };
    const context = await this.browser(true);
    const existing = this.recoveryPage && !this.recoveryPage.isClosed() ? this.recoveryPage : context.pages().find(p => p.url().startsWith(this.getSettings().site));
    const page = existing || context.pages()[0] || await context.newPage();
    if (page === this.booklistRecovery?.page && this.booklistVerificationUrl) {
      await page.goto(this.booklistVerificationUrl, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      this.booklistVerificationUrl = null;
    }
    if (!existing) await page.goto(this.getSettings().site, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await this.showWindow(page);
    await page.bringToFront();
    this.visible = true;
    this.sessionMessage = `已显示 ${this.browserName}；请完成登录或网站验证。`;
    return { message: `已打开 ${this.browserName}。请在此独立窗口完成登录或验证，保持窗口打开，然后回到这里搜索。日常 Chrome 的登录状态不会自动共享。` };
  }

  async checkPage(page) {
    const body = (await page.locator('body').innerText()).slice(0, 20000);
    const problem = pageAccessProblem(await page.title(), body, page.url());
    if (problem) throw Object.assign(new Error(problem.message), { code: problem.code, needsUser: true });
  }

  sessionStatus() { return { open: !!this.context, browser: this.browserName, message: this.sessionMessage }; }

  async inspectSession() {
    if (!this.context) return { message: '尚未打开登录浏览器，请先点击右上角的登录按钮。' };
    const page = this.recoveryPage && !this.recoveryPage.isClosed() ? this.recoveryPage : this.context.pages().find(p => p.url().startsWith(this.getSettings().site));
    if (!page) return { message: '浏览器中没有当前站点页面，请先打开登录浏览器。' };
    try {
      await this.checkPage(page);
      const limit = await downloadLimitOnPage(page);
      if (limit) { this.sessionMessage = '网站当前下载额度已用完；检查页面不会改变队列状态。'; return { ...this.sessionStatus(), downloadLimit: { code: limit.code, quota: limit.quota } }; }
      this.sessionMessage = '当前页面未发现拒绝访问或验证提示；这不代表已确认登录，请在网站中核对账号状态。';
    }
    catch (error) { if (!error.needsUser) throw error; this.sessionMessage = error.message; }
    return { ...this.sessionStatus(), message: this.sessionMessage };
  }

  async checkDownloadQuota({ signal } = {}) {
    if (this.demo) return { available: false, message: '演示模式不检查真实网站额度' };
    if (signal?.aborted) throw new Error('额度检查已停止');
    const context = await this.browser();
    this.active++;
    let page;
    const abort = () => { void closePage(page); };
    try {
      page = await this.operationPage(context);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) throw new Error('额度检查已停止');
      await page.setExtraHTTPHeaders({ 'Cache-Control': 'no-cache' });
      const site = this.getSettings().site;
      const options = { waitUntil: 'domcontentloaded', timeout: 30000 };
      const checkDocument = async () => {
        if (signal?.aborted) throw new Error('额度检查已停止');
        if (new URL(page.url()).origin !== new URL(site).origin) return '网站跳转到其他站点，未确认额度恢复，保持暂停';
        await this.checkPage(page);
        if (await needsLogin(page)) return '需要重新登录，保持暂停';
      };
      for (const refreshed of [false, true]) {
        const response = refreshed ? await page.reload(options) : await page.goto(site, options);
        if (!response?.ok()) return { available: false, refreshed, message: '网站暂时无法访问，保持暂停' };
        const problem = await checkDocument();
        if (problem) return { available: false, refreshed, message: problem };
        const { quota, exhausted } = await readSettledQuota(page);
        const lateProblem = await checkDocument();
        if (lateProblem) return { available: false, refreshed, message: lateProblem };
        // Revalidate a stale full counter once. Never refresh a challenge or an explicit refusal.
        if (!refreshed && exhausted?.quota && quota && quota.used >= quota.limit) continue;
        if (exhausted) return { available: false, refreshed, quota, message: '每日下载额度仍已用完，继续等待' };
        return { available: !!quota && quota.used < quota.limit, refreshed, quota, message: quota ? '已读取每日下载额度' : '未读到明确的每日额度，保持暂停；请检查登录或验证状态' };
      }
    } finally { signal?.removeEventListener('abort', abort); await closePage(page); this.active--; }
  }

  async checkSiteAccess({ url, quotaLimit, signal } = {}) {
    if (this.demo) return { available: false, message: '演示模式不检查真实网站' };
    const target = new URL(url);
    if (target.origin !== new URL(this.getSettings().site).origin || !/^\/book\//.test(target.pathname) || target.username || target.password) throw new Error('访问检查必须使用当前站点的书籍页面');
    if (signal?.aborted) throw new Error('访问检查已停止');
    const context = await this.browser(); this.active++;
    let page, retained = false;
    const abort = () => { void closePage(page); };
    const cancelDownload = download => { void download.cancel().catch(() => {}); };
    try {
      page = await this.operationPage(context);
      page.on('download', cancelDownload);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) throw new Error('访问检查已停止');
      await page.setExtraHTTPHeaders({ 'Cache-Control': 'no-cache' });
      const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      await this.checkPage(page);
      if (await needsLogin(page)) {
        throw Object.assign(new Error('网站要求登录，请在登录浏览器中处理后手动继续。'), { code: 'LOGIN_REQUIRED', needsUser: true });
      }
      if (!response?.ok() || !sameBookPage(page.url(), url)) return { available: false, message: '网站响应或跳转异常，保持暂停' };
      await findDownloadButton(page, { timeoutMs: 5000, checkAccess: () => this.checkPage(page) });
      const quota = dailyQuotaFromText(await page.evaluate(extractDownloadLimitNotice));
      if (signal?.aborted) throw new Error('访问检查已停止');
      if (!quota) return { available: false, message: '未读到明确的账号额度，保持暂停' };
      if (quota.used >= quota.limit) return { available: false, message: '网站可访问，但每日下载额度已满，保持暂停' };
      if (!Number.isInteger(quotaLimit) || quotaLimit <= 0) {
        this.recoveryPage = page; retained = true;
        return { available: false, baselineCandidate: true, quota, message: '已读到正常书籍页面和可用额度，可建立基准并在本次检查继续' };
      }
      if (quota.limit !== quotaLimit) return { available: false, message: '账号限额与受限前不同，可能已退出登录，保持暂停' };
      // Reuse this confirmed normal document for the first resumed book.
      this.recoveryPage = page; retained = true;
      return { available: true, quota, message: '已确认正常书籍页面和原账号可用额度' };
    } catch (error) {
      if (signal?.aborted) throw error;
      if (['SITE_VERIFICATION_REQUIRED', 'LOGIN_REQUIRED'].includes(error.code)) retained = await this.holdForUser(page, error);
      return { available: false, code: error.code, message: error.message };
    } finally {
      signal?.removeEventListener('abort', abort); page?.off('download', cancelDownload);
      if (!retained) await closePage(page); this.active--;
    }
  }

  async holdForUser(page, error) {
    if (!error.needsUser || !page || page.isClosed()) return false;
    if (error.code === 'DOWNLOAD_QUOTA_EXHAUSTED') this.quotaPages.set(page, error);
    this.recoveryPage = page;
    if (this.backgroundMode()) {
      this.sessionMessage = `${error.message} 浏览器仍保持在后台，请点击“打开登录浏览器”处理。`;
      await this.hideWindow(page);
    } else {
      this.sessionMessage = error.message;
      await page.bringToFront().catch(() => {});
    }
    return true;
  }

  async resetBooklistRecovery() {
    const held = this.booklistRecovery;
    this.booklistRecovery = null; this.booklistVerificationUrl = null;
    if (this.recoveryPage === held?.page) this.recoveryPage = null;
    await closePage(held?.page);
  }

  async booklistVerificationState(url) {
    const held = this.booklistRecovery;
    if (held?.url !== url || held.page.isClosed()) return { available: false, missing: true };
    if (this.booklistVerificationUrl) return { available: false };
    try {
      await this.checkPage(held.page);
      const actual = new URL(held.page.url()), expected = new URL(url);
      return { available: actual.origin === expected.origin && actual.pathname === expected.pathname && await held.page.locator('.booklist-main .readlist-view').count() > 0 };
    } catch { return { available: false }; }
  }

  async search(query, filters, pageNumber = 1) {
    const base = this.getSettings().site;
    if (this.demo) {
      const books = demoBooks(base).filter(b => (!query || `${b.title} ${b.author}`.toLowerCase().includes(query.toLowerCase())) && (!filters.format || b.format === filters.format) && (!filters.language || b.language === filters.language) && (!filters.yearFrom || +b.year >= +filters.yearFrom) && (!filters.yearTo || +b.year <= +filters.yearTo));
      return { books: pageNumber === 1 ? books : [], page: pageNumber, hasNext: false, source: 'demo' };
    }
    const context = await this.browser(); this.active++;
    let page, retained = false;
    try {
      const target = buildSearchUrl(base, query, filters, pageNumber);
      let response;
      if (this.recoveryPage && !this.recoveryPage.isClosed() && this.recoveryPage.url() === target) {
        page = this.recoveryPage; this.recoveryPage = null;
        if (this.backgroundMode()) await this.hideWindow(page);
      } else {
        page = await this.operationPage(context);
        response = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 });
      }
      await this.checkPage(page);
      if (response && !response.ok()) throw new Error(`网站返回 HTTP ${response.status()}，请检查站点地址或登录状态`);
      await page.locator('z-bookcard, .book-item, .resItemBox, a[href*="/book/"]').first().waitFor({ timeout: 7000 }).catch(() => {});
      const result = await page.evaluate(extractBooksDom);
      const seen = new Set();
      const books = result.books.filter(b => { const url = new URL(b.url); if (url.origin !== new URL(base).origin || seen.has(url.pathname)) return false; seen.add(url.pathname); b.id = url.pathname; return true; });
      if (!books.length && !/nothing found|no (?:books|results|matches)|未找到|没有找到|暂无结果|搜索结果.*0/i.test(result.body)) throw new Error('未能识别搜索结果：网站可能要求登录，或页面结构已变化。请打开登录浏览器检查；当前适配器需要真实站点联调。');
      this.sessionMessage = '搜索成功，正在使用当前浏览器会话。';
      return { books, page: pageNumber, hasNext: result.hasNext, source: 'website', warning: '筛选参数已传递给网站；缺失的书籍元数据请在详情页核对。' };
    } catch (error) { retained = await this.holdForUser(page, error); throw error; }
    finally { this.active--; if (!retained) await closePage(page); }
  }

  async importBooklist(value, { signal, onProgress, resume }) {
    const url = validateBooklistUrl(value, this.getSettings().site);
    if (this.demo) {
      const books = demoBooks(this.getSettings().site);
      const slug = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).at(-1) || '').replace(/\.html?$/i, '');
      const title = slug || '演示网站书单';
      await onProgress({ title, books, pages: 1 }); return { title, books, pages: 1, checkpoint: null };
    }
    return importBooklistPages(this, url, { signal, onProgress, resume });
  }

  async download(book, directory, signal, onProgress, { resumeProbe = false } = {}) {
    await mkdir(directory, { recursive: true });
    if (signal.aborted) throw new Error('已取消');
    if (!this.demo) {
      const existing = await findExistingDownload(directory, book);
      if (existing) {
        onProgress({ state: 'completed', message: '文件已存在，已跳过下载', receivedBytes: existing.bytes, totalBytes: existing.bytes, percent: 100 });
        return existing;
      }
    }
    if (this.demo) {
      const filename = await reserveFilename(directory, bookFilename(book, '', { demo: true }));
      try {
        await writeFile(path.join(directory, filename), `演示下载占位文件（不是电子书）\n${book.title}\n${book.author}\n此文件仅用于验证下载队列和保存流程。\n`);
      } catch (error) { await unlink(path.join(directory, filename)).catch(() => {}); throw error; }
      onProgress('演示文件已保存');
      return { filename, bytes: (await stat(path.join(directory, filename))).size };
    }
    const context = await this.browser(); this.active++;
    let page, download, savedPath, saveTask, watch, retained = false, directRoute, chromeFallback = false;
    const cancel = () => { download?.cancel().catch(() => {}); void closePage(page); };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted) throw new Error('已取消');
      let response, hold;
      if (this.canReuseDownloadPage(book.url)) {
        // Claim synchronously: parallel tasks must not use the same recovered tab.
        page = this.recoveryPage; this.recoveryPage = null;
        if (this.backgroundMode()) await this.hideWindow(page);
        // Keep manually verified documents intact. A quota hold, however, contains a
        // snapshot of the old allowance even after a separate probe found new quota.
        hold = this.quotaPages.get(page);
        if (hold) {
          this.quotaPages.delete(page);
          await this.checkPage(page);
          onProgress('正在刷新书籍页面，核对最新下载额度…');
          await page.setExtraHTTPHeaders({ 'Cache-Control': 'no-cache' });
          response = await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
          await this.checkPage(page);
        }
      } else {
        page = await this.operationPage(context);
        if (resumeProbe) await page.setExtraHTTPHeaders({ 'Cache-Control': 'no-cache' });
        response = await page.goto(book.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      }
      if (response?.status() === 429) throw downloadHttpError(429, { retryAfter: response.headers()['retry-after'] });
      if (hold && (!response?.ok() || !sameBookPage(page.url(), book.url))) throw hold;
      const initialLimit = await downloadLimitOnPage(page);
      if (hold?.quota || (resumeProbe && response?.ok() && initialLimit?.quota)) {
        await this.checkPage(page);
        const { quota, exhausted } = await readSettledQuota(page);
        await this.checkPage(page);
        if (await needsLogin(page)) throw Object.assign(new Error('网站要求登录，请在登录浏览器中处理后手动继续。'), { code: 'LOGIN_REQUIRED', needsUser: true });
        if (exhausted) throw exhausted;
        if (!quota || !sameBookPage(page.url(), book.url)) throw hold || initialLimit;
      } else if (initialLimit) throw initialLimit;
      await this.checkPage(page);
      await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
      const checkAccess = async () => {
        const limit = await downloadLimitOnPage(page);
        if (limit) throw limit;
        await this.checkPage(page);
      };
      let button;
      try { button = await findDownloadButton(page, { timeoutMs: 15000, checkAccess }); }
      catch (error) {
        if (error.needsUser || error.code) throw error;
        if (response?.status() !== 503) throw error;
        await page.waitForTimeout(1500);
        response = await page.reload({ waitUntil: 'domcontentloaded', timeout: 45000 });
        const refreshedLimit = await downloadLimitOnPage(page);
        if (refreshedLimit) throw refreshedLimit;
        await this.checkPage(page);
        await page.waitForLoadState('load', { timeout: 10000 }).catch(() => {});
        button = await findDownloadButton(page, { timeoutMs: 15000, checkAccess });
      }
      // Start download-response monitoring only after the usable detail page is ready.
      // The site may render a valid detail page with an anomalous HTTP 503 status.
      const observedQuota = dailyQuotaFromText(await page.evaluate(extractDownloadLimitNotice));
      if (observedQuota?.limit) this.lastKnownQuotaLimit = observedQuota.limit;
      const requestHeaders = {
        'user-agent': await page.evaluate(() => navigator.userAgent),
        'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        referer: page.url(),
      };
      let armDirectRoute = false, resolveDirect;
      const directTransfer = new Promise(resolve => { resolveDirect = resolve; });
      directRoute = async route => {
        const request = route.request();
        try {
          if (armDirectRoute && request.isNavigationRequest() && new URL(request.url()).origin !== new URL(book.url).origin) {
            armDirectRoute = false;
            resolveDirect({ url: request.url(), headers: request.headers() });
            await route.abort('aborted');
            return;
          }
        } catch { /* Let malformed or closing requests continue normally. */ }
        await route.fallback().catch(() => {});
      };
      await page.route('**/*', directRoute);
      onProgress('正在排队等待请求文件…');
      const outcome = await this.runBrowserTransfer(async () => {
        if (signal.aborted) throw new Error('已取消');
        const limit = await downloadLimitOnPage(page);
        if (limit) throw limit;
        watch = watchDownload(context, page, { ...this.downloadTimeouts, checkLimit: async tab => {
          const limit = await downloadLimitOnPage(tab, { allowCounter: false });
          if (limit) return limit;
          try { await this.checkPage(tab); }
          catch (error) { if (error.needsUser) return error; throw error; }
          return null;
        } });
        // Directory-wide file polling cannot associate a GUID with this book.
        // In particular, a late download from a timed-out attempt can otherwise
        // make a new request incorrectly display "saving" and someone else's bytes.
        armDirectRoute = true;
        onProgress('正在请求文件…');
        return waitForDownloadStart({
          page, context, signal, watch, directTransfer,
          timeoutMs: this.downloadTimeouts?.startTimeoutMs,
          trigger: () => button.click({ noWaitAfter: true, timeout: 120000 }),
        });
      }, signal);
      download = outcome.download;
      if (signal.aborted) { await download?.cancel(); throw new Error('已取消'); }
      onProgress('正在传输文件…');
      watch.startTransfer();
      const suggested = download?.suggestedFilename() || '';
      if (/\.(html?|aspx?|php)$/i.test(suggested)) throw new Error('网站返回了网页而非电子书，请检查登录或下载额度');
      const filename = await reserveFilename(directory, bookFilename(book, suggested));
      savedPath = path.join(directory, filename);
      await page.unroute('**/*', directRoute).catch(() => {}); directRoute = null;
      let info;
      if (outcome.direct) {
        Object.assign(requestHeaders, outcome.direct.headers || {});
        for (const name of Object.keys(requestHeaders)) if (!['accept', 'accept-language', 'cookie', 'referer', 'user-agent'].includes(name.toLowerCase())) delete requestHeaders[name];
        await watch.dispose(); watch = null;
        let directFailure;
        try {
          saveTask = this.transferHttp({ url: outcome.direct.url, destination: savedPath, headers: requestHeaders, signal, onProgress });
          info = await saveTask;
        } catch (error) {
          if (!isDownloadNetworkError(error) || signal.aborted) throw error;
          directFailure = error;
        }
        if (!info) {
          chromeFallback = true;
          const code = directFailure?.cause?.cause?.code || directFailure?.cause?.code || directFailure?.code;
          const diagnostic = /^[A-Z][A-Z0-9_]{1,80}$/.test(code || '') ? code : '网络连接异常';
          onProgress(`直连失败（${diagnostic}），正在排队通过 Chrome 稳定传输文件…`);
          if (process.env.DOWNLOAD_DIAGNOSTICS === '1') console.log('DOWNLOAD_DIRECT_FALLBACK', JSON.stringify({ host: new URL(outcome.direct.url).hostname, code: diagnostic }));
          info = await this.runChromeTransfer(async () => {
            if (signal.aborted) throw new Error('已取消');
            saveTask = downloadWithBrowserStream({
              context,
              page,
              url: outcome.direct.url,
              destination: savedPath,
              signal,
              onProgress,
              timeouts: this.downloadTimeouts,
            });
            return saveTask;
          }, signal);
        }
      } else {
        onProgress({ state: 'inProgress', message: 'Chrome 正在传输文件，等待浏览器报告完成…', transferStarted: true, receivedBytes: 0, totalBytes: 0, percent: null });
        saveTask = download.saveAs(savedPath);
        await watch.race(saveTask);
        const failure = await watch.race(download.failure());
        if (failure) throw new Error(failure);
        info = await stat(savedPath);
      }
      if (!info.size) throw new Error('下载的文件为空');
      const completed = { state: 'completed', message: '文件已保存', receivedBytes: info.size, totalBytes: info.size, percent: 100 };
      onProgress(completed);
      return { filename, bytes: info.size };
    } catch (error) {
      let failure = watch?.error || error;
      if (/net::ERR_TOO_MANY_REDIRECTS\b/.test(failure.message)) {
        failure = Object.assign(new Error('网站出现重复跳转，无法打开下载页面。请点击“打开登录浏览器”检查网站提示，确认访问恢复后再继续下载。'), { code: 'SITE_ACCESS_DENIED', needsUser: true });
      }
      await download?.cancel().catch(() => {});
      await saveTask?.catch(() => {});
      if (savedPath) await unlink(savedPath).catch(() => {});
      if (signal.aborted) throw new Error('已取消');
      if (!failure.needsUser && page && !page.isClosed()) {
        try { await this.checkPage(page); }
        catch (accessError) { if (accessError.needsUser) failure = accessError; }
      }
      if (/Target page, context or browser has been closed/.test(failure.message)) {
        const phase = chromeFallback ? 'Chrome 兜底传输' : '下载页面处理';
        throw new Error(`${phase}期间页面意外关闭，文件未保存（原始错误：${failure.message}）。请重新打开登录浏览器后重试。`);
      }
      retained = await this.holdForUser(page, failure);
      if (/Timeout/.test(failure.name)) throw new Error('下载等待超时：请在登录浏览器中检查额度、验证页面或下载按钮是否跳转到其他页面');
      throw failure;
    } finally { if (directRoute) await page?.unroute('**/*', directRoute).catch(() => {}); await watch?.dispose(); signal.removeEventListener('abort', cancel); this.active--; if (!retained) await closePage(page); }
  }

  async close() { await this.context?.close(); this.context = null; this.lastKnownQuotaLimit = null; }
}
