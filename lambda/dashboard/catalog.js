'use strict';

// Content titles for the content reports. Sites marked "catalog": true in config/sites.json publish
// https://<host>/content-catalog.json:
//   { "version": 1, "site": "<key>", "generated": "<ISO time>",
//     "items": [{ "type": "article"|"video", "id": "<id>", "title": "<title>", "url": "https://<host>/..." }] }
// listing only their public content. A job (update) fetches exactly those configured URLs every 6 hours, keeps the
// valid items and stores them in S3 (catalog/<site>.json); the dashboard reads them to show titles. A catalog only
// names content: reports never depend on it (unknown IDs show as the ID), and a failed or invalid fetch keeps the
// last good copy.
const PREFIX = 'catalog/';
const MAX_BYTES = 2_000_000;
const MAX_ITEMS = 10_000;
const TYPES = new Set(['article', 'video']);
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const CACHE_MS = 10 * 60 * 1000;

const s3 = () => {
  const { S3Client } = require('@aws-sdk/client-s3');
  return new S3Client({});
};

function catalogSites(env = process.env) {
  return String(env.CATALOG_SITES || '').split(',').map((entry) => entry.split('=').map((s) => s.trim()))
    .filter(([key, host]) => /^[a-z0-9-]{1,40}$/.test(key || '') && /^[a-z0-9.-]{1,253}$/.test(host || ''))
    .map(([key, host]) => ({ key, host, url: `https://${host}/content-catalog.json` }));
}

// Keeps the valid items of a fetched catalog; throws when the document as a whole is not one.
function validateCatalog(doc, site) {
  if (!doc || typeof doc !== 'object' || doc.version !== 1 || doc.site !== site.key || !Array.isArray(doc.items)) {
    throw new Error('Not a version 1 catalog for this site');
  }
  if (doc.items.length > MAX_ITEMS) throw new Error('Too many items');
  const items = {};
  let skipped = 0;
  for (const item of doc.items) {
    const ok = item && TYPES.has(item.type) && ID.test(item.id || '') && typeof item.title === 'string'
      && item.title.trim() && typeof item.url === 'string';
    let url = null;
    if (ok) {
      try {
        const parsed = new URL(item.url);
        if (parsed.protocol === 'https:' && parsed.hostname === site.host) url = parsed.href;
      } catch { /* invalid URL */ }
    }
    if (!ok || !url) { skipped += 1; continue; }
    // eslint-disable-next-line no-control-regex
    items[`${item.type}:${item.id}`] = { title: item.title.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300), url };
  }
  return { items, skipped };
}

async function fetchCatalog(site, fetchImpl) {
  const response = await fetchImpl(site.url, { redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('Catalog too large');
  return validateCatalog(JSON.parse(text), site);
}

// The scheduled job. Returns a summary per site; a failure leaves the previous copy in place.
async function refresh({ client = s3(), fetchImpl = (...args) => fetch(...args), env = process.env, now = Date.now() } = {}) {
  const { PutObjectCommand } = require('@aws-sdk/client-s3');
  const results = {};
  for (const site of catalogSites(env)) {
    try {
      const { items, skipped } = await fetchCatalog(site, fetchImpl);
      await client.send(new PutObjectCommand({
        Bucket: env.CATALOG_BUCKET,
        Key: `${PREFIX}${site.key}.json`,
        Body: JSON.stringify({ site: site.key, fetched: new Date(now).toISOString(), items }),
        ContentType: 'application/json',
      }));
      results[site.key] = { items: Object.keys(items).length, skipped };
    } catch (error) {
      results[site.key] = { error: error.message };
    }
  }
  console.log(JSON.stringify({ message: 'Catalog refresh', results }));
  if (Object.values(results).some((r) => r.error)) {
    throw new Error(`Catalog refresh failed for ${Object.keys(results).filter((k) => results[k].error).join(', ')}`);
  }
  return results;
}

let cache = { at: 0, titles: null };

// { "<site>:<type>:<id>": { title, url } } from the stored catalogs, cached for 10 minutes.
async function loadTitles({ client = s3(), env = process.env, now = Date.now() } = {}) {
  if (cache.titles && now - cache.at < CACHE_MS) return cache.titles;
  const { GetObjectCommand } = require('@aws-sdk/client-s3');
  const titles = {};
  await Promise.all(catalogSites(env).map(async (site) => {
    try {
      const object = await client.send(new GetObjectCommand({ Bucket: env.CATALOG_BUCKET, Key: `${PREFIX}${site.key}.json` }));
      const doc = JSON.parse(await object.Body.transformToString());
      for (const [key, value] of Object.entries(doc.items || {})) titles[`${site.key}:${key}`] = value;
    } catch (error) {
      if (error.name !== 'NoSuchKey') console.error(JSON.stringify({ message: 'Catalog read failed', site: site.key, error: error.message }));
    }
  }));
  cache = { at: now, titles };
  return titles;
}

// Adds title and url to rows that have site and cid (and ct, or the given type).
function withTitles(rows, titles, type) {
  return rows.map((row) => {
    const entry = row.cid && titles[`${row.site}:${row.ct || type}:${row.cid}`];
    return entry ? { ...row, title: entry.title, url: entry.url } : row;
  });
}

const update = () => refresh();

module.exports = { catalogSites, fetchCatalog, loadTitles, refresh, update, validateCatalog, withTitles, _reset: () => { cache = { at: 0, titles: null }; } };
