import path from 'node:path';
import { browserMode, downloadConcurrency, downloadDirectoryPath, siteUrl } from './utils.js';
import { browserPreference } from './browser-config.js';
import { booklistPageSeconds } from './booklist.js';

export function planSettingsUpdate(current, input, { busy = false, queued = false } = {}) {
  const updated = {
    ...current,
    site: siteUrl(input.site ?? current.site),
    browser: browserPreference(input.browser ?? current.browser),
    browserMode: browserMode(input.browserMode ?? current.browserMode),
    downloadDirectory: downloadDirectoryPath(input.downloadDirectory ?? current.downloadDirectory),
    downloadConcurrency: downloadConcurrency(input.downloadConcurrency ?? current.downloadConcurrency),
    booklistPageSeconds: booklistPageSeconds(input.booklistPageSeconds ?? current.booklistPageSeconds),
  };
  const siteChanged = updated.site !== current.site;
  const browserChanged = updated.browser !== current.browser || updated.browserMode !== current.browserMode;
  const directoryChanged = path.resolve(updated.downloadDirectory) !== path.resolve(current.downloadDirectory);
  const concurrencyOnly = !siteChanged && !browserChanged && !directoryChanged;
  if (!concurrencyOnly) {
    if (busy) throw new Error('请等待当前搜索、书单读取或下载结束后修改站点、目录或浏览器；可以单独调整同时下载数');
    if (queued) throw new Error('已有待下载任务，暂不能修改站点、目录或浏览器；可以单独调整同时下载数');
  }
  return { updated, concurrencyOnly, siteChanged };
}
