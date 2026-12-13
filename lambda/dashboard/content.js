'use strict';

// Content reports: what the collector (lambda/collector, table content_events) recorded about articles, videos and
// page views, for the signed-in dashboard and the managed read API (/api/content). Private, owner-only data.
//
// Counting rules (also in the Architecture docs):
// - Test events (test=true) are never counted.
// - An event is kept once per (pv, n): retried or duplicated batches do not count twice.
// - Cumulative figures (watch/visible seconds, completion, depth, buffering) are the maximum reported in a session,
//   so lost, repeated or out-of-order reports never inflate them.
// - A play/read session (ct, cid, sid) counts in the period it started (its first received event). A session whose
//   start event (v_start / a_start) was lost still counts, flagged as "estimated".
// - Bots, as on every other private report: a page view is a bot when any of its events came with a bot or empty user
//   agent, or from an IP the daily bot job flagged for that UTC day (bot_ips). Days the job has not processed yet count
//   as people; their totals can drop once it runs. bots=hide (default) | include | only.
// - Visitors: the signed dl_vid cookie, else the embed cookie dl_evid, else the IP address ("ip:<ip>", an estimate:
//   IPs are shared and change). Neither a cookie nor an IP is a reliable person.
// - Signed-in users: once someone signs in to a dliu.com app (the Blog or this dashboard; see signed.js) in a
//   browser, every view or play that browser starts from that first sign-in on is signed-in, for good (signing out
//   or the session expiring changes nothing: it is still the same visitor ID). Views it started before the first
//   sign-in stay ordinary views: a sign-in never takes back a view already counted; only the scheduled bot check can
//   (bots=hide). Matched by visitor ID (and the unsigned ID the browser had before). signed=hide (default) |
//   include | only. Cookie-less (IP) visitors and legacy /t/v plays cannot be matched, so they are never signed-in.
// - Capped counts: a session counts only if the same visitor's previous session of the same item started at least
//   60 minutes earlier (raw counts every session).
// - Legacy video reports (/t/v, before the collector) are included in video plays and watch time, as source
//   "legacy-watch" or "legacy-embed", identified by IP only.
const { BOT, BadRequest, settings } = require('./queries');

const CONTENT_ID = /^[A-Za-z0-9_-]{1,80}$/;
const CONTENT_TYPES = ['article', 'video'];
const VISITOR = /^([a-z0-9]{8,40}|ip:[0-9a-fA-F:.]{2,45})$/;
const ROW_MAX = 500;
const LEGACY_FROM = '2026-11-01';

const num = (field) => `try_cast(json_extract_scalar(d, '$.${field}') AS double)`;
const str = (field) => `json_extract_scalar(d, '$.${field}')`;
const TS = (expr) => `date_format(${expr}, '%Y-%m-%dT%H:%i:%sZ')`;

const SIGNED_MODES = ['hide', 'include', 'only'];
function signedMode(value) {
  if (value === undefined || value === '') return 'hide';
  if (!SIGNED_MODES.includes(value)) throw new BadRequest('signed must be hide, include or only');
  return value;
}

function contentScope(params = {}) {
  const ct = params.ct || null;
  if (ct !== null && !CONTENT_TYPES.includes(ct)) throw new BadRequest('ct must be article or video');
  const id = params.id || null;
  if (id !== null && !CONTENT_ID.test(id)) throw new BadRequest('Invalid content id');
  if (id !== null && ct === null) throw new BadRequest('Choose a content type');
  const tzo = params.tzo === undefined ? 0 : Number(params.tzo);
  if (!Number.isInteger(tzo) || tzo < -840 || tzo > 840) throw new BadRequest('tzo must be minutes between -840 and 840');
  return { ct, id, tzo };
}

