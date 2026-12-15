export function validateBooklistUrl(value, base) {
  const url = new URL(value);
  if (url.origin !== new URL(base).origin || url.username || url.password || !/^\/booklist\/\d+\/[\w-]+(?:\/|$)/.test(url.pathname)) throw new Error('请粘贴当前站点的完整书单链接，例如 /booklist/123/example/list.html');
  url.hash = ''; url.search = '';
  return url.href;
}

export function booklistPageSeconds(value = 4) {
  if (!Number.isInteger(value) || value < 3 || value > 120) throw new Error('书单翻页间隔必须为 3–120 秒的整数');
  return value;
}

export function assertBooklistResume(job, site, now = Date.now()) {
  if (!job || job.complete || !job.checkpoint || job.checkpoint.url !== validateBooklistUrl(job.url, site)) throw new Error('此记录没有可用的读取断点，请重新读取书单');
  const retryAt = Date.parse(job.checkpoint.retryAt);
  if (retryAt > now) throw new Error(`网站要求等待，请在 ${new Date(retryAt).toLocaleString('zh-CN')} 后继续读取书单`);
  return job;
}

export function summarizeJobs(jobs) {
  const counts = Object.fromEntries(['queued', 'running', 'completed', 'failed', 'cancelled'].map(status => [status, jobs.filter(j => j.status === status).length]));
  const finished = counts.completed + counts.failed + counts.cancelled;
  return { total: jobs.length, ...counts, finished, percent: jobs.length ? Math.round(finished / jobs.length * 100) : 0 };
}

export function summarizeBatches(jobs) {
  const groups = new Map();
  for (const job of jobs) for (const source of job.sources || []) {
    if (!groups.has(source.id)) groups.set(source.id, { ...source, states: [], jobs: [] });
    const group = groups.get(source.id);
    group.states.push(source.state || 'active');
    group.jobs.push(job);
  }
  return [...groups.values()].map(({ jobs, states, ...source }) => ({
    ...source,
    state: states.every(state => state === 'cancelled') ? 'cancelled' : states.some(state => state === 'active') ? 'active' : 'paused',
    ...summarizeJobs(jobs),
  }));
}
