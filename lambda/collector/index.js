// The content event collector, behind https://traffic.<root>/t/events (a Lambda function URL that only the
// dashboard distribution can use: CloudFront adds a secret origin header). The page script (functions/page-script.js)
// posts {v: 1, ev: [event, ...]} as text/plain JSON. Each event is checked against a strict per-type schema;
// valid ones get the server-side facts (receive time, site, IP, country, ASN, user agent, visitor IDs) and go to
// Firehose as one record per request, which writes them to S3 for Athena (content_events). Invalid events are
// counted and dropped. The answer is always 204: a page must not learn anything from it, and nothing waits.
// Metrics (CloudWatch embedded metric format, namespace DliuTraffic/Collector): Requests, Accepted, Rejected
// (with a Reason dimension), Failed. Nothing private is logged: no body, query string, cookie, IP or ID.
const crypto = require('crypto');

const MAX_BODY = 32768;
const MAX_EVENTS = 50;
const NAMESPACE = 'DliuTraffic/Collector';

const SITES = Object.fromEntries((process.env.SITES || '').split(',').filter(Boolean).map((pair) => {
  const [key, host] = pair.split('=');
  return [host, key];
}));

// ---------- Field checks ----------
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const SID = /^[a-z0-9]{16}$/;
const PV = /^[a-z0-9]{10}$/;
const PATH = /^\/[^\u0000-\u001f\u007f]{0,199}$/;
const ORIGIN = /^https?:\/\/[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/;
const SECTION = /^[A-Za-z0-9_-]{1,60}$/;

const int = (max) => (v) => Number.isInteger(v) && v >= 0 && v <= max;
const flag = (v) => v === 0 || v === 1;
const str = (re) => (v) => typeof v === 'string' && re.test(v);
const optStr = (re) => (v) => v === '' || str(re)(v);
const text = (max) => (v) => typeof v === 'string' && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);
const SECS = int(86400);
const MS = int(600000);

function utm(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  return keys.length > 0 && keys.every((k) => ['source', 'medium', 'campaign', 'term', 'content'].includes(k) && text(100)(v[k]) && v[k] !== '');
}

const CTX = {
  lang: optStr(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,3}$/), tz: optStr(/^[A-Za-z0-9_+\/-]{1,40}$/),
  vw: int(20000), vh: int(20000), sw: int(20000), sh: int(20000), dpr: int(1000), dark: flag,
  pointer: str(/^(coarse|fine|none)$/), touch: int(20), conn: optStr(/^(slow-2g|2g|3g|4g)$/), mem: int(64), save: flag,
};
function ctx(v) {
  return v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every((k) => CTX[k] && CTX[k](v[k]));
}
function sections(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const keys = Object.keys(v);
  return keys.length <= 51 && keys.every((k) => (SECTION.test(k) || k === '_top') && typeof v[k] === 'number' && v[k] >= 0 && v[k] <= 86400);
}
const marks = (v) => Array.isArray(v) && v.length <= 4 && v.every((m) => [25, 50, 75, 100].includes(m));

const ARTICLE = { ct: (v) => v === 'article', cid: str(ID), sid: str(SID) };
const VIDEO = { ct: (v) => v === 'video', cid: str(ID), sid: str(SID) };

// required: fields that must be present; optional: fields that may be. Anything else rejects the event.
const SCHEMAS = {
  page: { required: { path: str(PATH), ref: optStr(ORIGIN), entry: flag }, optional: { prev: str(PATH), refp: str(PATH), utm, ctx } },
  leave: { required: { vis: SECS, act: SECS, idle: SECS, depth: int(100), cp: int(100000), cc: int(100000000) } },
  perf: { required: { lcp: MS, inp: MS, cls: int(100000), ttfb: MS, dcl: MS, load: MS, kb: int(1000000), res: int(10000), rkb: int(1000000) } },
  search: { required: { q: (v) => text(100)(v) && v.trim() !== '', results: int(100000) } },
  click: {
    required: { kind: str(/^(in|site|out|share)$/), to: text(300) },
    optional: ARTICLE,
    check: (e) => (e.cid === undefined) === (e.sid === undefined) && (e.ct === undefined) === (e.cid === undefined)
      && (e.kind === 'share' ? /^[a-z0-9-]{1,20}$/.test(e.to) : e.kind === 'in' ? PATH.test(e.to) : /^https?:\/\/[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?\/[^\s]*$/.test(e.to)),
  },
  a_start: { required: ARTICLE },
  a_end: { required: ARTICLE },
  a_prog: {
    required: { ...ARTICLE, vis: SECS, act: SECS, idle: SECS, depth: int(100), marks, sec: sections, cp: int(100000), cc: int(100000000) },
  },
  v_start: {
    required: {
      ...VIDEO, src: str(/^(watch|dliu-embed|external-embed)$/), org: optStr(ORIGIN), auto: flag, muted: flag,
      dur: SECS, q: optStr(/^[A-Za-z0-9 ._+-]{1,10}$/), kbps: int(1000000),
    },
  },
  v_ev: {
    required: { ...VIDEO, k: str(/^(play|pause|seek|ended|rate|volume|mute|fullscreen|captions|quality|error)$/), pos: SECS },
    optional: { from: SECS, to: SECS, val: text(30), kbps: int(1000000) },
    check: (e) => {
      const v = e.val;
      switch (e.k) {
        case 'seek': return e.from !== undefined && e.to !== undefined;
        case 'rate': return /^[0-9]{1,2}(\.[0-9]{1,3})?$/.test(v) && Number(v) >= 0.25 && Number(v) <= 4;
        case 'volume': return /^[0-9]{1,3}$/.test(v) && Number(v) <= 100;
        case 'mute': case 'fullscreen': return v === '0' || v === '1';
        case 'captions': return /^(off|[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8}){0,3})$/.test(v) && v.length <= 20;
        case 'quality': return /^[A-Za-z0-9 ._+-]{1,10}$/.test(v);
        case 'error': return /^[a-z0-9_-]{1,30}$/.test(v);
        default: return v === undefined;
      }
    },
  },
  v_prog: {
    required: { ...VIDEO, w: SECS, mp: SECS, bs: int(3600), nb: int(720), b: str(/^[0-9a-f]{0,180}$/), cmp: int(100), rep: int(1000) },
    check: (e) => e.bs >= 5 && e.bs % 5 === 0 && e.b.length === Math.ceil(e.nb / 4),
  },
  v_qoe: {
    required: { ...VIDEO, startup: MS, bufn: int(100000), bufms: int(86400000), qsw: int(100000), kbps: int(1000000), q: optStr(/^[A-Za-z0-9 ._+-]{1,10}$/), err: optStr(/^[a-z0-9_-]{1,30}$/) },
  },
  v_end: { required: VIDEO },
};

