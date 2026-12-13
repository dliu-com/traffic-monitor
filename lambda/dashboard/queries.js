'use strict';

// All user input is validated against strict allowlists/patterns before it is placed in SQL.
const DAY_MS = 24 * 60 * 60 * 1000;
const RANGE_HOURS = { '24h': 24, '3d': 3 * 24, '7d': 7 * 24, '30d': 30 * 24, '90d': 90 * 24 };
const MAX_CUSTOM_DAYS = 366;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/;
const VISITOR_ID = /^[a-z0-9]{8,40}$/;
const IP = /^[0-9a-fA-F:.]{2,45}$/;
// A page path as logged (URL-decoded): starts with "/", no control characters.
const PAGE_PATH = /^\/[^\u0000-\u001f\u007f]{0,1000}$/u;
const IDENTIFIER = /^[a-z0-9_]+$/;
// Two-letter country code, or "unknown" for addresses without a country.
const COUNTRY = /^([A-Z]{2}|unknown)$/;
// A logged city (decoded from hex UTF-8) must look like a place name: letters, digits, marks,
// spaces and . ' ’ ( ) , -. Anything else is dropped. The apostrophe is doubled for SQL.
const CITY = "^[\\p{L}\\p{M}\\p{N} .''’(),-]{1,60}$";
// Device model and system version Chromium browsers sent as client hints, logged by the visitor function after
// the city ("_m<hex>_v<version>"), as "<model>|<version>" (either may be empty); NULL when there are none.
const HINTS = `CASE WHEN regexp_like(model_raw, '^[A-Za-z0-9 ._()+-]{1,40}$') OR platform_version <> ''
        THEN concat(CASE WHEN regexp_like(model_raw, '^[A-Za-z0-9 ._()+-]{1,40}$') THEN model_raw ELSE '' END, '|', coalesce(platform_version, '')) END`;
// How a request arrived: WeChat adds from=timeline (Moments), singlemessage (a chat) or groupmessage (a group)
// to links shared from it, and again on each reshare, so the last one says where this reader got the link.
// Otherwise the referrer's host, "WeChat" for WeChat with neither, or "Direct" (typed, bookmarked, an app).
const SOURCE = `CASE element_at(regexp_extract_all(coalesce(query, ''), '(?:^|&)from=([a-z]+)', 1), -1)
        WHEN 'timeline' THEN 'WeChat Moments' WHEN 'singlemessage' THEN 'WeChat chat' WHEN 'groupmessage' THEN 'WeChat group'
        ELSE coalesce(url_extract_host(referrer), CASE WHEN strpos(ua, 'MicroMessenger') > 0 THEN 'WeChat' END, 'Direct') END`;

const ASSET = '\\.(js|mjs|css|map|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|otf|json|txt|xml|webmanifest|wasm)$';
const BOT = 'bot|crawl|spider|slurp|curl|wget|python|httpclient|http-client|headless|monitor|preview|scanner|go-http|java/|okhttp|axios|node-fetch|facebookexternalhit|lighthouse';

// Log layout (compact.js): the newest COMPLETE_DAYS days (plus today) keep every request in daily folders,
// logs/site=<site>/dt=<day>/. The daily merge moves days COMPLETE_DAYS+1 .. COMPLETE_DAYS+CATCH_UP_DAYS old,
// bots removed, to one file per site and day in a folder per month, archive/month=<YYYY-MM>/ (Glue table
// cloudfront_logs_archive). Athena pays for every folder it lists, so queries read daily folders only for
// the days the merge may not have moved yet, and the archive (a few month folders) for the rest.
const COMPLETE_DAYS = 3;
const CATCH_UP_DAYS = 4;
// The first day with DB-IP cities (geo.js): logs before it have no country to check them against.
const CITIES_FROM = '2026-10-09';

class BadRequest extends Error {}

function settings(env = process.env) {
  const database = env.GLUE_DATABASE || 'traffic';
  const table = env.GLUE_TABLE || 'cloudfront_logs';
  const archiveTable = env.GLUE_ARCHIVE_TABLE || 'cloudfront_logs_archive';
  const botsTable = env.GLUE_BOTS_TABLE || 'bot_ips';
  const reputationTable = env.GLUE_REPUTATION_TABLE || 'ip_reputation';
  const citiesTable = env.GLUE_CITIES_TABLE || 'ip_cities';
  const eventsTable = env.GLUE_EVENTS_TABLE || 'page_events';
  const contentTable = env.GLUE_CONTENT_TABLE || 'content_events';
  const signedTable = env.GLUE_SIGNED_TABLE || 'signed_visitors';
  if (![database, table, archiveTable, botsTable, reputationTable, citiesTable, eventsTable, contentTable, signedTable].every((name) => IDENTIFIER.test(name))) throw new Error('Invalid Glue identifiers');
  const siteHosts = {};
  for (const entry of String(env.SITES || '').split(',')) {
    const [key, host] = entry.split('=').map((s) => s.trim());
    if (key) siteHosts[key] = host || key;
  }
  return { database, table, archiveTable, botsTable, reputationTable, citiesTable, eventsTable, contentTable, signedTable, sites: Object.keys(siteHosts), siteHosts, rootDomain: env.ROOT_DOMAIN || 'dliu.com' };
}

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

// Chart buckets: minutes for up to 3 hours, hours for up to 3 days, days beyond that.
const unitFor = (ms) => (ms <= 3 * 3600e3 ? 'minute' : ms <= 3 * DAY_MS ? 'hour' : 'day');