// The shared CTEs: ce holds every kept event (one row per event) with bot_reason, visitor and pv_start.
function contentBase(filters, env = process.env, { allSites = false, bots = filters.bots, signed = filters.signed || 'hide' } = {}) {
  const { database, botsTable, contentTable, signedTable } = settings(env);
  const site = allSites || filters.site === 'all' ? '' : ` AND site = '${filters.site}'`;
  const country = allSites || !filters.country ? ''
    : filters.country === 'unknown' ? " AND coalesce(country, '') IN ('', '-')" : ` AND country = '${filters.country}'`;
  const window = [];
  if (filters.since) window.push(`pv_start >= from_iso8601_timestamp('${filters.since.replace(' ', 'T')}Z')`);
  if (filters.until) window.push(`pv_start < from_iso8601_timestamp('${filters.until.replace(' ', 'T')}Z')`);
  const botFilter = bots === 'include' ? [] : bots === 'only' ? ['bot_reason IS NOT NULL'] : ['bot_reason IS NULL'];
  const signedFilter = signed === 'include' ? [] : signed === 'only' ? ['signed_in'] : ['NOT signed_in'];
  const where = [...window, ...botFilter, ...signedFilter];
  return `WITH b AS (
  SELECT dt AS bot_dt, ip AS bot_ip, max(reason) AS flagged
  FROM "${database}"."${botsTable}"
  WHERE dt BETWEEN '${filters.startDay}' AND '${filters.endDay}'
  GROUP BY dt, ip
), raw AS (
  SELECT site, dt, from_iso8601_timestamp(rt) AS ts, ip, nullif(country, '') AS country, nullif(asn, '') AS asn, ua,
    nullif(vid, '') AS vid, nullif(evid, '') AS evid, pv, e, n, ct, cid, sid, d,
    row_number() OVER (PARTITION BY pv, n ORDER BY rt) AS copy
  FROM "${database}"."${contentTable}"
  WHERE dt BETWEEN '${filters.startDay}' AND '${filters.endDay}' AND coalesce(test, false) = false${site}${country}
), j AS (
  SELECT raw.*,
    CASE WHEN coalesce(ua, '') IN ('', '-') OR regexp_like(lower(coalesce(ua, '')), '${BOT}') THEN 'agent' ELSE flagged END AS event_bot
  FROM raw LEFT JOIN b ON bot_dt = dt AND bot_ip = ip
  WHERE copy = 1
), k AS (
  SELECT *,
    max(event_bot) OVER (PARTITION BY pv) AS bot_reason,
    coalesce(max(vid) OVER (PARTITION BY pv), max(evid) OVER (PARTITION BY pv), concat('ip:', min(ip) OVER (PARTITION BY pv))) AS visitor,
    min(ts) OVER (PARTITION BY pv) AS pv_start
  FROM j
), sv AS (
  SELECT vid AS signed_vid, min(from_iso8601_timestamp(t)) AS first_sign_in
  FROM "${database}"."${signedTable}" WHERE vid IS NOT NULL AND vid <> '' AND t IS NOT NULL GROUP BY vid
), ks AS (
  SELECT k.*, coalesce(k.pv_start >= sv.first_sign_in, false) AS signed_in FROM k LEFT JOIN sv ON sv.signed_vid = k.visitor
), ce AS (
  SELECT * FROM ks${where.length ? `\n  WHERE ${where.join(' AND ')}` : ''}
)`;
}

// Legacy /t/v play reports (2.<sid>.<n>.<video>.<watch|embed>.<seconds>) as video sessions, judged for bots like
// the rest. Their pseudonymous visitor is the IP (they carry no visitor ID).
function legacyVideoCte(filters, env, bots, id) {
  const { database, eventsTable } = settings(env);
  const day = (value) => value.replace(/-/g, '/');
  const from = filters.startDay > LEGACY_FROM ? filters.startDay : LEGACY_FROM;
  const window = [];
  if (filters.since) window.push(`start >= from_iso8601_timestamp('${filters.since.replace(' ', 'T')}Z')`);
  if (filters.until) window.push(`start < from_iso8601_timestamp('${filters.until.replace(' ', 'T')}Z')`);
  const botFilter = bots === 'include' ? [] : bots === 'only' ? ['bot_reason IS NOT NULL'] : ['bot_reason IS NULL'];
  // Legacy plays carry no visitor ID, so they are never a signed-in browser's.
  if (filters.signed === 'only') botFilter.push('false');
  const country = !filters.country ? '' : filters.country === 'unknown' ? " AND coalesce(c_country, '-') = '-'" : ` AND c_country = '${filters.country}'`;
  return `, lraw AS (
  SELECT replace(dt, '/', '-') AS dt, from_iso8601_timestamp(concat("date", 'T', time, 'Z')) AS ts, c_ip AS ip,
    nullif(c_country, '-') AS country, url_decode(cs_user_agent) AS ua, split(url_decode(log_data), '.') AS f
  FROM "${database}"."${eventsTable}"
  WHERE dt BETWEEN '${day(from)}' AND '${day(filters.endDay)}' AND cs_uri_stem = '/t/v' AND log_data LIKE '2.%'${country}
), lp AS (
  SELECT lraw.*, f[2] AS sid, try_cast(f[3] AS integer) AS seq, f[4] AS cid, f[5] AS source, try_cast(f[6] AS integer) AS seconds,
    CASE WHEN coalesce(ua, '') IN ('', '-') OR regexp_like(lower(coalesce(ua, '')), '${BOT}') THEN 'agent' ELSE flagged END AS event_bot
  FROM lraw LEFT JOIN b ON bot_dt = dt AND bot_ip = ip
  WHERE cardinality(f) = 6 AND regexp_like(f[2], '^[a-f0-9]{32}$') AND regexp_like(f[3], '^[1-9][0-9]{0,5}$')
    AND regexp_like(f[4], '^[A-Za-z0-9_-]{1,80}$') AND regexp_like(f[5], '^(watch|embed)$')
    AND regexp_like(f[6], '^(0|[1-9][0-9]{0,4})$') AND try_cast(f[6] AS integer) <= 86400${id ? ` AND f[4] = '${id}'` : ''}
), lv AS (
  SELECT * FROM (
    SELECT 'video' AS site, cid, sid, min(ts) AS start, concat('ip:', min_by(ip, ts)) AS visitor, max(event_bot) AS bot_reason,
      min_by(country, ts) AS country, concat('legacy-', min_by(source, ts)) AS src, '' AS org, min_by(seq, ts) > 1 AS estimated,
      max(seconds) AS w
    FROM lp GROUP BY cid, sid
  )${[...window, ...botFilter].length ? `\n  WHERE ${[...window, ...botFilter].join(' AND ')}` : ''}
)`;
}