const COMMON = new Set(['e', 'pv', 'n']);

/** Returns '' for a valid event, else a short reason. */
function checkEvent(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return 'shape';
  const schema = Object.hasOwn(SCHEMAS, e.e) ? SCHEMAS[e.e] : null;
  if (!schema) return 'type';
  if (!PV.test(e.pv) || !Number.isInteger(e.n) || e.n < 1 || e.n > 100000) return 'envelope';
  for (const [k, ok] of Object.entries(schema.required)) if (!(k in e) || !ok(e[k])) return 'field';
  for (const k of Object.keys(e)) {
    if (COMMON.has(k) || Object.hasOwn(schema.required, k)) continue;
    if (!schema.optional || !Object.hasOwn(schema.optional, k) || !schema.optional[k](e[k])) return 'field';
  }
  if (schema.check && !schema.check(e)) return 'field';
  return '';
}

// ---------- Visitor IDs ----------
// Cached for 10 minutes, so a new key (make set-visitor-key) reaches warm instances too.
const KEY_TTL_MS = 10 * 60 * 1000;
let keyPromise = null;
let keyLoaded = 0;
function signingKey() {
  if (!process.env.VISITOR_KEY_PARAMETER) return Promise.resolve('');
  if (!keyPromise || Date.now() - keyLoaded > KEY_TTL_MS) {
    const { SSMClient, GetParameterCommand } = require('@aws-sdk/client-ssm');
    keyLoaded = Date.now();
    keyPromise = new SSMClient({}).send(new GetParameterCommand({ Name: process.env.VISITOR_KEY_PARAMETER, WithDecryption: true }))
      .then((r) => r.Parameter.Value)
      .catch((error) => {
        keyPromise = null;
        if (error.name === 'ParameterNotFound') return '';
        throw error;
      });
  }
  return keyPromise;
}
// Started while the instance initialises, which is not billed against the request's time.
if (process.env.VISITOR_KEY_PARAMETER) signingKey().catch(() => undefined);

/** s: signed and valid, l: an unsigned ID from before signing, x: a signed-looking ID that fails the check, u: unchecked (no key). */
function idStatus(id, prefix, key) {
  if (!id) return '';
  if (!/^[a-z0-9]{8,40}$/.test(id)) return 'x';
  if (!(id.length === 40 && id[0] === prefix)) return prefix === 's' ? 'l' : 'x';
  if (!key) return 'u';
  const mac = crypto.createHmac('sha256', key).update(id.slice(0, 24)).digest('hex').slice(0, 16);
  return id[1] === '1' && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(id.slice(24))) ? 's' : 'x';
}