// Returns the site, country, whether bots are included, the days to read (log partitions) and an optional
// exact [since, until) window in UTC. Bots are left out unless bots=include; bots=only keeps just the bots.
function parseFilters(query = {}, now = Date.now(), env = process.env) {
  const { sites } = settings(env);
  const site = query.site || 'all';
  if (site !== 'all' && !sites.includes(site)) throw new BadRequest('Unknown site');
  const country = query.country || null;
  if (country !== null && !COUNTRY.test(country)) throw new BadRequest('Unknown country');
  const bots = query.bots || 'hide';
  if (!['hide', 'include', 'only'].includes(bots)) throw new BadRequest('bots must be hide, include or only');
  return { site, country, bots, now, ...timeWindow(query, now) };
}

function timeWindow(query, now) {
  if (query.from || query.to) {
    const { from = '', to = '' } = query;
    if (DAY.test(from) && DAY.test(to)) {
      const span = (Date.parse(to) - Date.parse(from)) / DAY_MS;
      if (!(span >= 0 && span <= MAX_CUSTOM_DAYS)) throw new BadRequest(`Custom range must be 0-${MAX_CUSTOM_DAYS} days`);
      return { startDay: from, endDay: to, since: null, until: null, unit: unitFor((span + 1) * DAY_MS) };
    }
    if (!INSTANT.test(from) || !INSTANT.test(to)) throw new BadRequest('from/to must be YYYY-MM-DD or YYYY-MM-DDTHH:MMZ');
    const start = Date.parse(from);
    const end = Date.parse(to);
    if (!(end > start && end - start <= MAX_CUSTOM_DAYS * DAY_MS)) throw new BadRequest(`Custom range must end after it starts and span at most ${MAX_CUSTOM_DAYS} days`);
    return { startDay: isoDay(start), endDay: isoDay(end - 1000), since: sqlTime(start), until: sqlTime(end), unit: unitFor(end - start) };
  }

  const range = query.range || '7d';
  if (!Object.hasOwn(RANGE_HOURS, range)) throw new BadRequest('Unknown range');
  const hours = RANGE_HOURS[range];
  if (hours <= 24) {
    const start = now - hours * 3600e3;
    return { startDay: isoDay(start), endDay: isoDay(now), since: sqlTime(start), until: null, unit: unitFor(hours * 3600e3) };
  }
  return { startDay: isoDay(now - (hours - 24) * 3600e3), endDay: isoDay(now), since: null, until: null, unit: 'day' };
}

// visitor_id is the dl_vid cookie the browser sent. A request without one (a visitor's first) gets the
// ID the visitor function assigned and logged (vid_log), but only if the browser later sent that ID
// back; clients that never keep cookies would otherwise count as a new visitor on every request,
// so they fall back to their IP address instead.
// Bots (bot_reason says why):
//   agent - a crawler or script by user agent, or no user agent (caught as requests arrive)
//   hosting, probe, abuse, headless - the IP was judged a bot for that day by the daily job (bots.js);
//     requests from the current day count as people until that job runs after midnight UTC
// Bots are dropped (after visitor IDs are worked out) unless filters.bots is 'include'; 'only' drops the people.
// Archived days hold people only (the merge deleted their bots), so bots=only finds nothing there.
const LOG_FIELDS = ['date', 'time', 'c_ip', 'cs_method', 'x_host_header', 'cs_uri_stem', 'sc_status', 'cs_referrer',
  'cs_user_agent', 'cs_uri_query', 'cs_cookie', 'vid_log', 'x_edge_result_type', 'sc_bytes', 'sc_content_type', 'c_country', 'asn', 'site', 'dt'];

// Which days to read from the daily folders and which from the archive. A day can briefly be in both (between
// the merge writing the archive file and deleting the daily files); the next merge run removes the daily copy.
function layout(filters) {
  const now = filters.now ?? Date.now();
  const dailyFrom = isoDay(now - (COMPLETE_DAYS + CATCH_UP_DAYS) * DAY_MS);
  const archiveTo = isoDay(now - (COMPLETE_DAYS + 1) * DAY_MS);
  const max = (a, b) => (a > b ? a : b);
  const min = (a, b) => (a < b ? a : b);
  const daily = { from: max(filters.startDay, dailyFrom), to: filters.endDay };
  const archive = { from: filters.startDay, to: min(filters.endDay, archiveTo) };
  return { daily: daily.from <= daily.to ? daily : null, archive: archive.from <= archive.to ? archive : null };
}

function logSource(filters, settingsValue) {
  const { database, table, archiveTable } = settingsValue;
  const { daily, archive } = layout(filters);
  const siteFilter = filters.site === 'all' ? '' : ` AND site = '${filters.site}'`;
  const fields = LOG_FIELDS.map((f) => `"${f}"`).join(', ');
  const parts = [];
  if (daily) {
    parts.push(`SELECT ${fields} FROM "${database}"."${table}"
    WHERE dt BETWEEN '${daily.from}' AND '${daily.to}'${siteFilter}`);
  }
  if (archive) {
    parts.push(`SELECT ${fields} FROM "${database}"."${archiveTable}"
    WHERE month BETWEEN '${archive.from.slice(0, 7)}' AND '${archive.to.slice(0, 7)}'
      AND dt BETWEEN '${archive.from}' AND '${archive.to}'${siteFilter}`);
  }
  return { sql: parts.join('\n    UNION ALL\n    '), daily };
}