// One row per video play session, collector and legacy, with the capped flag.
function videoSessions(filters, env, scope, bots) {
  const legacy = filters.site === 'all' || filters.site === 'video';
  const idFilter = scope.id ? ` AND cid = '${scope.id}'` : '';
  const flag = (k, extra = '') => `count_if(e = 'v_ev' AND ${str('k')} = '${k}'${extra})`;
  return `${legacy ? legacyVideoCte(filters, env, bots, scope.id) : ''}, vc AS (
  SELECT site, cid, sid, min(ts) AS start, arbitrary(visitor) AS visitor, max(bot_reason) AS bot_reason, min_by(country, ts) AS country,
    coalesce(max_by(${str('src')}, n) FILTER (WHERE e = 'v_start'), 'unknown') AS src,
    coalesce(max_by(${str('org')}, n) FILTER (WHERE e = 'v_start'), '') AS org,
    NOT bool_or(e = 'v_start') AS estimated,
    coalesce(max(${num('w')}) FILTER (WHERE e = 'v_prog'), 0) AS w,
    max(${num('dur')}) FILTER (WHERE e = 'v_start') AS dur,
    max(${num('auto')}) FILTER (WHERE e = 'v_start') AS auto,
    max(${num('muted')}) FILTER (WHERE e = 'v_start') AS muted,
    max(${num('cmp')}) FILTER (WHERE e = 'v_prog') AS cmp,
    max(${num('rep')}) FILTER (WHERE e = 'v_prog') AS rep,
    max_by(${str('b')}, n) FILTER (WHERE e = 'v_prog') AS bitmap,
    max_by(${num('bs')}, n) FILTER (WHERE e = 'v_prog') AS bs,
    max_by(${num('nb')}, n) FILTER (WHERE e = 'v_prog') AS nb,
    max_by(${num('startup')}, n) FILTER (WHERE e = 'v_qoe') AS startup,
    max(${num('bufn')}) FILTER (WHERE e = 'v_qoe') AS bufn,
    max(${num('bufms')}) FILTER (WHERE e = 'v_qoe') AS bufms,
    max(${num('qsw')}) FILTER (WHERE e = 'v_qoe') AS qsw,
    max_by(${num('kbps')}, n) FILTER (WHERE e = 'v_qoe') AS kbps,
    max_by(${str('q')}, n) FILTER (WHERE e = 'v_qoe') AS quality,
    max_by(nullif(${str('err')}, ''), n) FILTER (WHERE e = 'v_qoe') AS err,
    ${flag('seek')} AS seeks, ${flag('pause')} AS pauses, ${flag('error')} AS errors,
    ${flag('fullscreen', ` AND ${str('val')} = '1'`)} AS fullscreens,
    ${flag('captions', ` AND ${str('val')} <> 'off'`)} AS captions,
    ${flag('rate', ` AND ${str('val')} <> '1'`)} AS rate_changes
  FROM ce WHERE ct = 'video'${idFilter}
  GROUP BY site, cid, sid
), vall AS (
  SELECT site, cid, sid, start, visitor, bot_reason, country, src, org, estimated, w, dur, auto, muted, cmp, rep, bitmap, bs, nb,
    startup, bufn, bufms, qsw, kbps, quality, err, seeks, pauses, errors, fullscreens, captions, rate_changes FROM vc${legacy ? `
  UNION ALL
  SELECT site, cid, sid, start, visitor, bot_reason, country, src, org, estimated, w, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
    NULL, NULL, NULL, NULL, NULL, NULL, NULL, 0, 0, 0, 0, 0, 0 FROM lv` : ''}
), vs AS (
  SELECT *, CASE WHEN lag(start) OVER (PARTITION BY site, cid, visitor ORDER BY start) IS NULL
    OR date_diff('second', lag(start) OVER (PARTITION BY site, cid, visitor ORDER BY start), start) >= 3600 THEN 1 ELSE 0 END AS capped
  FROM vall
)`;
}

