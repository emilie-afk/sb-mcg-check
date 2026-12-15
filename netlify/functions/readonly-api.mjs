// GET /api/readonly/v1[/...] — read-only API for the management dashboard's server (contract: netlify/lib/readonly-api.mjs).
//
// Reports the LAST COMPLETED CHECK only: the result the app itself saved in Blobs ("plant-data" / "scrape-results")
// the last time a signed-in user ran the check. It never runs a check, never fetches either storefront and never
// writes the cache. A saved result is "stale" when it is older than the app's own 12-hour cache window or was made
// with a different exclusion configuration (the app would recompute it on its next run).
import { getStore as realGetStore } from '@netlify/blobs';
import trackerConfig from '../lib/tracker-config.js';
import { createReadonlyApi, paginate, unavailable } from '../lib/readonly-api.mjs';

const CACHE_STORE = 'plant-data';
const CACHE_KEY = 'scrape-results';
const CACHE_TTL_MS = 12 * 60 * 60 * 1000;   // same window as netlify/functions/scrape.js

export const app = { id: 'sb-mcg-check', name: 'MCG Inventory Check', url: 'https://sb-mcg-check.netlify.app/' };

const hash = async (s) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), (b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
async function item(list, x) {
  const name = typeof x?.name === 'string' ? x.name.slice(0, 300) : null;
  const sku = typeof x?.sku === 'string' && x.sku ? x.sku.slice(0, 80) : null;
  const url = typeof x?.url === 'string' && /^https:\/\//.test(x.url) ? x.url.slice(0, 500) : null;
  return { id: `${list}:${sku ? 'sku:' + sku : 'name:' + (await hash(String(name).toLowerCase()))}`, list, name, sku, product_url: url };
}

/** Reads the saved result and classifies it. Never writes. */
export async function readLastCheck({ getStore = realGetStore, env = process.env, now = Date.now } = {}) {
  let saved;
  try { saved = await getStore(CACHE_STORE).getWithMetadata(CACHE_KEY, { type: 'json' }); }
  catch { throw unavailable('The saved check could not be read.'); }
  if (!saved || !saved.data) return null;
  const cachedAt = Number(saved.metadata?.cachedAt ?? saved.data.cachedAt);
  const config = await trackerConfig.loadTrackerConfig({ getStore, env });
  const reasons = [];
  if (!Number.isFinite(cachedAt) || cachedAt <= 0) reasons.push('check_time_unknown');
  else if (now() - cachedAt >= CACHE_TTL_MS) reasons.push('older_than_12_hours');
  if (!config) reasons.push('configuration_unreadable');
  else if (saved.metadata?.configFingerprint !== config.fingerprint) reasons.push('configuration_changed_since_check');
  const mcgOnly = Array.isArray(saved.data.mcgOnly) ? saved.data.mcgOnly : [];
  const sbOos = Array.isArray(saved.data.sbOos) ? saved.data.sbOos : [];
  return {
    checkedAt: Number.isFinite(cachedAt) && cachedAt > 0 ? new Date(cachedAt).toISOString() : null,
    reasons,
    lists: { 'mcg-only': await Promise.all(mcgOnly.map((x) => item('mcg-only', x))), 'sb-out-of-stock': await Promise.all(sbOos.map((x) => item('sb-out-of-stock', x))) },
  };
}

const NO_CHECK = { data: null, status: 'empty', status_reasons: ['no_completed_check'] };

export function buildHandler(deps = {}) {
  const read = () => readLastCheck(deps);
  const listDataset = (name, description) => ({
    description, pollMinutes: 60, cacheMs: 60_000,
    query: { page: { default: 100, max: 500 } },
    list: async ({ query }) => {
      const c = await read();
      if (!c) return { ...NO_CHECK, data: [] };
      const { page, pagination } = paginate(c.lists[name], query);
      return { data: page, pagination, data_updated_at: c.checkedAt, status: c.reasons.length ? 'stale' : (page.length ? 'ok' : 'empty'), status_reasons: c.reasons };
    },
  });
  return createReadonlyApi({
    app,
    otherSecrets: ['TOKEN_SECRET', 'SITE_PASSWORD', 'PREVIEW_PASSWORD', 'NETLIFY_AUTH_TOKEN'],
    datasets: {
      'latest-check': {
        description: 'Summary of the last completed check (when it ran and how many discrepancies it found).',
        query: {}, pollMinutes: 60, cacheMs: 60_000,
        list: async () => {
          const c = await read();
          if (!c) return NO_CHECK;
          return {
            data: { checked_at: c.checkedAt, mcg_only_count: c.lists['mcg-only'].length, sb_out_of_stock_count: c.lists['sb-out-of-stock'].length,
              configuration_current: !c.reasons.includes('configuration_changed_since_check') && !c.reasons.includes('configuration_unreadable') },
            data_updated_at: c.checkedAt, status: c.reasons.length ? 'stale' : 'ok', status_reasons: c.reasons,
          };
        },
      },
      'mcg-only': listDataset('mcg-only', 'In stock at the supplier but not on the Succulents Box store, from the last completed check.'),
      'sb-out-of-stock': listDataset('sb-out-of-stock', 'Sold out on the Succulents Box store but in stock at the supplier, from the last completed check.'),
    },
  });
}

export const readonlyHandler = buildHandler();
export default async (req) => readonlyHandler(req, process.env);
export const config = { path: ['/api/readonly/v1', '/api/readonly/v1/*'] };