// is_page: any path but scripts, styles, images and fonts (the all-path Top pages, media included). is_html, the
// page views: a successful GET answered with HTML; a 304 carries no content type, so a revalidated path without a
// file extension (or ending .html) counts too. Media, playlists and video segments are requests only.
// `cities: false` leaves out the DB-IP cities (public-stats.js has no use for cities).
function base(filters, env = process.env, { cities = true } = {}) {
  const config = settings(env);
  const { database, botsTable, citiesTable } = config;
  const source = logSource(filters, config);
  // Bot verdicts only matter for days still in daily folders: archived days have no bots left.
  const botDays = source.daily || { from: filters.startDay, to: filters.startDay };
  // DB-IP cities for IPs CloudFront gave no city, one row per day and IP (geo.js).
  const cityFrom = filters.startDay > CITIES_FROM ? filters.startDay : CITIES_FROM;
  const cityCte = cities ? `
  ), c AS (
    SELECT dt AS city_dt, ip AS city_ip, max(city) AS db_city
    FROM "${database}"."${citiesTable}"
    WHERE dt BETWEEN '${cityFrom}' AND '${filters.endDay}'${cityFrom <= filters.endDay ? '' : ' AND false'}
    GROUP BY dt, ip` : '';
  const countryFilter = !filters.country ? ''
    : filters.country === 'unknown' ? `\n      AND coalesce(c_country, '-') = '-'` : `\n      AND c_country = '${filters.country}'`;
  const window = [];
  if (filters.since) window.push(`ts >= from_iso8601_timestamp('${filters.since.replace(' ', 'T')}Z')`);
  if (filters.until) window.push(`ts < from_iso8601_timestamp('${filters.until.replace(' ', 'T')}Z')`);
  const sinceFilter = window.length ? `\n    WHERE ${window.join(' AND ')}` : '';
  return `WITH b AS (
    SELECT dt AS bot_dt, ip AS bot_ip, max(reason) AS flagged
    FROM "${database}"."${botsTable}"
    WHERE dt BETWEEN '${botDays.from}' AND '${botDays.to}'${source.daily ? '' : ' AND false'}
    GROUP BY dt, ip${cityCte}
  ), l AS (
    ${source.sql}
  ), r AS (
    SELECT site,
      from_iso8601_timestamp(concat(cast("date" AS varchar), 'T', time, 'Z')) AS ts,
      c_ip AS ip,
      cs_method AS method,
      x_host_header AS host,
      url_decode(cs_uri_stem) AS path,
      sc_status AS status,
      nullif(url_decode(cs_referrer), '-') AS referrer,
      nullif(cs_uri_query, '-') AS query,
      url_decode(cs_user_agent) AS ua,
      regexp_extract(url_decode(cs_cookie), 'dl_vid=([a-z0-9]{8,40})', 1) AS cookie_id,
      regexp_extract(vid_log, '^([a-z0-9]{8,40})(\\.|_|$)', 1) AS logged_id,
      from_utf8(from_hex(regexp_extract(vid_log, '^[a-z0-9]{8,40}\\.((?:[0-9a-f]{2}){1,240})(_|$)', 1))) AS city_raw,
      from_utf8(from_hex(regexp_extract(vid_log, '_m((?:[0-9a-f]{2}){1,40})(_|$)', 1))) AS model_raw,
      regexp_extract(vid_log, '_v([0-9]{1,3}(\\.[0-9]{1,3}){0,3})$', 1) AS platform_version,
      x_edge_result_type AS result,
      sc_bytes AS bytes,
      lower(trim(split_part(coalesce(sc_content_type, '-'), ';', 1))) AS content_type,
      nullif(c_country, '-') AS country,
      CASE WHEN regexp_like(asn, '^[0-9]{1,10}$') THEN asn END AS asn,
      ${cities ? 'db_city' : 'CAST(NULL AS varchar) AS db_city'},
      flagged
    FROM l LEFT JOIN b ON bot_dt = dt AND bot_ip = c_ip${cities ? '\n      LEFT JOIN c ON city_dt = dt AND city_ip = c_ip' : ''}${countryFilter ? `\n    WHERE true${countryFilter}` : ''}
  ), w AS (
    SELECT *,
      CASE WHEN regexp_like(city_raw, '${CITY}') THEN city_raw
        WHEN regexp_like(db_city, '${CITY}') THEN concat(db_city, ' (DB-IP)') END AS city,
      ${HINTS} AS hints,
      ${SOURCE} AS source,
      coalesce(cookie_id, CASE WHEN logged_id IS NOT NULL
        AND bool_or(cookie_id IS NOT NULL) OVER (PARTITION BY coalesce(logged_id, ip)) THEN logged_id END) AS visitor_id,
      CASE WHEN coalesce(ua, '') IN ('', '-') OR regexp_like(lower(coalesce(ua, '')), '${BOT}') THEN 'agent' ELSE flagged END AS bot_reason
    FROM r${sinceFilter}
  ), v AS (
    SELECT *,
      coalesce(visitor_id, concat('ip:', ip)) AS visitor,
      bot_reason IS NOT NULL AS is_bot,
      (method = 'GET' AND status < 400 AND NOT regexp_like(lower(path), '${ASSET}') AND NOT starts_with(path, '/api/')) AS is_page,
      (method = 'GET' AND NOT starts_with(path, '/api/') AND ((status BETWEEN 200 AND 299 AND content_type IN ('text/html', 'application/xhtml+xml'))
        OR (status = 304 AND (NOT regexp_like(lower(path), '\\.[a-z0-9]{1,8}$') OR regexp_like(lower(path), '\\.html?$'))))) AS is_html
    FROM w${filters.bots === 'include' ? '' : filters.bots === 'only' ? '\n    WHERE bot_reason IS NOT NULL' : '\n    WHERE bot_reason IS NULL'}
  )`;
}