function cookies(event) {
  const out = {};
  for (const part of [...(event.cookies || []), ...String(event.headers?.cookie || '').split(';')]) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// ---------- Metrics ----------
function metric(name, value, dims = {}) {
  console.log(JSON.stringify({
    _aws: { Timestamp: Date.now(), CloudWatchMetrics: [{ Namespace: NAMESPACE, Dimensions: [Object.keys(dims)], Metrics: [{ Name: name, Unit: 'Count' }] }] },
    ...dims,
    [name]: value,
  }));
}

// ---------- Output ----------
let firehose = null;
let s3 = null;
async function deliver(data) {
  if (!firehose) {
    const { FirehoseClient, PutRecordCommand } = require('@aws-sdk/client-firehose');
    const client = new FirehoseClient({ maxAttempts: 2 });
    firehose = (d) => client.send(new PutRecordCommand({ DeliveryStreamName: process.env.STREAM_NAME, Record: { Data: Buffer.from(d) } }));
  }
  try {
    await firehose(data);
    return;
  } catch (error) {
    console.error(JSON.stringify({ message: 'firehose put failed', error: error.name }));
  }
  if (!s3) {
    const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
    const client = new S3Client({});
    s3 = (key, d) => client.send(new PutObjectCommand({ Bucket: process.env.FALLBACK_BUCKET, Key: key, Body: d }));
  }
  const now = new Date().toISOString();
  await s3(`content/failed/${now.slice(0, 10)}/${now.replace(/[:.]/g, '')}-${crypto.randomBytes(6).toString('hex')}.json`, data);
}

const NO_CONTENT = { statusCode: 204, headers: { 'cache-control': 'no-store' } };

function header(event, name) {
  const v = event.headers?.[name];
  return typeof v === 'string' ? v : '';
}

async function handler(event) {
  // Only the distribution knows the secret; anything else gets a bare 403.
  const secret = header(event, 'x-dl-origin');
  if (!process.env.ORIGIN_SECRET || secret.length !== process.env.ORIGIN_SECRET.length
    || !crypto.timingSafeEqual(Buffer.from(secret), Buffer.from(process.env.ORIGIN_SECRET))) {
    return { statusCode: 403 };
  }
  metric('Requests', 1);
  const reject = (reason, count = 1) => { metric('Rejected', count, { Reason: reason }); return NO_CONTENT; };

  const host = String(event.queryStringParameters?.h || '').toLowerCase();
  const site = Object.hasOwn(SITES, host) ? SITES[host] : null;
  if (!site) return reject('site');
  const origin = header(event, 'origin');
  if (origin !== `https://${host}`) return reject('origin');
  if (event.requestContext?.http?.method !== 'POST') return reject('method');
  const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : String(event.body || '');
  if (!raw || Buffer.byteLength(raw) > MAX_BODY) return reject('size');
  let body;
  try { body = JSON.parse(raw); } catch { return reject('json'); }
  if (!body || body.v !== 1 || !Array.isArray(body.ev) || body.ev.length === 0) return reject('envelope');
  if (body.ev.length > MAX_EVENTS) return reject('count', body.ev.length);
  for (const k of Object.keys(body)) if (!['v', 'ev', 'test'].includes(k)) return reject('envelope');
  const test = body.test === 1;

  const jar = cookies(event);
  let key = '';
  try {
    key = await signingKey();
  } catch {
    metric('KeyUnavailable', 1);
  }
  const vid = /^[a-z0-9]{8,40}$/.test(jar.dl_vid || '') ? jar.dl_vid : '';
  const evid = /^[a-z0-9]{8,40}$/.test(jar.dl_evid || '') ? jar.dl_evid : '';
  const vidStatus = idStatus(vid, 's', key);
  const evidStatus = idStatus(evid, 'e', key);
  const address = header(event, 'cloudfront-viewer-address');
  const ip = address.includes(':') ? address.slice(0, address.lastIndexOf(':')).replace(/^\[|\]$/g, '') : address;
  const base = {
    rt: new Date().toISOString(),
    site,
    ip: /^[0-9a-fA-F:.]{2,45}$/.test(ip) ? ip : '',
    country: /^[A-Z]{2}$/.test(header(event, 'cloudfront-viewer-country')) ? header(event, 'cloudfront-viewer-country') : '',
    asn: /^[0-9]{1,10}$/.test(header(event, 'cloudfront-viewer-asn')) ? header(event, 'cloudfront-viewer-asn') : '',
    ua: header(event, 'user-agent').slice(0, 500),
    // A forged ID is kept out of reports (the status says why); an unsigned legacy one is kept, marked.
    vid: vidStatus === 'x' ? '' : vid,
    vidst: vidStatus,
    evid: evidStatus === 'x' ? '' : evid,
    evidst: evidStatus,
    test,
  };

  const rows = [];
  const reasons = {};
  for (const e of body.ev) {
    const reason = checkEvent(e);
    if (reason) { reasons[reason] = (reasons[reason] || 0) + 1; continue; }
    const { e: type, pv, n, ct, cid, sid, ...rest } = e;
    rows.push(JSON.stringify({ ...base, pv, e: type, n, ct: ct || '', cid: cid || '', sid: sid || '', d: JSON.stringify(rest) }));
  }
  for (const [reason, count] of Object.entries(reasons)) metric('Rejected', count, { Reason: reason });
  if (!rows.length) return NO_CONTENT;
  try {
    await deliver(`${rows.join('\n')}\n`);
    metric('Accepted', rows.length);
  } catch (error) {
    console.error(JSON.stringify({ message: 'delivery failed', error: error.name }));
    metric('Failed', rows.length);
  }
  return NO_CONTENT;
}

module.exports = { handler, checkEvent, idStatus, SCHEMAS };
