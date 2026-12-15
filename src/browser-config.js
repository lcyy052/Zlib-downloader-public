import path from 'node:path';
import { access, readFile } from 'node:fs/promises';
import { atomicJson } from './utils.js';

// Chromium's partial download bubble can appear outside an offscreen window.
// Only edit this application's dedicated profile before launching its browser.
export async function suppressDownloadBubble(profile) {
  const file = path.join(profile, 'Default', 'Preferences');
  let preferences = {};
  try { preferences = JSON.parse(await readFile(file, 'utf8')); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error('专用浏览器配置损坏，请先备份并检查 Preferences 文件');
    if (error.code !== 'ENOENT') throw error;
  }
  const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!object(preferences) || (preferences.download_bubble !== undefined && !object(preferences.download_bubble))) {
    throw new Error('专用浏览器配置格式异常，请先备份并检查 Preferences 文件');
  }
  if (preferences.download_bubble?.partial_view_enabled === false) return;
  preferences.download_bubble = { ...preferences.download_bubble, partial_view_enabled: false };
  await atomicJson(file, preferences, { backup: true });
}

export function browserPreference(value = 'chrome') {
  if (!['chrome', 'edge', 'auto'].includes(value)) throw new Error('请选择 Chrome、Edge 或自动选择浏览器');
  return value;
}

export function browserCandidates(preference = 'chrome', env = process.env) {
  browserPreference(preference);
  const chrome = [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Google/Chrome/Application/chrome.exe'),
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  ].filter(Boolean).map(executablePath => ({ executablePath, name: 'Chrome', profile: 'browser-profile-chrome' }));
  const edge = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Microsoft/Edge/Application/msedge.exe'),
    '/usr/bin/microsoft-edge', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  ].filter(Boolean).map(executablePath => ({ executablePath, name: 'Edge', profile: 'browser-profile' }));
  if (env.BROWSER_PATH) return [{ executablePath: env.BROWSER_PATH, name: '自定义浏览器', profile: 'browser-profile-custom' }];
  return preference === 'chrome' ? chrome : preference === 'edge' ? edge : [...chrome, ...edge];
}

export async function resolveBrowser(preference, { env = process.env, exists = access } = {}) {
  for (const candidate of browserCandidates(preference, env)) {
    try { await exists(candidate.executablePath); return candidate; } catch {}
  }
  throw new Error(env.BROWSER_PATH ? 'BROWSER_PATH 指定的浏览器不存在，请检查路径' : `未找到${preference === 'edge' ? ' Edge' : preference === 'chrome' ? ' Chrome' : ' Chrome 或 Edge'}，请安装浏览器或在站点设置中更改浏览器选择`);
}

export function pageAccessProblem(title, body, url) {
  // A rejected challenge can retain the verification page title. Its explicit
  // decision must win over generic prompts such as "Just a moment".
  const denied = /无法授权此次访问|无法授予此次访问|此请求无法继续/.test(body)
    || /^\s*(?:access denied|forbidden|(?:we (?:cannot|can't)|unable to) authori[sz]e (?:this|your) (?:access|request))/i.test(body);
  if (denied) return { code: 'SITE_ACCESS_DENIED', message: '网站已明确拒绝本次访问，已保留页面。请按页面提示联系网站并提供参考编号，确认网站恢复访问后再继续下载。' };
  const verification = /just a moment|checking your browser|verify you are human|attention required|验证您是真人|安全验证/i.test(`${title}\n${body}`)
    || /\bDiamWall\b/i.test(body) && /只差一次点击|连接会经过一次简短的验证|one click away|one more step|(?:short|quick) verification/i.test(body);
  if (verification) return { code: 'SITE_VERIFICATION_REQUIRED', message: '网站需要人工验证，已保留当前页面。请点击“打开登录浏览器”，手动完成页面上的验证并保持该页面打开，再回软件继续下载。' };
  // DiamWall can put its name only in the footer of a generic redirect page.
  // Require a gateway title as well, so a book mentioning it is not blocked.
  const firewallRedirect = /^\s*30[1278]\s+(?:temporary redirect|moved|found|permanent redirect)/i.test(title) && /\bDiamWall\b/i.test(body);
  if (firewallRedirect || /access denied|forbidden|diamwall/i.test(title) || /^\s*(access denied|forbidden)\b/i.test(body)) return { code: 'SITE_ACCESS_DENIED', message: '网站防护系统拒绝或反复重定向请求，已保留当前页面。请点击“打开登录浏览器”查看提示；完成验证或确认网站恢复后，再点击“开始 / 继续下载”。' };
  if (/\/login(?:[/?]|$)/.test(new URL(url).pathname)) return { code: 'LOGIN_REQUIRED', message: '网站要求登录，已保留登录页面。请在工具打开的浏览器中完成登录，然后重试。' };
  return null;
}