// Why a group of requests counts as bots (the latest reason), for row tooltips.
const REASON = 'max_by(bot_reason, ts) FILTER (WHERE bot_reason IS NOT NULL) AS bot_reason';

// Latest known city: requests outside the visitor function (other behaviors, older logs) have none.
const LAST_CITY = 'max_by(city, ts) FILTER (WHERE city IS NOT NULL) AS city';

const TS = (expr) => `date_format(${expr}, '%Y-%m-%dT%H:%i:%sZ')`;

function overviewQueries(filters, env = process.env) {
  const cte = base(filters, env);
  const unit = ['minute', 'hour', 'day'].includes(filters.unit) ? filters.unit : 'day';
  return {
    summary: `${cte}
SELECT count(*) AS requests,
  count_if(is_html) AS pageviews,
  count(DISTINCT visitor) AS visitors,
  count(DISTINCT visitor_id) AS cookie_visitors,
  count(DISTINCT ip) AS ips,
  count_if(is_bot) AS bot_requests,
  count_if(status >= 400) AS errors,
  coalesce(sum(bytes), 0) AS bytes
FROM v`,
    timeseries: `${cte}
SELECT ${TS(`date_trunc('${unit}', ts)`)} AS bucket,
  count(*) AS requests,
  count_if(is_html) AS pageviews,
  count(DISTINCT visitor) AS visitors
FROM v GROUP BY 1 ORDER BY 1`,
    sites: `${cte}
SELECT site, count(*) AS requests,
  count_if(is_html) AS pageviews,
  count(DISTINCT visitor) AS visitors,
  count(DISTINCT ip) AS ips,
  ${TS('max(CASE WHEN is_html THEN ts END)')} AS last_visit
FROM v GROUP BY site ORDER BY pageviews DESC, requests DESC`,
    site_series: `${cte}
SELECT site, ${TS(`date_trunc('${unit}', ts)`)} AS bucket,
  count_if(is_html) AS pageviews
FROM v GROUP BY 1, 2 ORDER BY 1, 2`,
  };
}

// Tables are paged on the server: each call returns one page plus the total number of matching rows.
const PAGE_MAX = 100;
const OFFSET_MAX = 100000;
const SEARCH = /^[\p{L}\p{N}\p{M} ._:/@?=&+~,#%()-]{0,100}$/u;

function searchCondition(q, columns) {
  if (!SEARCH.test(q)) throw new BadRequest('Search may only use letters, digits, spaces and . _ : / @ ? = & + ~ , # % ( ) -');
  const words = q.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const text = `lower(concat_ws(' ', ${columns.map((c) => `coalesce(cast(${c} AS varchar), '')`).join(', ')}))`;
  return words.map((word) => `strpos(${text}, '${word}') > 0`);
}

function pageNumber(value, fallback, min, max) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
}

function requireIp(ip) {
  if (!IP.test(ip || '')) throw new BadRequest('Invalid IP');
  return `ip = '${ip}'`;
}

function requireVisitor(id) {
  if (!VISITOR_ID.test(id || '')) throw new BadRequest('Invalid visitor id');
  return `visitor_id = '${id}'`;
}

// The path is free text, so besides the pattern check its quotes are doubled (the only escape in a
// Trino string literal).
function requirePath(value) {
  if (typeof value !== 'string' || !PAGE_PATH.test(value)) throw new BadRequest('Invalid page path');
  return `path = '${value.replace(/'/g, "''")}'`;
}

