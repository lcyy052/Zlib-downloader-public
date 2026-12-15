import { setTimeout as delay } from 'node:timers/promises';
import { extractBooksDom } from './book-extract.js';
import { pageAccessProblem } from './browser-config.js';
import { booklistPageSeconds } from './booklist.js';
import { booklistPageState, booklistResponseInfo, booklistApiCursor, booklistRequestCursor, fetchBooklistApiPage, booklistApiRecords, readBooklistResponse, booklistRetryAt } from './booklist-pagination.js';

// The caller owns the job identity and persists every awaited progress update.
export async function importBooklistPages(provider, url, { signal, onProgress, resume }) {
  const saved = resume?.checkpoint;
  if (saved && saved.url !== url) throw new Error('读取断点不属于当前书单');
  if (Date.parse(saved?.retryAt) > Date.now()) throw new Error('网站要求等待，尚未到继续读取时间');
  let cursor = saved?.cursor ? booklistRequestCursor(saved.cursor.url, saved.cursor, url) : null;
  let title = resume?.title || '网站书单', pages = resume?.pages || 0, sourceTotal = saved?.sourceTotal ?? null;
  const checkpoint = { url, cursor, sourceTotal, retryAt: null };
  let resumable = true;
  const all = new Map((resume?.books || []).map(book => [book.id, book]));
  const snapshot = () => ({ title: title.trim(), books: [...all.values()], pages, sourceTotal, checkpoint: resumable && (cursor || pages <= 1) ? { ...checkpoint, cursor } : null });
  const progress = async message => { await onProgress({ ...snapshot(), message }); };
  const complete = () => ({ ...snapshot(), checkpoint: null,
    warning: sourceTotal !== null && sourceTotal !== all.size ? `网站标示 ${sourceTotal} 条，实际返回 ${all.size} 本。已读取至分页末尾；数量差异来自网站返回结果，不能保证未返回的条目可访问。` : '' });
  const merge = books => {
    for (const book of books) {
      const target = new URL(book.url);
      if (target.origin !== new URL(url).origin || !/^\/book\//.test(target.pathname)) throw new Error('书单返回了无效书籍链接，已保留读取结果');
      all.set(target.pathname, { ...book, id: target.pathname });
    }
    if (all.size >= 5000) throw new Error('书单已读取 5000 本，达到单次上限；可下载已读取部分');
  };
  let page, retained = false, requested, nativeTarget = null;
  const context = await provider.browser(); provider.active++;
  const stop = () => { void page?.close().catch(() => {}); };
  const listId = new URL(url).pathname.split('/')[2];
  const paginationRoute = `**/papi/booklist/${listId}/get-books/*`;
  const routePagination = async route => {
    const request = route.request();
    const fields = { method: request.method(), body: request.postData(), headers: request.headers() };
    let observed;
    try { observed = booklistRequestCursor(request.url(), fields, url); }
    catch { await route.fallback(); return; }
    // Let the site's own renderer consume the requested saved page. This also
    // works after restart when its freshly loaded button would request page 2.
    requested = nativeTarget ? booklistRequestCursor(nativeTarget.url, fields, url) : observed;
    cursor = requested;
    await route.fallback({ url: requested.url });
  };
  signal.addEventListener('abort', stop, { once: true });
  try {
    signal.throwIfAborted();
    const held = provider.booklistRecovery;
    provider.booklistVerificationUrl = null;
    let documentResponse;
    if (held?.url === url && !held.page.isClosed()) {
      page = held.page;
      await provider.checkPage(page);
      if (new URL(page.url()).pathname !== new URL(url).pathname || !await page.locator('.booklist-main .readlist-view').count()) documentResponse = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    } else {
      if (held && !held.page.isClosed()) await held.page.close();
      page = await provider.operationPage(context);
      documentResponse = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    }
    if (documentResponse?.status() === 429) {
      checkpoint.retryAt = booklistRetryAt(documentResponse.headers()['retry-after']);
      throw Object.assign(new Error('网站限制书单请求（HTTP 429），已保存读取进度'), { code: 'BOOKLIST_RATE_LIMITED', httpStatus: 429 });
    }
    if (documentResponse?.status() >= 400 && documentResponse.headers()['retry-after']) checkpoint.retryAt = booklistRetryAt(documentResponse.headers()['retry-after']);
    await provider.checkPage(page);
    if (new URL(page.url()).origin !== new URL(url).origin || new URL(page.url()).pathname !== new URL(url).pathname) throw new Error('书单页面发生跳转，请确认书单可访问并已登录');
    const root = page.locator('.booklist-main .readlist-view').first();
    try { await root.waitFor({ state: 'attached', timeout: 12000 }); }
    catch (error) {
      if (documentResponse?.status() >= 400) throw Object.assign(new Error(`打开书单失败（HTTP ${documentResponse.status()}）`), { code: 'BOOKLIST_HTTP_ERROR', httpStatus: documentResponse.status() });
      throw error;
    }
    if (!cursor) {
      title = await page.locator('.booklist-header__title-value').first().textContent().catch(() => null) || (await page.title()).split(/—|\|/)[0].trim();
      merge((await page.evaluate(extractBooksDom, { booklist: true })).books);
      pages = Math.max(pages, 1);
    }
    await progress(`已读取 ${all.size} 本，准备继续加载…`);
    await page.route(paginationRoute, routePagination);
    for (let round = 0; round < 1500; round++) {
      signal.throwIfAborted();
      await provider.checkPage(page);
      const more = page.locator('.booklist-main .page-load-more').first();
      if (await more.count() && !await more.isVisible()) await more.waitFor({ state: 'visible', timeout: 2000 }).catch(() => {});
      const apiMode = Boolean(cursor) && (!await more.count() || !await more.isVisible());
      if (!apiMode) {
        if (!await more.count()) return complete();
        if (!await more.isVisible()) return complete();
      }
      const seconds = booklistPageSeconds(provider.getSettings().booklistPageSeconds);
      await progress(`已读取 ${all.size} 本，${seconds} 秒后加载下一批…`);
      await (provider.waitForBooklistPage ? provider.waitForBooklistPage(seconds * 1000, signal) : delay(seconds * 1000, undefined, { signal }));
      signal.throwIfAborted();
      let status, text, retryAfter;
      const before = apiMode ? 0 : (await page.evaluate(booklistPageState)).count;
      nativeTarget = apiMode ? null : cursor;
      if (apiMode) {
        const raw = await page.evaluate(fetchBooklistApiPage, { ...cursor, timeoutMs: provider.booklistPageTimeoutMs || 30000 });
        ({ status, text, retryAfter } = raw);
      } else {
        requested = null;
        const pending = page.waitForResponse(response => {
          try { return new URL(response.url()).origin === new URL(url).origin && new URL(response.url()).pathname.startsWith(`/papi/booklist/${listId}/get-books/`); } catch { return false; }
        }, { timeout: provider.booklistPageTimeoutMs || 30000 });
        const [response] = await Promise.all([pending, more.click({ timeout: 10000 })]);
        status = response.status(); retryAfter = response.headers()['retry-after'];
        text = status === 429 ? '' : await readBooklistResponse(response, provider.booklistPageTimeoutMs || 30000);
        cursor = requested || booklistRequestCursor(response.url(), { method: response.request().method(), body: response.request().postData(), headers: response.request().headers() }, url);
      }
      if (status === 429) {
        checkpoint.retryAt = booklistRetryAt(retryAfter);
        throw Object.assign(new Error('网站限制书单请求（HTTP 429），已保存读取进度'), { code: 'BOOKLIST_RATE_LIMITED', httpStatus: 429 });
      }
      if (status >= 400 && retryAfter) checkpoint.retryAt = booklistRetryAt(retryAfter);
      const info = booklistResponseInfo(text);
      if (!info.pagination) {
        const responseTitle = text.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '';
        const problem = pageAccessProblem(responseTitle, text.replace(/<[^>]*>/g, ' '), page.url());
        if (problem || [401, 403].includes(status)) {
          provider.booklistVerificationUrl = url;
          throw Object.assign(new Error('网站需要登录、人工验证或已拒绝访问。请点击“打开登录浏览器”按页面提示处理，完成后点击“继续读取书单”。'), problem || { code: status === 401 ? 'LOGIN_REQUIRED' : 'SITE_ACCESS_DENIED' }, { needsUser: true });
        }
      }
      if (status < 200 || status >= 300) {
        throw Object.assign(new Error(`加载后续书籍失败（HTTP ${status}），已保留断点`), { code: 'BOOKLIST_HTTP_ERROR', httpStatus: status });
      }
      if (info.malformedJson) throw Object.assign(new Error('分页响应未完整接收，已保留断点'), { code: 'BOOKLIST_RESPONSE_FAILED' });
      if (info.error) throw new Error(`分页接口返回错误：${info.error}，已保留读取结果`);
      if (info.pagination) {
        if (info.pagination.current !== cursor.page) throw new Error('分页接口未推进到指定页，已保留读取结果');
        if (!info.pagination.lastPage && !info.pagination.nextPage) throw new Error('后续分页缺少有效的页码信息，已保留读取结果');
        let returnedBooks = info.bookCount === 0 ? [] : null;
        if (!apiMode && info.bookCount > 0) {
          // API record fields are not the public card DOM contract. Prefer the
          // site's renderer rather than rejecting a payload it can display.
          try {
            await page.waitForFunction(booklistPageState, { before, requireGrowth: true, minimumGrowth: info.bookCount }, { timeout: provider.booklistPageTimeoutMs || 30000 });
            const dom = await page.evaluate(extractBooksDom, { booklist: true });
            const state = await page.evaluate(booklistPageState);
            if (state.count >= before + info.bookCount && dom.books.length === state.count) returnedBooks = dom.books;
          } catch (error) { if (signal.aborted) throw error; }
        }
        if (!returnedBooks) {
          const records = booklistApiRecords(text, url);
          const htmlBooks = records.html ? (await page.evaluate(extractBooksDom, { html: records.html })).books : [];
          if (records.books.length + htmlBooks.length !== records.expected) throw new Error('后续分页的部分书籍无法识别，已保留读取结果');
          returnedBooks = [...records.books, ...htmlBooks];
        }
        merge(returnedBooks);
        pages = Math.max(pages, info.pagination.current);
        sourceTotal = info.pagination.totalItems ?? sourceTotal;
        checkpoint.sourceTotal = sourceTotal;
        if (info.pagination.lastPage) return complete();
        cursor = booklistApiCursor(cursor.url, cursor, cursor.page, info.pagination.nextPage);
      } else {
        // Legacy HTML fragments rely on the website's own DOM and end button.
        // Without pagination metadata, a restarted browser cannot infer EOF.
        if (apiMode) { resumable = false; throw new Error('该分页未返回可恢复的页码信息，已保留结果；请重新读取书单'); }
        if (info.emptyEnd) return complete();
        try {
          await page.waitForFunction(booklistPageState, { before, requireGrowth: info.requireGrowth }, { timeout: provider.booklistPageTimeoutMs || 30000 });
        } catch {
          // Preserve a live DOM checkpoint as well as the observed request.
          throw Object.assign(new Error('分页响应已收到，但书籍内容未正常更新，已保留读取结果'), { code: 'BOOKLIST_PAGE_TIMEOUT' });
        }
        merge((await page.evaluate(extractBooksDom, { booklist: true })).books);
        pages++;
        cursor = null;
      }
      await progress(`已读取 ${all.size} 本，已保存读取进度`);
    }
    throw new Error('书单加载次数达到上限，已保留读取结果');
  } catch (error) {
    const failure = signal.aborted ? new Error('已停止读取书单') : error;
    if (/net::ERR_TOO_MANY_REDIRECTS\b/.test(failure.message)) Object.assign(failure, { code: 'SITE_ACCESS_DENIED', needsUser: true });
    if (failure.needsUser) failure.message = '网站需要登录、人工验证或恢复访问，已保留当前页面和读取进度。';
    if (page && !page.isClosed() && !signal.aborted) {
      provider.booklistRecovery = { url, page };
      retained = true;
      if (failure.needsUser) await provider.holdForUser(page, failure);
    }
    await progress(failure.message);
    throw failure;
  } finally {
    signal.removeEventListener('abort', stop);
    await page?.unroute(paginationRoute, routePagination).catch(() => {});
    provider.active--;
    if (!retained && page && !page.isClosed()) await page.close().catch(() => {});
    if (!retained && provider.booklistRecovery?.page === page) provider.booklistRecovery = null;
    if (!retained && provider.recoveryPage === page) provider.recoveryPage = null;
  }
}