// One row per article read session.
function articleSessions(scope) {
  const idFilter = scope.id ? ` AND cid = '${scope.id}'` : '';
  return `, ac AS (
  SELECT site, cid, sid, min(ts) AS start, arbitrary(visitor) AS visitor, max(bot_reason) AS bot_reason, min_by(country, ts) AS country,
    NOT bool_or(e = 'a_start') AS estimated,
    coalesce(max(${num('vis')}) FILTER (WHERE e = 'a_prog'), 0) AS vis,
    coalesce(max(${num('act')}) FILTER (WHERE e = 'a_prog'), 0) AS act,
    coalesce(max(${num('idle')}) FILTER (WHERE e = 'a_prog'), 0) AS idle,
    coalesce(max(${num('depth')}) FILTER (WHERE e = 'a_prog'), 0) AS depth,
    coalesce(max(${num('cp')}) FILTER (WHERE e = 'a_prog'), 0) AS copies,
    coalesce(max(${num('cc')}) FILTER (WHERE e = 'a_prog'), 0) AS copied_chars,
    max_by(json_extract(d, '$.sec'), n) FILTER (WHERE e = 'a_prog') AS sec,
    count_if(e = 'click') AS clicks
  FROM ce WHERE ct = 'article'${idFilter}
  GROUP BY site, cid, sid
), asx AS (
  SELECT *, CASE WHEN lag(start) OVER (PARTITION BY site, cid, visitor ORDER BY start) IS NULL
    OR date_diff('second', lag(start) OVER (PARTITION BY site, cid, visitor ORDER BY start), start) >= 3600 THEN 1 ELSE 0 END AS capped
  FROM ac
)`;
}

// Page views (one row per pv) with their context, for audience, journeys, heatmaps and performance.
const PAGE_VIEWS = `, pvs AS (
  SELECT site, pv, min(ts) AS ts, arbitrary(visitor) AS visitor, max(bot_reason) AS bot_reason, min_by(country, ts) AS country,
    max_by(${str('path')}, n) FILTER (WHERE e = 'page') AS path,
    max_by(${str('prev')}, n) FILTER (WHERE e = 'page') AS prev,
    max_by(nullif(${str('ref')}, ''), n) FILTER (WHERE e = 'page') AS ref,
    max_by(${str('refp')}, n) FILTER (WHERE e = 'page') AS refp,
    max(${num('entry')}) FILTER (WHERE e = 'page') AS entry,
    max_by(json_extract(d, '$.utm'), n) FILTER (WHERE e = 'page') AS utm,
    max_by(json_extract(d, '$.ctx'), n) FILTER (WHERE e = 'page') AS ctx,
    max(${num('vis')}) FILTER (WHERE e = 'leave') AS vis,
    max(${num('act')}) FILTER (WHERE e = 'leave') AS act,
    max(${num('depth')}) FILTER (WHERE e = 'leave') AS depth,
    max_by(${num('lcp')}, n) FILTER (WHERE e = 'perf') AS lcp,
    max_by(${num('inp')}, n) FILTER (WHERE e = 'perf') AS inp,
    max_by(${num('cls')}, n) FILTER (WHERE e = 'perf') AS cls,
    max_by(${num('ttfb')}, n) FILTER (WHERE e = 'perf') AS ttfb,
    max_by(${num('load')}, n) FILTER (WHERE e = 'perf') AS load_ms
  FROM ce GROUP BY site, pv
  HAVING count_if(e = 'page') > 0
)`;

const capped = (table) => `sum(capped) FILTER (WHERE ${table}.capped IS NOT NULL)`;
const SHIFT = (tzo) => (tzo ? `ts + INTERVAL '${tzo}' MINUTE` : 'ts');