const LISTS = {
  ips: (q) => ({
    sql: `SELECT ip, count(*) AS requests, count_if(is_html) AS pageviews,
  array_join(array_sort(array_agg(DISTINCT site)), ',') AS sites,
  ${TS('min(ts)')} AS first_seen, ${TS('max(ts)')} AS last_seen,
  max_by(ua, ts) AS last_ua, max_by(hints, ts) AS last_hints, bool_and(is_bot) AS is_bot, ${REASON}, max_by(country, ts) AS country, ${LAST_CITY}, max_by(asn, ts) AS asn
FROM v GROUP BY ip`,
    search: ['ip', 'sites', 'last_ua', 'country', 'city', 'asn'],
    order: 'last_seen DESC, ip',
  }),
  countries: () => ({
    sql: `SELECT coalesce(country, 'unknown') AS country,
  count(DISTINCT visitor) AS visitors,
  count_if(is_html) AS pageviews,
  count(DISTINCT ip) AS ips,
  count(*) AS requests
FROM v GROUP BY 1`,
    search: ['country'],
    order: 'visitors DESC, requests DESC, country',
  }),
  pages: () => ({
    // Every path except scripts, styles, images and fonts, HTML or not (media and video segments too): views
    // counts requests; html_views the ones that were page views.
    sql: `SELECT site, path, count(*) AS views, count_if(is_html) AS html_views, count(DISTINCT visitor) AS visitors
FROM v WHERE is_page GROUP BY site, path`,
    search: ['path'],
    order: 'views DESC, path',
  }),
  referrers: (q, env) => {
    const { rootDomain } = settings(env);
    const internal = `(^|\\.)${rootDomain.replace(/[^a-z0-9.-]/gi, '').replace(/\./g, '\\.')}$`;
    return {
      sql: `SELECT url_extract_host(referrer) AS referrer, count(*) AS views, count(DISTINCT visitor) AS visitors
FROM v WHERE is_page AND referrer IS NOT NULL
  AND NOT regexp_like(coalesce(url_extract_host(referrer), ''), '${internal}')
GROUP BY 1`,
      search: ['referrer'],
      order: 'views DESC, referrer',
    };
  },
  requests: (q) => {
    const conditions = [];
    if (q.visitor !== undefined) conditions.push(requireVisitor(q.visitor));
    if (q.ip) conditions.push(requireIp(q.ip));
    if (q.path !== undefined) conditions.push(requirePath(q.path));
    if (q.pages === 'only') conditions.push('is_page');
    return {
      // The IP and Visitor pages show everything an IP or visitor did, bots included.
      allBots: Boolean(q.ip || q.visitor),
      sql: `SELECT ${TS('ts')} AS time, site, ip, country, city, asn, visitor_id, method, path, status, referrer, ua, hints, result, is_bot, bot_reason, is_page
FROM v${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''}`,
      search: ['site', 'ip', 'country', 'city', 'method', 'path', 'status', 'referrer', 'ua'],
      order: '"time" DESC, ip, path',
    };
  },
  // The visitors who viewed one page, newest first.
  page_visitors: (q) => ({
    sql: `SELECT visitor, max(visitor_id) AS visitor_id, count(*) AS views, count(DISTINCT ip) AS ips, max_by(ip, ts) AS last_ip,
  max_by(country, ts) AS country, ${LAST_CITY}, ${TS('min(ts)')} AS first_seen, ${TS('max(ts)')} AS last_seen, max_by(ua, ts) AS last_ua, max_by(hints, ts) AS last_hints,
  max_by(asn, ts) AS asn, min_by(source, ts) AS source, bool_and(is_bot) AS is_bot, ${REASON}
FROM v WHERE is_page AND ${requirePath(q.path)}
GROUP BY visitor`,
    search: ['visitor_id', 'last_ip', 'country', 'city', 'source', 'last_ua'],
    order: 'last_seen DESC, visitor',
  }),
  // The IP addresses one page was viewed from.
  page_ips: (q) => ({
    sql: `SELECT ip, count(*) AS views, count(DISTINCT visitor) AS visitors, max_by(country, ts) AS country, ${LAST_CITY},
  ${TS('min(ts)')} AS first_seen, ${TS('max(ts)')} AS last_seen, max_by(ua, ts) AS last_ua, max_by(hints, ts) AS last_hints, bool_and(is_bot) AS is_bot, ${REASON}, max_by(asn, ts) AS asn
FROM v WHERE is_page AND ${requirePath(q.path)}
GROUP BY ip`,
    search: ['ip', 'country', 'city', 'last_ua'],
    order: 'last_seen DESC, ip',
  }),
  // Other IPs that used a visitor ID also seen on this IP (likely the same person).
  related: (q) => {
    const match = requireIp(q.ip);
    return {
      allSites: true,
      sql: `SELECT ip, count(*) AS requests, count_if(is_html) AS pageviews,
  array_join(array_sort(array_agg(DISTINCT site)), ',') AS sites,
  ${TS('max(ts)')} AS last_seen, max_by(ua, ts) AS last_ua, max_by(hints, ts) AS last_hints, max_by(country, ts) AS country, ${LAST_CITY},
  max_by(asn, ts) AS asn, bool_and(is_bot) AS is_bot, ${REASON}
FROM v
WHERE NOT ${match} AND visitor_id IN (SELECT visitor_id FROM v WHERE ${match} AND visitor_id IS NOT NULL)
GROUP BY ip`,
      search: ['ip', 'sites', 'last_ua', 'country', 'city'],
      order: 'last_seen DESC, ip',
    };
  },
  // The IP addresses one visitor ID was seen on.
  visitor_ips: (q) => ({
    allSites: true,
    sql: `SELECT ip, count(*) AS requests, count_if(is_html) AS pageviews,
  array_join(array_sort(array_agg(DISTINCT site)), ',') AS sites,
  ${TS('min(ts)')} AS first_seen, ${TS('max(ts)')} AS last_seen, max_by(ua, ts) AS last_ua, max_by(hints, ts) AS last_hints, max_by(country, ts) AS country, ${LAST_CITY},
  max_by(asn, ts) AS asn, bool_and(is_bot) AS is_bot, ${REASON}
FROM v WHERE ${requireVisitor(q.visitor)}
GROUP BY ip`,
    search: ['ip', 'sites', 'last_ua', 'country', 'city'],
    order: 'last_seen DESC, ip',
  }),
  // The pages one visitor ID viewed, most recent first.
  visitor_pages: (q) => ({
    allSites: true,
    sql: `SELECT site, path, count(*) AS views, ${TS('min(ts)')} AS first_seen, ${TS('max(ts)')} AS last_seen
FROM v WHERE is_page AND ${requireVisitor(q.visitor)}
GROUP BY site, path`,
    search: ['site', 'path'],
    order: 'last_seen DESC, site, path',
  }),
  // The user agents bots sent, busiest first (the Bots page).
  agents: () => ({
    sql: `SELECT ua, count(*) AS requests, count(DISTINCT ip) AS ips,
  array_join(array_sort(array_agg(DISTINCT site)), ',') AS sites,
  ${TS('max(ts)')} AS last_seen, ${REASON}
FROM v GROUP BY ua`,
    search: ['ua', 'sites'],
    order: 'requests DESC, ua',
  }),
  cookies: (q) => ({
    allSites: true,
    sql: `SELECT visitor_id, count(*) AS requests, count_if(is_html) AS pageviews,
  array_join(array_sort(array_agg(DISTINCT site)), ',') AS sites,
  ${TS('min(ts)')} AS first_seen, ${TS('max(ts)')} AS last_seen
FROM v WHERE ${requireIp(q.ip)} AND visitor_id IS NOT NULL
GROUP BY visitor_id`,
    search: ['visitor_id', 'sites'],
    order: 'last_seen DESC, visitor_id',
  }),
};

