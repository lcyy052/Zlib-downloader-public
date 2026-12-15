import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { planSettingsUpdate } from '../src/settings-update.js';
const current = { site: 'https://fixture.example', browser: 'chrome', browserMode: 'background', downloadDirectory: path.join(os.tmpdir(), 'fixture-books'), downloadConcurrency: 3, quotaAutoResume: true };

test('concurrency-only changes are allowed with running and queued downloads', () => {
  const plan = planSettingsUpdate(current, { ...current, downloadConcurrency: 1 }, { busy: true, queued: true });
  assert.equal(plan.concurrencyOnly, true);
  assert.deepEqual(plan.updated, { ...current, downloadConcurrency: 1, booklistPageSeconds: 4 });
  assert.equal(planSettingsUpdate(current, { site: current.site + '/', downloadConcurrency: 2 }, { queued: true }).concurrencyOnly, true);
});

test('booklist pacing is validated and can change while other work runs', () => {
  assert.equal(planSettingsUpdate(current, { booklistPageSeconds: 8 }, { busy: true }).updated.booklistPageSeconds, 8);
  for (const value of [0, 2, 3.5, 121, '4']) assert.throws(() => planSettingsUpdate(current, { booklistPageSeconds: value }), /书单翻页间隔/);
});
test('pending jobs still protect site, directory and browser changes', () => {
  for (const input of [{ site: 'https://other.example' }, { browser: 'edge' }, { browserMode: 'visible' }, { downloadDirectory: path.join(os.tmpdir(), 'other-books') }]) {
    assert.throws(() => planSettingsUpdate(current, input, { queued: true }), /可以单独调整/);
    assert.throws(() => planSettingsUpdate(current, input, { busy: true }), /结束后修改/);
    assert.equal(planSettingsUpdate(current, input).concurrencyOnly, false);
  }
});
test('invalid concurrency never bypasses validation and unrelated settings are preserved', () => {
  for (const value of [0, 4, 1.5, 'bad']) assert.throws(() => planSettingsUpdate(current, { downloadConcurrency: value }), /同时下载数/);
  assert.equal(planSettingsUpdate(current, { downloadConcurrency: 1 }).updated.quotaAutoResume, true);
});