// Every part of /api/content. Each returns SQL; titles come from the catalog afterwards.
function contentQueries(filters, params = {}, env = process.env) {
  const scope = contentScope(params);
  const cte = contentBase(filters, env);
  const video = (bots = filters.bots) => `${bots === filters.bots ? cte : contentBase(filters, env, { bots })}${videoSessions(filters, env, scope, bots)}`;
  const article = `${cte}${articleSessions(scope)}`;
  const pages = `${cte}${PAGE_VIEWS}`;
  const parts = {
    // The list of items per content type.
    videos: `${video()}
SELECT site, cid, count(*) AS plays, ${capped('vs')} AS capped_plays, count_if(estimated) AS estimated_plays,
  count(DISTINCT visitor) AS visitors, count(DISTINCT visitor) FILTER (WHERE visitor LIKE 'ip:%') AS ip_visitors,
  sum(w) AS watch_seconds, round(sum(w) / nullif(count(*), 0)) AS average_seconds, round(avg(cmp)) AS average_completion,
  count_if(src = 'watch' OR src = 'legacy-watch') AS watch_plays, count_if(src = 'dliu-embed') AS site_embed_plays,
  count_if(src = 'external-embed') AS external_embed_plays, count_if(src = 'legacy-embed') AS legacy_embed_plays,
  ${TS('max(start)')} AS last_play
FROM vs GROUP BY site, cid ORDER BY plays DESC, watch_seconds DESC, cid LIMIT ${ROW_MAX}`,
    articles: `${article}
SELECT site, cid, count(*) AS views, ${capped('asx')} AS capped_views, count_if(estimated) AS estimated_views,
  count(DISTINCT visitor) AS visitors, count(DISTINCT visitor) FILTER (WHERE visitor LIKE 'ip:%') AS ip_visitors,
  sum(vis) AS read_seconds, round(sum(vis) / nullif(count(*), 0)) AS average_seconds, sum(act) AS active_seconds,
  count_if(depth >= 25) AS depth_25, count_if(depth >= 50) AS depth_50, count_if(depth >= 75) AS depth_75, count_if(depth >= 100) AS depth_100,
  sum(clicks) AS clicks, sum(copies) AS copies, ${TS('max(start)')} AS last_view
FROM asx GROUP BY site, cid ORDER BY views DESC, read_seconds DESC, cid LIMIT ${ROW_MAX}`,
    // Audience: one row per (dimension, value) over page views.
    audience: `${pages}, dims AS (
  SELECT visitor, 'country' AS dim, coalesce(country, 'unknown') AS value FROM pvs
  UNION ALL SELECT visitor, 'language', coalesce(nullif(json_extract_scalar(ctx, '$.lang'), ''), 'unknown') FROM pvs
  UNION ALL SELECT visitor, 'time_zone', coalesce(nullif(json_extract_scalar(ctx, '$.tz'), ''), 'unknown') FROM pvs
  UNION ALL SELECT visitor, 'device', CASE json_extract_scalar(ctx, '$.pointer') WHEN 'coarse' THEN 'touch' WHEN 'fine' THEN 'mouse' WHEN 'none' THEN 'none' ELSE 'unknown' END FROM pvs
  UNION ALL SELECT visitor, 'screen', CASE WHEN try_cast(json_extract_scalar(ctx, '$.vw') AS integer) IS NULL THEN 'unknown'
    WHEN try_cast(json_extract_scalar(ctx, '$.vw') AS integer) < 600 THEN 'narrow (<600 px)' WHEN try_cast(json_extract_scalar(ctx, '$.vw') AS integer) < 1100 THEN 'medium (600-1099 px)' ELSE 'wide (1100+ px)' END FROM pvs
  UNION ALL SELECT visitor, 'color_scheme', CASE json_extract_scalar(ctx, '$.dark') WHEN '1' THEN 'dark' WHEN '0' THEN 'light' ELSE 'unknown' END FROM pvs
  UNION ALL SELECT visitor, 'connection', coalesce(nullif(json_extract_scalar(ctx, '$.conn'), ''), 'unknown') FROM pvs
  UNION ALL SELECT visitor, 'memory_gb', coalesce(nullif(json_extract_scalar(ctx, '$.mem'), '0'), 'unknown') FROM pvs
  UNION ALL SELECT visitor, 'referrer', coalesce(url_extract_host(ref), 'direct') FROM pvs WHERE entry = 1
  UNION ALL SELECT visitor, 'utm_source', json_extract_scalar(utm, '$.source') FROM pvs WHERE json_extract_scalar(utm, '$.source') IS NOT NULL
  UNION ALL SELECT visitor, 'utm_medium', json_extract_scalar(utm, '$.medium') FROM pvs WHERE json_extract_scalar(utm, '$.medium') IS NOT NULL
  UNION ALL SELECT visitor, 'utm_campaign', json_extract_scalar(utm, '$.campaign') FROM pvs WHERE json_extract_scalar(utm, '$.campaign') IS NOT NULL
)
SELECT dim, value, count(*) AS views, count(DISTINCT visitor) AS visitors
FROM dims GROUP BY dim, value ORDER BY dim, views DESC, value`,
    // Journeys: where page views came from (the previous page on the same site, another dliu.com page, or outside).
    journeys: `${pages}
SELECT CASE WHEN prev IS NOT NULL THEN concat(site, ':', prev)
    WHEN ref IS NOT NULL AND refp IS NOT NULL THEN concat(url_extract_host(ref), refp)
    WHEN ref IS NOT NULL THEN url_extract_host(ref) ELSE '(direct)' END AS from_page,
  concat(site, ':', path) AS to_page, count(*) AS views, count(DISTINCT visitor) AS visitors
FROM pvs GROUP BY 1, 2 ORDER BY views DESC, from_page, to_page LIMIT ${ROW_MAX}`,
    // Entry and exit pages: a visitor's first and last page view of each visit (visits split after 30 idle minutes).
    entries_exits: `${pages}, seq AS (
  SELECT *, CASE WHEN lag(ts) OVER (PARTITION BY visitor ORDER BY ts) IS NULL
      OR date_diff('minute', lag(ts) OVER (PARTITION BY visitor ORDER BY ts), ts) >= 30 THEN 1 ELSE 0 END AS first_of_visit,
    CASE WHEN lead(ts) OVER (PARTITION BY visitor ORDER BY ts) IS NULL
      OR date_diff('minute', ts, lead(ts) OVER (PARTITION BY visitor ORDER BY ts)) >= 30 THEN 1 ELSE 0 END AS last_of_visit
  FROM pvs
)
SELECT concat(site, ':', path) AS page, sum(first_of_visit) AS entries, sum(last_of_visit) AS exits, count(*) AS views
FROM seq GROUP BY 1 ORDER BY entries DESC, exits DESC, page LIMIT ${ROW_MAX}`,
    // Page views by weekday (1 = Monday) and hour, in the viewer's time zone (tzo = minutes east of UTC).
    heatmap: `${pages}
SELECT day_of_week(${SHIFT(scope.tzo)}) AS weekday, hour(${SHIFT(scope.tzo)}) AS hour, count(*) AS views, count(DISTINCT visitor) AS visitors
FROM pvs GROUP BY 1, 2 ORDER BY 1, 2`,
    // Video plays by source and embedding site (origin only).
    embeds: `${video()}
SELECT src, coalesce(nullif(org, ''), '(unknown)') AS origin, count(*) AS plays, ${capped('vs')} AS capped_plays,
  count(DISTINCT visitor) AS visitors, sum(w) AS watch_seconds, round(sum(w) / nullif(count(*), 0)) AS average_seconds,
  round(avg(cmp)) AS average_completion, count(DISTINCT cid) AS videos
FROM vs GROUP BY 1, 2 ORDER BY plays DESC, origin`,
    // Video quality of experience, overall and by the last chosen quality.
    qoe: `${video()}
SELECT CASE WHEN grouping(quality) = 1 THEN '(all)' ELSE coalesce(quality, '(unknown)') END AS quality, count(*) AS plays,
  approx_percentile(startup, 0.5) AS median_startup_ms, approx_percentile(startup, 0.9) AS p90_startup_ms,
  sum(bufn) AS rebuffers, sum(bufms) AS rebuffer_ms,
  round(100.0 * sum(bufms) / nullif(sum(w) * 1000 + sum(bufms), 0), 2) AS rebuffer_percent,
  sum(qsw) AS quality_switches, round(avg(kbps)) AS average_kbps,
  count_if(err IS NOT NULL OR errors > 0) AS plays_with_errors
FROM vs WHERE src NOT LIKE 'legacy-%' GROUP BY ROLLUP (quality) ORDER BY plays DESC`,
    // Page performance (Core Web Vitals at the 75th percentile, as Google reports them).
    performance: `${pages}
SELECT site, path, count(*) AS views, count(lcp) AS measured,
  approx_percentile(lcp, 0.75) FILTER (WHERE lcp > 0) AS p75_lcp_ms,
  approx_percentile(inp, 0.75) FILTER (WHERE inp > 0) AS p75_inp_ms,
  approx_percentile(cls, 0.75) FILTER (WHERE lcp > 0) AS p75_cls_x1000,
  approx_percentile(ttfb, 0.75) FILTER (WHERE ttfb > 0) AS p75_ttfb_ms,
  approx_percentile(load_ms, 0.75) FILTER (WHERE load_ms > 0) AS p75_load_ms
FROM pvs GROUP BY site, path ORDER BY views DESC, path LIMIT ${ROW_MAX}`,
    // Returning visitors: cohorts by the week (Monday, UTC) a visitor was first seen in the period, and how many came
    // back in each later week. Visitors are cookies where possible, else IPs (estimates).
    cohorts: `${pages}, firsts AS (
  SELECT visitor, date_trunc('week', min(ts)) AS cohort FROM pvs GROUP BY visitor
)
SELECT ${TS('f.cohort')} AS cohort, date_diff('week', f.cohort, date_trunc('week', p.ts)) AS week,
  count(DISTINCT p.visitor) AS visitors, count(*) AS views
FROM pvs p JOIN firsts f ON f.visitor = p.visitor
GROUP BY 1, 2 ORDER BY 1, 2`,
    returning: `${pages}, per AS (
  SELECT visitor, count(*) AS views, count(DISTINCT date(ts)) AS days, visitor LIKE 'ip:%' AS by_ip FROM pvs GROUP BY visitor
)
SELECT count(*) AS visitors, count_if(days > 1) AS returning_visitors, count_if(days = 1) AS one_day_visitors,
  count_if(by_ip) AS ip_visitors, sum(views) AS views, round(avg(views), 2) AS views_per_visitor
FROM per`,
    // In-site search terms (only sites with a search box send them).
    searches: `${cte}
SELECT site, lower(${str('q')}) AS term, count(*) AS searches, count(DISTINCT visitor) AS visitors,
  round(avg(${num('results')})) AS average_results, count_if(${num('results')} = 0) AS no_results
FROM ce WHERE e = 'search' GROUP BY 1, 2 ORDER BY searches DESC, term LIMIT ${ROW_MAX}`,
    // Clicks: inside the site, to another dliu.com site, outside, and share buttons.
    clicks: `${cte}
SELECT site, ${str('kind')} AS kind, ${str('to')} AS target, count(*) AS clicks, count(DISTINCT visitor) AS visitors
FROM ce WHERE e = 'click'${scope.id ? ` AND ct = '${scope.ct}' AND cid = '${scope.id}'` : ''}
GROUP BY 1, 2, 3 ORDER BY clicks DESC, target LIMIT ${ROW_MAX}`,
  };

  if (scope.id && scope.ct === 'video') {
    Object.assign(parts, {
      summary: `${video()}
SELECT count(*) AS plays, ${capped('vs')} AS capped_plays, count_if(estimated) AS estimated_plays,
  count(DISTINCT visitor) AS visitors, sum(w) AS watch_seconds, round(sum(w) / nullif(count(*), 0)) AS average_seconds,
  max(dur) AS duration, round(avg(cmp)) AS average_completion, count_if(cmp >= 90) AS completed_plays, sum(rep) AS replays,
  count_if(auto = 1) AS autoplays, count_if(muted = 1) AS muted_starts, sum(seeks) AS seeks, sum(pauses) AS pauses,
  count_if(fullscreens > 0) AS fullscreen_plays, count_if(captions > 0) AS caption_plays, count_if(rate_changes > 0) AS speed_change_plays,
  ${TS('min(start)')} AS first_play, ${TS('max(start)')} AS last_play
FROM vs`,
      daily: `${video()}
SELECT ${TS('date_trunc(\'day\', start)')} AS day, count(*) AS plays, ${capped('vs')} AS capped_plays, sum(w) AS watch_seconds
FROM vs GROUP BY 1 ORDER BY 1`,
      // The retention curve: for each 5-second (or longer) bucket, how many plays watched any of it.
      retention: `${video()}, bits AS (
  SELECT sid, bitmap, bs, nb FROM vs WHERE bitmap IS NOT NULL AND bitmap <> '' AND nb > 0
)
SELECT i * bs AS second, bs AS bucket_seconds,
  count_if(bitwise_and(from_base(substr(bitmap, i / 4 + 1, 1), 16), CAST(power(2, 3 - i % 4) AS bigint)) > 0) AS plays,
  (SELECT count(*) FROM bits) AS measured_plays
FROM bits CROSS JOIN UNNEST(sequence(0, CAST(nb AS integer) - 1)) AS t(i)
WHERE i / 4 < length(bitmap)
GROUP BY 1, 2 ORDER BY 1`,
      actions: `${cte}
SELECT ${str('k')} AS action, coalesce(${str('val')}, '') AS value, count(*) AS events, count(DISTINCT sid) AS plays
FROM ce WHERE e = 'v_ev' AND ct = 'video' AND cid = '${scope.id}' GROUP BY 1, 2 ORDER BY events DESC, action, value LIMIT ${ROW_MAX}`,
      sessions: `${video('include')}
SELECT ${TS('start')} AS time, visitor, country, src, org, estimated, w AS watch_seconds, cmp AS completion, rep AS replays,
  quality, startup AS startup_ms, bufn AS rebuffers, err AS error, capped = 1 AS counted_capped, bot_reason, bot_reason IS NOT NULL AS is_bot
FROM vs${filters.bots === 'only' ? ' WHERE bot_reason IS NOT NULL' : filters.bots === 'hide' ? ' WHERE bot_reason IS NULL' : ''}
ORDER BY start DESC LIMIT ${ROW_MAX}`,
    });
  }
  if (scope.id && scope.ct === 'article') {
    Object.assign(parts, {
      summary: `${article}
SELECT count(*) AS views, ${capped('asx')} AS capped_views, count_if(estimated) AS estimated_views,
  count(DISTINCT visitor) AS visitors, sum(vis) AS read_seconds, round(sum(vis) / nullif(count(*), 0)) AS average_seconds,
  sum(act) AS active_seconds, sum(idle) AS idle_seconds, approx_percentile(vis, 0.5) AS median_seconds,
  count_if(depth >= 25) AS depth_25, count_if(depth >= 50) AS depth_50, count_if(depth >= 75) AS depth_75, count_if(depth >= 100) AS depth_100,
  sum(copies) AS copies, sum(copied_chars) AS copied_chars, sum(clicks) AS clicks,
  ${TS('min(start)')} AS first_view, ${TS('max(start)')} AS last_view
FROM asx`,
      daily: `${article}
SELECT ${TS('date_trunc(\'day\', start)')} AS day, count(*) AS views, ${capped('asx')} AS capped_views, sum(vis) AS read_seconds
FROM asx GROUP BY 1 ORDER BY 1`,
      // Time per section (heading id): how many reads spent time in it, and how long in total.
      sections: `${article}, secs AS (
  SELECT sid, s.key AS section, s.value AS seconds
  FROM asx CROSS JOIN UNNEST(CAST(coalesce(sec, JSON '{}') AS map(varchar, double))) AS s(key, value)
)
SELECT section, count(DISTINCT sid) AS views, round(sum(seconds)) AS seconds, round(avg(seconds), 1) AS average_seconds
FROM secs GROUP BY section ORDER BY views DESC, seconds DESC, section LIMIT ${ROW_MAX}`,
      sessions: `${contentBase(filters, env, { bots: 'include' })}${articleSessions(scope)}
SELECT ${TS('start')} AS time, visitor, country, estimated, vis AS read_seconds, act AS active_seconds, depth, copies, clicks,
  capped = 1 AS counted_capped, bot_reason, bot_reason IS NOT NULL AS is_bot
FROM asx${filters.bots === 'only' ? ' WHERE bot_reason IS NOT NULL' : filters.bots === 'hide' ? ' WHERE bot_reason IS NULL' : ''}
ORDER BY start DESC LIMIT ${ROW_MAX}`,
    });
  }
  return parts;
}