function listQuery(filters, query = {}, env = process.env) {
  if (!Object.hasOwn(LISTS, query.list || '')) throw new BadRequest('Unknown list');
  const list = LISTS[query.list](query, env);
  const limit = pageNumber(query.limit, 20, 1, PAGE_MAX);
  const offset = pageNumber(query.offset, 0, 0, OFFSET_MAX);
  const where = [...(list.where || []), ...searchCondition(query.q || '', list.search)];
  return {
    limit,
    offset,
    sql: `${base(list.allSites ? { ...filters, site: 'all', country: null, bots: 'include' } : list.allBots ? { ...filters, bots: 'include' } : filters, env)}
SELECT *, count(*) OVER () AS total FROM (
${list.sql}
) t${where.length ? `\nWHERE ${where.join(' AND ')}` : ''}
ORDER BY ${list.order}
OFFSET ${offset} LIMIT ${limit}`,
  };
}

// Summary of one IP address across every site; its long lists come from listQuery.
function ipQueries(filters, ip, env = process.env) {
  const match = requireIp(ip);
  const { database, reputationTable } = settings(env);
  const cte = base({ ...filters, site: 'all', country: null, bots: 'include' }, env);
  return {
    summary: `${cte}
SELECT count(*) AS requests, count_if(is_html) AS pageviews,
  max_by(country, ts) AS country, count(DISTINCT country) AS countries, ${LAST_CITY}, max_by(asn, ts) AS asn,
  count(DISTINCT site) AS sites, count(DISTINCT date(ts)) AS days,
  ${TS('min(ts)')} AS first_seen, ${TS('max(ts)')} AS last_seen,
  count(DISTINCT visitor_id) AS cookies,
  max_by(ua, ts) AS last_ua, max_by(hints, ts) AS last_hints, bool_and(is_bot) AS is_bot,
  array_join(array_sort(array_agg(DISTINCT bot_reason) FILTER (WHERE bot_reason IS NOT NULL)), ',') AS bot_reasons,
  count(DISTINCT ua) AS user_agents, count_if(status >= 400) AS errors
FROM v WHERE ${match}`,
    sites: `${cte}
SELECT site, count(*) AS requests, count_if(is_html) AS pageviews,
  ${TS('min(ts)')} AS first_seen, ${TS('max(ts)')} AS last_seen
FROM v WHERE ${match}
GROUP BY site ORDER BY max(ts) DESC`,
    // The latest AbuseIPDB result (bots.js), whenever it was checked.
    reputation: `SELECT max_by(score, checked) AS score, max_by(reports, checked) AS reports, max_by(usage_type, checked) AS usage_type,
  max_by(isp, checked) AS isp, max_by(is_tor, checked) AS is_tor, max(checked) AS checked
FROM "${database}"."${reputationTable}" WHERE ${match}
HAVING count(*) > 0`,
  };
}

// Summary of one dl_vid visitor ID across every site, bots included; its long lists come from listQuery.
function visitorQueries(filters, id, env = process.env) {
  const match = requireVisitor(id);
  const cte = base({ ...filters, site: 'all', country: null, bots: 'include' }, env);
  return {
    summary: `${cte}
SELECT count(*) AS requests, count_if(is_html) AS pageviews,
  max_by(country, ts) AS country, count(DISTINCT country) AS countries, ${LAST_CITY}, max_by(asn, ts) AS asn,
  count(DISTINCT site) AS sites, count(DISTINCT date(ts)) AS days, count(DISTINCT ip) AS ips, max_by(ip, ts) AS last_ip,
  ${TS('min(ts)')} AS first_seen, ${TS('max(ts)')} AS last_seen,
  max_by(ua, ts) AS last_ua, max_by(hints, ts) AS last_hints, bool_and(is_bot) AS is_bot,
  array_join(array_sort(array_agg(DISTINCT bot_reason) FILTER (WHERE bot_reason IS NOT NULL)), ',') AS bot_reasons,
  count(DISTINCT ua) AS user_agents, count_if(status >= 400) AS errors
FROM v WHERE ${match}`,
    sites: `${cte}
SELECT site, count(*) AS requests, count_if(is_html) AS pageviews,
  ${TS('min(ts)')} AS first_seen, ${TS('max(ts)')} AS last_seen
FROM v WHERE ${match}
GROUP BY site ORDER BY max(ts) DESC`,
    // From the page script: each page view this visitor ID read, with the totals over the whole period.
    reading: `${readingCte({ ...filters, site: 'all', country: null, bots: 'include' }, match, env)}
SELECT ${TS('ts')} AS time, site, path, seconds, scroll, screen, ip, country,
  count(*) OVER () AS total_views, sum(seconds) OVER () AS total_seconds
FROM x ORDER BY ts DESC LIMIT ${PAGE_MAX}`,
  };
}

