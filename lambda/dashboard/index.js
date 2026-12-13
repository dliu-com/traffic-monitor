'use strict';

const auth = require('./auth');
const { loadConfig, NotConfigured } = require('./config');
const { runQuery } = require('./athena');
const { loadHosting } = require('./hosting');
const { STATUS_KEY, isRunning, readStatus } = require('./bots');
const { readRuns, reputationQueries, summarize } = require('./abuse');
const { runHealth, healthResponse } = require('./health');
const apiAccess = require('./api-access');
const API_ROUTES = require('./api-routes.json');
const { contentQueries, signedMode, visitorTimeline } = require('./content');
const signed = require('./signed');
const catalog = require('./catalog');
const { BadRequest, PAGE_MAX, botQueries, ipQueries, listQuery, overviewQueries, pageQueries, parseFilters, settings, videoAudienceQuery, visitorQueries } = require('./queries');

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

function json(statusCode, body, cookies, headers = {}) {
  return {
    statusCode,
    headers: { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8', ...headers },
    ...(cookies ? { cookies } : {}),
    body: JSON.stringify(body),
  };
}

function redirect(location, cookies) {
  return { statusCode: 302, headers: { ...SECURITY_HEADERS, location }, ...(cookies ? { cookies } : {}), body: '' };
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const DL_ICON = 'https://files.dliu.com/dliu.com/favicon.png';

function errorPage(statusCode, message, cookies) {
  return {
    statusCode,
    headers: { ...SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8' },
    ...(cookies ? { cookies } : {}),
    body: `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title data-zh="登录问题 · 流量 · dliu.com">Sign-in problem · Traffic · dliu.com</title>
<link rel="icon" href="/logo.svg" type="image/svg+xml"><link rel="stylesheet" href="https://files.dliu.com/dliu.com/ui/v1/dl.css"><link rel="stylesheet" href="/style.css"><script type="module" src="/i18n.js"></script>
<body class="dl-page"><header class="dl-header"><a class="dl-brand" href="/"><img class="dl-logo" src="/logo.svg" alt="" width="32" height="32"><span data-zh="DL 流量">DL Traffic</span></a>
<nav class="dl-nav" aria-label="Site" data-zh-label="网站"><a class="dl-button" href="/docs" data-zh="文档">Docs</a><a class="dl-button dl-signin" href="/auth/login" data-zh="登录">Sign in</a></nav></header>
<main class="dl-main dl-narrow"><h1 data-zh="登录问题">Sign-in problem</h1><p data-message>${escapeHtml(message)}</p><p><a class="dl-button dl-button-primary" href="/auth/login" data-zh="重试">Try again</a></p></main>
<footer class="dl-footer"><a class="dl-footer-logo" href="https://dliu.com" aria-label="dliu.com"><img src="${DL_ICON}" alt="" width="24" height="24"></a> <a href="https://dliu.com">dliu.com</a> · <a href="/docs" data-zh="文档">Docs</a></footer></body></html>`,
  };
}

let s3Client;
let lambdaClient;
let cloudwatchClient;
const cloudwatch = () => {
  if (!cloudwatchClient) {
    const { CloudWatchClient } = require('@aws-sdk/client-cloudwatch');
    cloudwatchClient = new CloudWatchClient({});
  }
  return cloudwatchClient;
};
const s3 = () => {
  if (!s3Client) {
    const { S3Client } = require('@aws-sdk/client-s3');
    s3Client = new S3Client({});
  }
  return s3Client;
};
const lambdaApi = () => {
  if (!lambdaClient) {
    const { LambdaClient } = require('@aws-sdk/client-lambda');
    lambdaClient = new LambdaClient({});
  }
  return lambdaClient;
};

// "Check bots now": starts the bot classifier in the background (last 3 days plus today) unless a run is going.
async function startBotRun(deps, now) {
  const client = deps.s3 || s3();
  const bucket = process.env.BOTS_BUCKET;
  if (isRunning(await readStatus(client, bucket), now)) return json(409, { error: 'A bot check is already running.' });
  const started = new Date(now).toISOString();
  const { PutObjectCommand } = require('@aws-sdk/client-s3');
  const write = (status) => client.send(new PutObjectCommand({
    Bucket: bucket, Key: STATUS_KEY, ContentType: 'application/json', Body: JSON.stringify(status),
  }));
  await write({ state: 'running', trigger: 'dashboard', started });
  const { InvokeCommand } = require('@aws-sdk/client-lambda');
  try {
    await (deps.lambda || lambdaApi()).send(new InvokeCommand({
      FunctionName: process.env.BOTS_FUNCTION,
      InvocationType: 'Event',
      Payload: JSON.stringify({ trigger: 'dashboard', includeToday: true }),
    }));
  } catch (error) {
    await write({ state: 'failed', trigger: 'dashboard', started, finished: started, error: 'The bot check could not be started.' }).catch(() => {});
    throw error;
  }
  return json(202, { status: { state: 'running', trigger: 'dashboard', started } });
}

function createHandler(deps = {}) {
  const getConfig = deps.loadConfig || loadConfig;
  const query = deps.runQuery || runQuery;
  const fetchImpl = deps.fetchImpl || ((...args) => fetch(...args));
  const clock = deps.now || Date.now;
  const hosting = deps.loadHosting || loadHosting;

  return async function handler(event) {
    const method = (event.requestContext && event.requestContext.http && event.requestContext.http.method) || 'GET';
    const path = event.rawPath || '/';
    const context = event.requestContext;
    const managedApi = Boolean(context && ((context.authorizer && context.authorizer.jwt) ||
      (context.apiId && (context.apiId === process.env.API_GATEWAY_ID || context.routeKey !== '$default'))));
    if (managedApi && (method !== 'GET' || !API_ROUTES.includes(path))) return json(404, { error: 'Not found' });
    // status.dliu.com's health check: answered before anything reads cookies, headers or the query string.
    if (path === '/health') {
      if (method !== 'GET' && method !== 'HEAD') return json(405, { error: 'Method not allowed' });
      return healthResponse(await runHealth({ loadConfig: getConfig, s3: deps.s3 || s3(), cloudwatch: deps.cloudwatch || cloudwatch() }, clock()));
    }
    const params = event.queryStringParameters || {};
    const siteUrl = process.env.SITE_URL;
    const botRun = path === '/api/bots/run';
    if (botRun ? method !== 'POST' : method !== 'GET') return json(405, { error: 'Method not allowed' });

    try {
      const config = managedApi ? null : await getConfig();

      if (path === '/auth/login') {
        const login = auth.startLogin(config, siteUrl, clock());
        return redirect(login.location, login.cookies);
      }
      if (path === '/auth/callback') {
        const result = await auth.finishLogin(event, config, siteUrl, { fetchImpl, now: clock() });
        // A verified sign-in: mark this browser's dl_vid as signed in, so the owner's own views leave the content reports.
        if (result.location && result.verified && signed.cookie(event, 'dl_vid')) {
          await (deps.recordSignIn || signed.recordSignIn)({
            app: 'traffic', vid: signed.cookie(event, 'dl_vid'), prev: signed.cookie(event, 'dl_vprev') || undefined,
          });
        }
        return result.location ? redirect(result.location, result.cookies) : errorPage(result.status, result.error, result.cookies);
      }
      if (path === '/auth/logout') return redirect('/', auth.logoutCookies());

      if (!path.startsWith('/api/')) return json(404, { error: 'Not found' });
      const session = managedApi ? apiAccess.authorize(event) : auth.getSession(event, config, clock());
      if (session && session.status) return json(session.status, { error: session.error });
      if (!session) return json(401, { error: 'Not signed in' });

      if (botRun) {
        // Cross-site requests carry no session (SameSite=Lax); the Origin check is a second guard.
        const origin = (event.headers && event.headers.origin) || '';
        if (origin !== siteUrl) return json(403, { error: 'Forbidden' });
        return await startBotRun(deps, clock());
      }
      if (path === '/api/bots') {
        const status = await readStatus(deps.s3 || s3(), process.env.BOTS_BUCKET);
        return json(200, { status: status && status.state === 'running' && !isRunning(status, clock()) ? { ...status, state: 'failed', error: 'The bot check stopped without finishing.' } : status });
      }
      // The /abuse-check page: part=runs reads the run history; the other parts are Athena queries.
      if (path === '/api/abuse') {
        if (params.part === 'runs') return json(200, summarize(await readRuns(deps.s3 || s3(), process.env.BOTS_BUCKET, clock()), clock()));
        const queries = reputationQueries(clock());
        if (!Object.hasOwn(queries, params.part || '')) throw new BadRequest('Unknown part');
        return json(200, { rows: await query(queries[params.part]) });
      }
      if (path === '/api/me') return json(200, { user: session.user, name: session.name, sites: settings().siteHosts });
      // Network names for the Browser column; the browser keeps them for an hour (they change weekly).
      if (path === '/api/networks') return json(200, { networks: await hosting() }, undefined, { 'cache-control': 'private, max-age=3600' });
      if (path === '/api/video-audience') {
        const filters = parseFilters(params, clock());
        const rows = await query(videoAudienceQuery(filters), { maxRows: 1000 });
        return json(200, { filters, rows });
      }
      // Content reports (content.js): part=<name> runs one; list parts get titles from the sites' catalogs.
      if (path === '/api/content') {
        const filters = { ...parseFilters(params, clock()), signed: signedMode(params.signed) };
        const queries = contentQueries(filters, params);
        if (!Object.hasOwn(queries, params.part || '')) throw new BadRequest('Unknown part');
        let rows = await query(queries[params.part]);
        if (['videos', 'articles', 'clicks'].includes(params.part) || params.id) {
          const titles = await (deps.loadTitles || (() => catalog.loadTitles({ client: deps.s3 || s3() })))();
          rows = catalog.withTitles(rows.map((row) => (params.id ? { site: filters.site, cid: params.id, ...row } : row)), titles, params.part === 'videos' ? 'video' : params.part === 'articles' ? 'article' : params.ct);
        }
        return json(200, { filters, rows });
      }
      if (path === '/api/content-visitor') {
        const filters = parseFilters({ ...params, site: 'all', bots: 'include' }, clock());
        const queries = visitorTimeline(filters, params.visitor);
        const part = params.part || 'events';
        if (!queries[part]) throw new BadRequest('Unknown part');
        return json(200, { filters, rows: await query(queries[part]) });
      }
      if (path === '/api/overview' || path === '/api/ip' || path === '/api/visitor' || path === '/api/page' || path === '/api/bot-records') {
        const everySite = path === '/api/ip' || path === '/api/visitor';
        const filters = parseFilters(everySite ? { ...params, site: 'all' } : path === '/api/bot-records' ? { ...params, bots: 'only' } : params, clock());
        const queries = path === '/api/ip' ? ipQueries(filters, params.ip)
          : path === '/api/visitor' ? visitorQueries(filters, params.visitor)
          : path === '/api/page' ? pageQueries(filters, params.path)
            : path === '/api/bot-records' ? botQueries(filters) : overviewQueries(filters);
        // part=<name> runs one query, so each dashboard widget can load and appear on its own.
        if (params.part !== undefined) {
          if (!Object.hasOwn(queries, params.part)) throw new BadRequest('Unknown part');
          return json(200, { filters, rows: await query(queries[params.part]) });
        }
        const names = Object.keys(queries);
        const results = await Promise.all(names.map((name) => query(queries[name])));
        return json(200, { filters, ...Object.fromEntries(names.map((name, i) => [name, results[i]])) });
      }
      if (path === '/api/list') {
        const filters = parseFilters(params, clock());
        const { sql, limit, offset } = listQuery(filters, params);
        const rows = await query(sql, { maxRows: PAGE_MAX });
        const total = rows.length ? Number(rows[0].total) : 0;
        return json(200, { filters, offset, limit, total, rows: rows.map(({ total: _, ...row }) => row) });
      }
      return json(404, { error: 'Not found' });
    } catch (error) {
      if (error instanceof BadRequest) return json(400, { error: error.message });
      if (error instanceof NotConfigured) {
        console.error(JSON.stringify({ message: 'Dashboard not configured', path, error: error.message }));
        const text = 'Sign-in is not configured yet. Run "make set-secrets".';
        return path.startsWith('/auth/') ? errorPage(503, text) : json(503, { error: text });
      }
      console.error(JSON.stringify({ message: 'Request failed', path, error: error.message, stack: error.stack }));
      if (path.startsWith('/auth/')) return errorPage(500, 'Something went wrong while signing in.');
      return json(500, { error: 'Internal error' });
    }
  };
}

module.exports = { createHandler, handler: createHandler() };
