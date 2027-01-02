import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createInitialState} from 'acp-kernel';
import {SessionStore} from '../src/persist.ts';
import type {Session} from '../src/session.ts';
import {rmrf} from './tmp-rm.ts';

process.env.BILI_PERSIST_ZSTD = '0';

const CLAMP = {raw: 64000, capped: 8192, window: 128000, planningInput: 96000, ledgerFloor: 2048, at: 1700000001234};

function session(id: string): Session {
  return {
    id,
    meta: {protocol: 'anthropic', upstreamOrigin: 'http://synthetic.invalid'},
    stats: {
      requests: 2, tokensSaved: 0, inputTokens: 100, cachedTokens: 0, outputTokens: 20,
      cacheSamples: 1, lastInputTokens: 90000, contextTokens: 90000, compressCreditTokens: 0,
      overflowRearms: 2,
      lastInputTokensModel: 'synthetic-model-a',
      lastUsagePayloadUpper: 96000,
      lastOutputClamp: {...CLAMP},
      contextEstimateTokens: 91000,
      contextEstimateCalibrated: true,
    },
    metadata: {},
    createdAt: 1700000000000,
    lastSeen: 1700000001000,
    state: createInitialState(),
    blockContents: new Map(),
    inFlight: 0,
    persisted: false,
  };
}

function findEnvelope(dir: string, id: string): string {
  const files = readdirSync(dir, {recursive: true}).filter(x => typeof x === 'string' && x.endsWith('.json'));
  const file = files.map(x => path.join(dir, String(x))).find(x => {
    const raw = JSON.parse(readFileSync(x, 'utf8'));
    return (raw.payload ?? raw).id === id;
  });
  assert.ok(file, 'fixture must have written its session envelope');
  return file;
}

for (const mode of ['full', 'shadow']) {
  test(`#9854 cold load restores the six persisted stats fields (${mode})`, async () => {
    process.env.BILI_STORAGE_UNIFIED = mode;
    const dir = mkdtempSync(path.join(tmpdir(), 'bili-cold-load-9854-'));
    process.env.BILI_CONFIG_FILE = path.join(dir, 'absent-config');
    const original = session('cold-load-9854');
    let store = new SessionStore({dir, enabled: true, debounceMs: 1});
    try {
      await store.writeNow(original);
      store.closeQuietly();
      store = new SessionStore({dir, enabled: true, debounceMs: 1});
      const restored = store.loadSync(original.id, original.meta);
      assert.ok(restored, 'session reloaded');
      assert.equal(restored.stats.overflowRearms, 2);
      assert.equal(restored.stats.lastInputTokensModel, 'synthetic-model-a');
      assert.equal(restored.stats.lastUsagePayloadUpper, 96000);
      assert.deepEqual(restored.stats.lastOutputClamp, CLAMP);
      assert.equal(restored.stats.contextEstimateTokens, 91000);
      assert.equal(restored.stats.contextEstimateCalibrated, true);
    } finally {
      store.closeQuietly();
      rmrf(dir);
    }
  });
}

test('#9854 cold load keeps calibrated=false and leaves legacy-absent fields absent', async () => {
  process.env.BILI_STORAGE_UNIFIED = 'shadow';
  const dir = mkdtempSync(path.join(tmpdir(), 'bili-cold-load-9854-false-'));
  process.env.BILI_CONFIG_FILE = path.join(dir, 'absent-config');
  const original = session('cold-load-9854-false');
  original.stats.contextEstimateCalibrated = false;
  let store = new SessionStore({dir, enabled: true, debounceMs: 1});
  try {
    await store.writeNow(original);
    store.closeQuietly();
    store = new SessionStore({dir, enabled: true, debounceMs: 1});
    const restored = store.loadSync(original.id, original.meta);
    assert.ok(restored, 'session reloaded');
    assert.equal(restored.stats.contextEstimateCalibrated, false);

    store.closeQuietly();
    const file = findEnvelope(dir, original.id);
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    const payload = raw.payload ?? raw;
    for (const k of ['overflowRearms', 'lastInputTokensModel', 'lastUsagePayloadUpper', 'lastOutputClamp', 'contextEstimateTokens', 'contextEstimateCalibrated']) {
      delete payload.stats[k];
    }
    writeFileSync(file, JSON.stringify(raw));
    store = new SessionStore({dir, enabled: true, debounceMs: 1});
    const legacy = store.loadSync(original.id, original.meta);
    assert.ok(legacy, 'legacy session reloaded');
    assert.equal(legacy.stats.overflowRearms, undefined);
    assert.equal(legacy.stats.lastInputTokensModel, undefined);
    assert.equal(legacy.stats.lastUsagePayloadUpper, undefined);
    assert.equal(legacy.stats.lastOutputClamp, undefined);
    assert.equal(legacy.stats.contextEstimateTokens, undefined);
    assert.equal(legacy.stats.contextEstimateCalibrated, undefined);
  } finally {
    store.closeQuietly();
    rmrf(dir);
  }
});

const CORRUPTIONS: Array<[string, unknown]> = [
  ['overflowRearms', -1],
  ['overflowRearms', '2'],
  ['lastInputTokensModel', '   '],
  ['lastInputTokensModel', 123],
  ['lastUsagePayloadUpper', 0],
  ['lastUsagePayloadUpper', -5],
  ['lastUsagePayloadUpper', '96000'],
  ['lastOutputClamp', 'clamp'],
  ['lastOutputClamp', {...CLAMP, window: 0}],
  ['lastOutputClamp', {...CLAMP, at: -1}],
  ['lastOutputClamp', {raw: 1, capped: 2, window: 128000, planningInput: 1, ledgerFloor: 1}],
  ['lastOutputClamp', {...CLAMP, planningInput: '96000'}],
  ['contextEstimateTokens', 0],
  ['contextEstimateTokens', -10],
  ['contextEstimateTokens', '91000'],
  ['contextEstimateCalibrated', 'true'],
  ['contextEstimateCalibrated', 1],
];

for (const [key, invalid] of CORRUPTIONS) {
  test(`#9854 corrupt persisted ${key} is rejected (${JSON.stringify(invalid)})`, async () => {
    process.env.BILI_STORAGE_UNIFIED = 'shadow';
    const dir = mkdtempSync(path.join(tmpdir(), 'bili-cold-load-9854-bad-'));
    process.env.BILI_CONFIG_FILE = path.join(dir, 'absent-config');
    const original = session('cold-load-9854-bad');
    let store = new SessionStore({dir, enabled: true, debounceMs: 1});
    try {
      await store.writeNow(original);
      store.closeQuietly();
      const file = findEnvelope(dir, original.id);
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      const payload = raw.payload ?? raw;
      payload.stats[key] = invalid;
      writeFileSync(file, JSON.stringify(raw));
      store = new SessionStore({dir, enabled: true, debounceMs: 1});
      const restored = store.loadSync(original.id, original.meta);
      assert.ok(restored, 'session reloaded');
      assert.equal(restored.stats[key as keyof Session['stats']], undefined);
    } finally {
      store.closeQuietly();
      rmrf(dir);
    }
  });
}