// Client-reported video audience events share the page_events access-log table. A session is attributed to its
// earliest observed report (even if n=1 was lost); only reports in the selected window contribute watch time, so
// adjacent windows never count one session twice. Sessions whose earliest observed report has n>1 are estimates.
function videoAudienceQuery(filters, env = process.env) {
  const { database, eventsTable } = settings(env);
  const day = (value) => value.replace(/-/g, '/');
  const historyStart = day(isoDay(filters.now - 365 * DAY_MS));
  const window = [`dt BETWEEN '${day(filters.startDay)}' AND '${day(filters.endDay)}'`];
  if (filters.since) window.push(`ts >= from_iso8601_timestamp('${filters.since.replace(' ', 'T')}Z')`);
  if (filters.until) window.push(`ts < from_iso8601_timestamp('${filters.until.replace(' ', 'T')}Z')`);
  return `WITH raw AS (
  SELECT dt, from_iso8601_timestamp(concat("date", 'T', time, 'Z')) AS ts, split(url_decode(log_data), '.') AS f
  FROM "${database}"."${eventsTable}"
  WHERE dt BETWEEN '${historyStart}' AND '${day(filters.endDay)}'
    AND cs_uri_stem = '/t/v' AND log_data LIKE '2.%'
), parsed AS (
  SELECT dt, ts, f[2] AS sid, try_cast(f[3] AS integer) AS seq, f[4] AS video_id,
    f[5] AS source, try_cast(f[6] AS integer) AS seconds
  FROM raw
  WHERE cardinality(f) = 6 AND regexp_like(f[2], '^[a-f0-9]{32}$')
    AND regexp_like(f[3], '^[1-9][0-9]{0,5}$')
    AND regexp_like(f[4], '^[A-Za-z0-9_-]{1,80}$')
    AND regexp_like(f[5], '^(watch|embed)$')
    AND regexp_like(f[6], '^(0|[1-9][0-9]{0,4})$') AND try_cast(f[6] AS integer) <= 86400
), first_reports AS (
  SELECT video_id, sid, min(ts) AS first_seen, min_by(source, ts) AS source, min_by(seq, ts) AS first_seq
  FROM parsed
  GROUP BY video_id, sid
), starts AS (
  SELECT * FROM first_reports
  WHERE ${window.slice(1).length ? window.slice(1).map((w) => w.replace(/\bts\b/g, 'first_seen')).join(' AND ') + ' AND ' : ''}date(first_seen) BETWEEN DATE '${filters.startDay}' AND DATE '${filters.endDay}'
), in_window AS (
  SELECT * FROM parsed WHERE ${window.join(' AND ')}
), ranked AS (
  SELECT *, row_number() OVER (PARTITION BY video_id, sid ORDER BY seq DESC, ts DESC) AS rn
  FROM in_window
)
SELECT starts.video_id, starts.source, count(*) AS plays, count_if(starts.first_seq > 1) AS estimated_plays,
  sum(ranked.seconds) AS watch_seconds,
  round(avg(ranked.seconds)) AS average_watch_seconds
FROM starts JOIN ranked ON starts.video_id = ranked.video_id AND starts.sid = ranked.sid AND ranked.rn = 1
GROUP BY starts.video_id, starts.source
ORDER BY watch_seconds DESC, plays DESC, starts.video_id, starts.source`;
}

// The Bots page: what the bots did in the period (always bots only).
function botQueries(filters, env = process.env) {
  const cte = base({ ...filters, bots: 'only' }, env);
  const unit = ['minute', 'hour', 'day'].includes(filters.unit) ? filters.unit : 'day';
  return {
    summary: `${cte}
SELECT count(*) AS requests, count(DISTINCT ip) AS ips, count(DISTINCT ua) AS user_agents,
  count(DISTINCT site) AS sites, count_if(status >= 400) AS errors,
  ${TS('min(ts)')} AS first_seen, ${TS('max(ts)')} AS last_seen
FROM v`,
    timeseries: `${cte}
SELECT ${TS(`date_trunc('${unit}', ts)`)} AS bucket, count(*) AS requests, count(DISTINCT ip) AS ips
FROM v GROUP BY 1 ORDER BY 1`,
    reasons: `${cte}
SELECT bot_reason AS reason, count(*) AS requests, count(DISTINCT ip) AS ips
FROM v GROUP BY 1 ORDER BY requests DESC, reason`,
    sites: `${cte}
SELECT site, count(*) AS requests, count(DISTINCT ip) AS ips, ${TS('max(ts)')} AS last_seen
FROM v GROUP BY site ORDER BY requests DESC, site`,
  };
}

