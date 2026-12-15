// Read-only API: last completed check (synthetic data only). Never scrapes, never writes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildHandler, config } from '../netlify/functions/readonly-api.mjs';
import trackerConfig from '../netlify/lib/tracker-config.js';

const TOKEN = 'synthetic-readonly-token-aaaaaaaaaaaaaaaaaaaa';
const env = { READONLY_API_ENABLED: 'true', READONLY_API_TOKEN: TOKEN, TOKEN_SECRET: 'synthetic-token-secret-zzzzzzzzzzzzzzzzzzzzzzz' };
const NOW = Date.parse('2026-03-02T12:00:00Z');
const CFG = { version: 1, excludedProducts: ['Synthetic Excluded Plant'] };
const fp = trackerConfig.parseConfig(CFG).fingerprint;

function blobs({ saved, cfg = CFG, fail = false } = {}) {
  const calls = [];
  const getStore = (name) => ({
    async getWithMetadata(key) { calls.push(['getWithMetadata', name, key]); if (fail) throw new Error('blob down'); return name === 'plant-data' && key === 'scrape-results' ? saved ?? null : null; },
    async get(key) { calls.push(['get', name, key]); if (fail) throw new Error('blob down'); return name === 'tracker-config' && key === 'exclusions' && cfg ? JSON.stringify(cfg) : null; },
    async setJSON() { calls.push(['setJSON']); throw new Error('must not write'); },
    async set() { calls.push(['set']); throw new Error('must not write'); },
  });
  return { getStore, calls };
}
const savedAt = (ms, fingerprint = fp) => ({
  data: { mcgOnly: [{ name: 'Synthetic Echeveria A', url: 'https://supplier.example.test/a', sku: 'SYN-1' }, { name: 'Synthetic Haworthia', url: 'https://supplier.example.test/b' }],
          sbOos: [{ name: 'Synthetic Aloe', url: 'https://store.example.test/c', sku: 'SYN-3', extra: 'dropped' }], cachedAt: ms, fromCache: false },
  metadata: { cachedAt: ms, configFingerprint: fingerprint },
});
const req = (p, token = TOKEN) => new Request('https://example.test/api/readonly/v1' + p, { headers: { authorization: 'Bearer ' + token } });
const run = async (b, p, now = NOW) => { const h = buildHandler({ getStore: b.getStore, env: {}, now: () => now }); const r = await h(req(p), env); return { r, j: await r.json() }; };

test('mounted on the read-only path', () => assert.deepEqual(config.path, ['/api/readonly/v1', '/api/readonly/v1/*']));

test('fresh check: summary and lists, allowlisted fields, stable ids, never writes', async () => {
  const b = blobs({ saved: savedAt(NOW - 3600_000) });
  const { r, j } = await run(b, '/datasets/latest-check');
  assert.equal(r.status, 200); assert.equal(j.status, 'ok');
  assert.deepEqual(j.data, { checked_at: '2026-03-02T11:00:00.000Z', mcg_only_count: 2, sb_out_of_stock_count: 1, configuration_current: true });
  assert.equal(j.data_updated_at, '2026-03-02T11:00:00.000Z');
  const l = (await run(b, '/datasets/mcg-only?limit=1')).j;
  assert.deepEqual(Object.keys(l.data[0]).sort(), ['id', 'list', 'name', 'product_url', 'sku']);
  assert.equal(l.data[0].id, 'mcg-only:sku:SYN-1');
  assert.ok(l.pagination.next_cursor);
  const l2 = (await run(b, '/datasets/mcg-only?limit=1&cursor=' + l.pagination.next_cursor)).j;
  assert.match(l2.data[0].id, /^mcg-only:name:[0-9a-f]{16}$/);
  assert.equal(l2.pagination.has_more, false);
  const again = (await run(b, '/datasets/mcg-only?limit=1&cursor=' + l.pagination.next_cursor)).j;
  assert.equal(again.data[0].id, l2.data[0].id, 'ids are stable');
  const s = (await run(b, '/datasets/sb-out-of-stock')).j;
  assert.equal(s.data[0].extra, undefined);
  assert.ok(!b.calls.some((c) => c[0] === 'set' || c[0] === 'setJSON'));
});

test('stale: older than 12 hours, or made with another configuration', async () => {
  const old = (await run(blobs({ saved: savedAt(NOW - 13 * 3600_000) }), '/datasets/latest-check')).j;
  assert.equal(old.status, 'stale'); assert.deepEqual(old.status_reasons, ['older_than_12_hours']);
  const changed = (await run(blobs({ saved: savedAt(NOW - 3600_000, 'different0000000') }), '/datasets/mcg-only')).j;
  assert.equal(changed.status, 'stale'); assert.deepEqual(changed.status_reasons, ['configuration_changed_since_check']);
  assert.equal(changed.data.length, 2, 'previously saved data is still returned, marked stale');
});

test('no completed check is empty, not zero; unreadable storage is 503', async () => {
  const none = (await run(blobs({}), '/datasets/latest-check')).j;
  assert.equal(none.status, 'empty'); assert.equal(none.data, null); assert.deepEqual(none.status_reasons, ['no_completed_check']);
  const { r, j } = await run(blobs({ fail: true }), '/datasets/latest-check');
  assert.equal(r.status, 503); assert.equal(j.error.code, 'source_unavailable');
});

test('the scrape token secret is not a read-only credential', async () => {
  const h = buildHandler({ getStore: blobs({}).getStore, env: {} });
  assert.equal((await h(req('/datasets/latest-check', env.TOKEN_SECRET), env)).status, 401);
});