// Everything one visitor (cookie ID or ip:<IP>) did on every site, newest first, bots included; plus the older
// unsigned IDs the visitor function linked to it (logged as _o<old> when it upgraded the cookie).
function visitorTimeline(filters, visitor, env = process.env) {
  if (!VISITOR.test(visitor || '')) throw new BadRequest('Invalid visitor');
  const { database, table, signedTable } = settings(env);
  const cte = contentBase({ ...filters, site: 'all', country: null }, env, { allSites: true, bots: 'include', signed: 'include' });
  return {
    events: `${cte}
SELECT ${TS('ts')} AS time, site, e AS event, ct, cid, sid, ip, country, d, bot_reason, bot_reason IS NOT NULL AS is_bot, signed_in
FROM ce WHERE visitor = '${visitor}' ORDER BY ts DESC, n DESC LIMIT ${ROW_MAX}`,
    linked: visitor.startsWith('ip:') ? null : `SELECT DISTINCT regexp_extract(vid_log, '^([a-z0-9]{8,40})', 1) AS new_id,
  regexp_extract(vid_log, '_o([a-z0-9]{8,40})', 1) AS old_id
FROM "${database}"."${table}"
WHERE dt BETWEEN '${filters.startDay}' AND '${filters.endDay}' AND strpos(vid_log, '_o') > 0
  AND (regexp_extract(vid_log, '^([a-z0-9]{8,40})', 1) = '${visitor}' OR regexp_extract(vid_log, '_o([a-z0-9]{8,40})', 1) = '${visitor}')
LIMIT 20`,
    // Sign-ins recorded for this browser (any time), by app. Marks carry no account, so nothing links browsers.
    signed: visitor.startsWith('ip:') ? null : `SELECT 'sign-in' AS kind, app AS value, min(t) AS first, max(t) AS last, count(*) AS times
FROM "${database}"."${signedTable}" WHERE vid = '${visitor}'
GROUP BY app ORDER BY last DESC LIMIT 50`,
  };
}

module.exports = { CONTENT_TYPES, ROW_MAX, contentBase, contentQueries, contentScope, signedMode, visitorTimeline };