// Page script reports (functions/page-events.js) matching `match` (one page, or one visitor ID), one row per
// page view with its latest totals.
// The log line is 1.<view>.<n>.<site>.<dl_vid>.<seconds>.<scroll %>.<screen>.<load ms>.<errors>.<hex path>.
// Bots are judged as for requests: by user agent, and by the daily verdict for the reporting IP.
function readingCte(filters, match, env = process.env) {
  const { database, eventsTable, botsTable } = settings(env);
  const day = (value) => value.replace(/-/g, '/');
  const window = [];
  if (filters.since) window.push(`ts >= from_iso8601_timestamp('${filters.since.replace(' ', 'T')}Z')`);
  if (filters.until) window.push(`ts < from_iso8601_timestamp('${filters.until.replace(' ', 'T')}Z')`);
  const country = !filters.country ? '' : filters.country === 'unknown' ? " AND country IS NULL" : ` AND country = '${filters.country}'`;
  const bots = filters.bots === 'include' ? '' : filters.bots === 'only' ? ' WHERE bot_reason IS NOT NULL' : ' WHERE bot_reason IS NULL';
  return `WITH b AS (
  SELECT dt AS bot_dt, ip AS bot_ip, max(reason) AS flagged
  FROM "${database}"."${botsTable}"
  WHERE dt BETWEEN '${filters.startDay}' AND '${filters.endDay}'
  GROUP BY dt, ip
), e AS (
  SELECT from_iso8601_timestamp(concat("date", 'T', time, 'Z')) AS ts, "date" AS day, c_ip AS ip,
    url_decode(cs_user_agent) AS ua, nullif(c_country, '-') AS country, split(url_decode(log_data), '.') AS f
  FROM "${database}"."${eventsTable}"
  WHERE dt BETWEEN '${day(filters.startDay)}' AND '${day(filters.endDay)}'
    AND cs_uri_stem = '/t/e' AND log_data LIKE '1.%'
), r AS (
  SELECT ts, ip, ua, country, flagged, f[2] AS view_id, f[4] AS site, nullif(f[5], '') AS visitor_id,
    cast(f[6] AS integer) AS seconds, cast(f[7] AS integer) AS scroll, nullif(f[8], '') AS screen,
    try_cast(f[9] AS integer) AS load_ms, cast(f[10] AS integer) AS errors, from_utf8(from_hex(f[11])) AS path
  FROM e LEFT JOIN b ON bot_dt = day AND bot_ip = ip
  WHERE cardinality(f) = 11 AND regexp_like(f[2], '^[a-z0-9]{6,16}$') AND regexp_like(f[6], '^[0-9]{1,5}$')
    AND regexp_like(f[7], '^[0-9]{1,3}$') AND regexp_like(f[10], '^[0-9]{1,3}$') AND regexp_like(f[11], '^([0-9a-f]{2})+$')
), pv AS (
  SELECT view_id, min(ts) AS ts, arbitrary(site) AS site, arbitrary(path) AS path,
    max(seconds) AS seconds, max(scroll) AS scroll, max(errors) AS errors,
    max(visitor_id) AS visitor_id, arbitrary(ip) AS ip, arbitrary(ua) AS ua, arbitrary(country) AS country,
    arbitrary(screen) AS screen, max(load_ms) AS load_ms,
    CASE WHEN bool_or(coalesce(ua, '') IN ('', '-') OR regexp_like(lower(coalesce(ua, '')), '${BOT}')) THEN 'agent'
      ELSE max(flagged) END AS bot_reason
  FROM r
  WHERE ${match}${country}
  GROUP BY view_id
), rv AS (
  SELECT *, coalesce(visitor_id, concat('ip:', ip)) AS visitor FROM pv${window.length ? `\n  WHERE ${window.join(' AND ')}` : ''}
), x AS (
  SELECT * FROM rv${bots}
)`;
}

// Time-on-page and scroll buckets, in display order.
const SECONDS_BUCKET = `CASE WHEN seconds < 10 THEN '1 under 10 s' WHEN seconds < 30 THEN '2 10-30 s'
  WHEN seconds < 60 THEN '3 30 s-1 min' WHEN seconds < 180 THEN '4 1-3 min' ELSE '5 3 min or more' END`;
const SCROLL_BUCKET = `CASE WHEN scroll < 25 THEN '1 under 25%' WHEN scroll < 50 THEN '2 25-49%'
  WHEN scroll < 75 THEN '3 50-74%' WHEN scroll < 90 THEN '4 75-89%' ELSE '5 90-100%' END`;

// Summary and chart of one page on one site.
function pageQueries(filters, pagePath, env = process.env) {
  if (filters.site === 'all') throw new BadRequest('Choose a site');
  const match = `is_page AND ${requirePath(pagePath)}`;
  const cte = base(filters, env);
  const unit = ['minute', 'hour', 'day'].includes(filters.unit) ? filters.unit : 'day';
  const reading = readingCte(filters, `site = '${filters.site}' AND ${requirePath(pagePath)}`, env);
  return {
    summary: `${cte}
SELECT count(*) AS views, count(DISTINCT visitor) AS visitors, count(DISTINCT ip) AS ips,
  count(DISTINCT country) AS countries, ${TS('min(ts)')} AS first_seen, ${TS('max(ts)')} AS last_seen
FROM v WHERE ${match}`,
    timeseries: `${cte}
SELECT ${TS(`date_trunc('${unit}', ts)`)} AS bucket, count(*) AS views, count(DISTINCT visitor) AS visitors
FROM v WHERE ${match} GROUP BY 1 ORDER BY 1`,
    // How visitors first arrived at the page (a visitor counts once, under their first view).
    sources: `${cte}
SELECT source, count(*) AS visitors, sum(views) AS views FROM (
  SELECT visitor, min_by(source, ts) AS source, count(*) AS views FROM v WHERE ${match} GROUP BY visitor
) GROUP BY source ORDER BY visitors DESC, source`,
    // From the page script: how long the page was read and how far it was scrolled.
    reading: `${reading}
SELECT count(*) AS views, count(DISTINCT visitor) AS visitors,
  approx_percentile(seconds, 0.5) AS median_seconds, round(avg(seconds)) AS average_seconds,
  approx_percentile(scroll, 0.5) AS median_scroll, count_if(scroll >= 90) AS read_to_end,
  approx_percentile(load_ms, 0.5) AS median_load_ms, count_if(errors > 0) AS with_errors
FROM x`,
    reading_buckets: `${reading}
SELECT 'time' AS kind, ${SECONDS_BUCKET} AS bucket, count(*) AS views FROM x GROUP BY 2
UNION ALL
SELECT 'scroll', ${SCROLL_BUCKET}, count(*) FROM x GROUP BY 2
ORDER BY 1, 2`,
    reading_views: `${reading}
SELECT ${TS('ts')} AS time, visitor, ip, country, seconds, scroll, screen, load_ms, errors, ua, bot_reason,
  bot_reason IS NOT NULL AS is_bot
FROM x ORDER BY ts DESC LIMIT ${PAGE_MAX}`,
  };
}

module.exports = { BOT, CATCH_UP_DAYS, CITIES_FROM, COMPLETE_DAYS, BadRequest, IP, PAGE_MAX, base, botQueries, isoDay, ipQueries, layout, listQuery, overviewQueries, pageQueries, parseFilters, settings, sqlTime, videoAudienceQuery, visitorQueries };
