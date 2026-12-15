import test from 'node:test';
import assert from 'node:assert/strict';
import { validateBooklistUrl, summarizeJobs, assertBooklistResume } from '../src/booklist.js';

test('booklist import accepts only same-site booklists and strips search filters', () => {
  const base = 'https://zh.z-library.sk';
  assert.equal(validateBooklistUrl(`${base}/booklist/123/example/list.html?search=foo#top`, base), `${base}/booklist/123/example/list.html`);
  for (const value of ['https://other.example/booklist/1/x/test', `${base}/s/books`, `${base}/book/1/hash`]) assert.throws(() => validateBooklistUrl(value, base));
});

test('resume rejects missing checkpoints, changed sites and unexpired cooldowns', () => {
  const url = 'https://fixture.example/booklist/1/hash/list.html';
  const job = { url, checkpoint: { url, retryAt: new Date(200000).toISOString() } };
  assert.throws(() => assertBooklistResume(job, 'https://fixture.example', 100000), /网站要求等待/);
  assert.equal(assertBooklistResume(job, 'https://fixture.example', 200000), job);
  assert.throws(() => assertBooklistResume(job, 'https://other.example', 300000));
  assert.throws(() => assertBooklistResume({ ...job, checkpoint: null }, 'https://fixture.example'), /没有可用/);
  assert.throws(() => assertBooklistResume({ ...job, complete: true }, 'https://fixture.example'), /没有可用/);
});
test('processed progress counts failures separately from successful downloads', () => {
  const summary = summarizeJobs([{ status: 'completed' }, { status: 'failed' }, { status: 'running' }, { status: 'queued' }]);
  assert.equal(summary.percent, 50); assert.equal(summary.completed, 1); assert.equal(summary.failed, 1); assert.equal(summary.finished, 2);
});
