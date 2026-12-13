const { parseFilters } = require('../lambda/dashboard/queries');
const { contentQueries, contentScope, visitorTimeline } = require('../lambda/dashboard/content');
const catalog = require('../lambda/dashboard/catalog');
const { createHandler } = require('../lambda/dashboard');
const auth = require('../lambda/dashboard/auth');

const env = { SITES: 'root=dliu.com,video=video.dliu.com,blog=blog.dliu.com', GLUE_DATABASE: 'traffic', GLUE_TABLE: 'cloudfront_logs', ROOT_DOMAIN: 'dliu.com' };
const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const filters = (query = {}) => parseFilters({ range: '7d', ...query }, NOW, env);

describe('content reports', () => {
  test('every part reads the content table without test events and keeps one copy of each (pv, n)', () => {
    const parts = contentQueries(filters({ site: 'video' }), {}, env);
    for (const sql of Object.values(parts)) {
      expect(sql).toContain('"traffic"."content_events"');
      expect(sql).toContain('coalesce(test, false) = false');
      expect(sql).toContain('PARTITION BY pv, n ORDER BY rt');
      expect(sql).toContain('WHERE copy = 1');
    }
  });

  test('bots: hidden by default, judged per page view (UA or the daily bot list), include and only', () => {
    const hide = contentQueries(filters({ site: 'blog' }), {}, env).articles;
    expect(hide).toContain('max(event_bot) OVER (PARTITION BY pv) AS bot_reason');
    expect(hide).toContain('LEFT JOIN b ON bot_dt = dt AND bot_ip = ip');
    expect(hide).toContain('WHERE bot_reason IS NULL');
    expect(contentQueries(filters({ site: 'blog', bots: 'only' }), {}, env).articles).toContain('bot_reason IS NOT NULL');
    const include = contentQueries(filters({ site: 'blog', bots: 'include' }), {}, env).articles;
    expect(include).not.toContain('WHERE bot_reason IS NULL');
    expect(include).not.toContain('bot_reason IS NOT NULL');
  });

  test('signed-in browsers: only views started at or after the first sign-in, for good; include and only', () => {
    const hide = contentQueries(filters({ site: 'blog' }), {}, env).articles;
    // One time per browser: its first sign-in, whatever app and however many sign-ins follow.
    expect(hide).toContain('SELECT vid AS signed_vid, min(from_iso8601_timestamp(t)) AS first_sign_in');
    expect(hide).toMatch(/FROM "traffic"\."signed_visitors" WHERE [^)]*GROUP BY vid/);
    // Each view is judged by its own start time against that first sign-in.
    expect(hide).toContain('coalesce(k.pv_start >= sv.first_sign_in, false) AS signed_in');
    expect(hide).toContain('LEFT JOIN sv ON sv.signed_vid = k.visitor');
    expect(hide).toMatch(/WHERE .*NOT signed_in/);
    // Marks are not limited to the report period, so a sign-in before the period still applies to it.
    expect(hide).not.toMatch(/signed_visitors"[^)]*dt BETWEEN/);
    const include = contentQueries({ ...filters({ site: 'blog' }), signed: 'include' }, {}, env).articles;
    expect(include).not.toMatch(/NOT signed_in|AND signed_in|WHERE signed_in/);
    const only = contentQueries({ ...filters({ site: 'video' }), signed: 'only' }, {}, env);
    expect(only.articles).toMatch(/WHERE .*(AND|WHERE) signed_in|signed_in\n|AND signed_in/);
    // Legacy /t/v plays have no visitor ID, so "only signed-in" leaves them all out.
    expect(only.videos).toMatch(/bot_reason IS NULL AND false/);
  });

  test('a view before the first sign-in stays counted, even if the sign-in comes days later', () => {
    const hide = contentQueries(filters({ site: 'blog' }), {}, env).articles;
    // Not "any mark for this visitor": a mark only covers views starting at or after its time.
    expect(hide).not.toContain('signed_vid IS NOT NULL AS signed_in');
    expect(hide).not.toMatch(/pv_start\s*<\s*sv\.first_sign_in|max\(from_iso8601_timestamp\(t\)\)/);
  });

  test('views after the sign-in session expires or after signing out are still signed-in (no end time)', () => {
    const hide = contentQueries(filters({ site: 'blog' }), {}, env).articles;
    const sv = hide.slice(hide.indexOf('sv AS ('), hide.indexOf('ks AS ('));
    expect(sv).not.toMatch(/until|expir|session/i);
    expect(hide).not.toMatch(/first_sign_in\s*\+|pv_start\s*<\s*/);
  });

  test('the scheduled bot check is still the only thing that removes counted views, independent of sign-ins', () => {
    const q = contentQueries(filters({ site: 'blog' }), {}, env).articles;
    // Bot verdicts by day and IP flag the whole view; bots=hide leaves it out whether or not the browser signed in.
    expect(q).toContain('FROM "traffic"."bot_ips"');
    expect(q).toContain('LEFT JOIN b ON bot_dt = dt AND bot_ip = ip');
    expect(q).toContain('max(event_bot) OVER (PARTITION BY pv) AS bot_reason');
    expect(q).toMatch(/WHERE bot_reason IS NULL AND NOT signed_in/);
    const signedOnly = contentQueries({ ...filters({ site: 'blog' }), signed: 'only' }, {}, env).articles;
    expect(signedOnly).toMatch(/WHERE bot_reason IS NULL AND signed_in/);
  });

  test('cumulative figures take the session maximum, so repeated or out-of-order reports do not add up', () => {
    const videos = contentQueries(filters({ site: 'video' }), {}, env).videos;
    expect(videos).toContain("max(try_cast(json_extract_scalar(d, '$.w') AS double)) FILTER (WHERE e = 'v_prog')");
    expect(videos).toContain('GROUP BY site, cid, sid');
    expect(videos).toContain("NOT bool_or(e = 'v_start') AS estimated");
    const articles = contentQueries(filters({ site: 'blog' }), {}, env).articles;
    expect(articles).toContain("max(try_cast(json_extract_scalar(d, '$.vis') AS double)) FILTER (WHERE e = 'a_prog')");
  });

  test('capped counts need an hour since the same visitor last started the same item', () => {
    const videos = contentQueries(filters({ site: 'video' }), {}, env).videos;
    expect(videos).toContain("lag(start) OVER (PARTITION BY site, cid, visitor ORDER BY start), start) >= 3600");
    expect(videos).toContain('coalesce(max(vid) OVER (PARTITION BY pv), max(evid) OVER (PARTITION BY pv), concat(\'ip:\'');
  });

  test('legacy /t/v plays join video reports only, with the same bot rule', () => {
    const video = contentQueries(filters({ site: 'video' }), {}, env).videos;
    expect(video).toContain("cs_uri_stem = '/t/v'");
    expect(video).toContain("concat('legacy-', min_by(source, ts))");
    expect(video).toContain('UNION ALL');
    expect(contentQueries(filters({ site: 'blog' }), {}, env).videos).not.toContain("'/t/v'");
    const one = contentQueries(filters({ site: 'video' }), { ct: 'video', id: '2026120600' }, env).summary;
    expect(one).toContain("f[4] = '2026120600'");
    expect(one).toContain("cid = '2026120600'");
  });

  test('detail parts depend on the content type', () => {
    const video = contentQueries(filters({ site: 'video' }), { ct: 'video', id: 'abc' }, env);
    expect(Object.keys(video)).toEqual(expect.arrayContaining(['summary', 'daily', 'retention', 'actions', 'sessions']));
    expect(video.retention).toContain('bitwise_and(from_base(substr(bitmap, i / 4 + 1, 1), 16)');
    const article = contentQueries(filters({ site: 'blog' }), { ct: 'article', id: 'abc' }, env);
    expect(Object.keys(article)).toEqual(expect.arrayContaining(['summary', 'daily', 'sections', 'sessions']));
    expect(article.retention).toBeUndefined();
    expect(contentQueries(filters(), {}, env).summary).toBeUndefined();
  });

  test('the heatmap shifts to the viewer time zone', () => {
    expect(contentQueries(filters(), { tzo: '480' }, env).heatmap).toContain("day_of_week(ts + INTERVAL '480' MINUTE)");
    expect(contentQueries(filters(), {}, env).heatmap).toContain('day_of_week(ts)');
  });

  test('a custom window applies to when a page view started', () => {
    const sql = contentQueries(filters({ from: '2026-12-06T10:00Z', to: '2026-12-06T12:00Z' }), {}, env).videos;
    expect(sql).toContain("pv_start >= from_iso8601_timestamp('2026-12-06T10:00:00Z')");
    expect(sql).toContain("pv_start < from_iso8601_timestamp('2026-12-06T12:00:00Z')");
  });

  test('rejects unsafe input', () => {
    expect(() => contentScope({ ct: 'podcast' })).toThrow('article or video');
    expect(() => contentScope({ ct: 'video', id: "x' OR 1=1 --" })).toThrow('Invalid content id');
    expect(() => contentScope({ id: 'abc' })).toThrow('Choose a content type');
    expect(() => contentScope({ tzo: '99999' })).toThrow('tzo');
    expect(() => visitorTimeline(filters(), "abc' --", env)).toThrow('Invalid visitor');
  });

  test('a visitor timeline covers every site, bots included, and the IDs the cookie upgrade linked', () => {
    const tl = visitorTimeline(filters(), 's1abcdefghijklmnopqrstuvwxyz0123456789ab', env);
    expect(tl.events).toContain("visitor = 's1abcdefghijklmnopqrstuvwxyz0123456789ab'");
    expect(tl.events).not.toContain('AND site =');
    expect(tl.events).not.toContain('bot_reason IS NULL');
    expect(tl.linked).toContain("_o([a-z0-9]{8,40})");
    expect(visitorTimeline(filters(), 'ip:1.2.3.4', env).linked).toBeNull();
  });
});

describe('content catalogs', () => {
  const site = { key: 'blog', host: 'blog.dliu.com', url: 'https://blog.dliu.com/content-catalog.json' };

  test('only configured sites, at a fixed path', () => {
    expect(catalog.catalogSites({ CATALOG_SITES: 'blog=blog.dliu.com,bad key=x,video=video.dliu.com' }))
      .toEqual([site, { key: 'video', host: 'video.dliu.com', url: 'https://video.dliu.com/content-catalog.json' }]);
  });

  test('keeps valid items on the site host and drops the rest', () => {
    const { items, skipped } = catalog.validateCatalog({
      version: 1, site: 'blog', generated: '2026-12-07T00:00:00Z', items: [
        { type: 'article', id: 'a1', title: 'Hello\nworld', url: 'https://blog.dliu.com/a1' },
        { type: 'article', id: 'a2', title: 'Elsewhere', url: 'https://evil.example/a2' },
        { type: 'article', id: 'a3', title: 'Plain', url: 'http://blog.dliu.com/a3' },
        { type: 'page', id: 'a4', title: 'Type', url: 'https://blog.dliu.com/a4' },
        { type: 'article', id: '../x', title: 'Id', url: 'https://blog.dliu.com/x' },
      ],
    }, site);
    expect(items).toEqual({ 'article:a1': { title: 'Hello world', url: 'https://blog.dliu.com/a1' } });
    expect(skipped).toBe(4);
    expect(() => catalog.validateCatalog({ version: 1, site: 'video', items: [] }, site)).toThrow();
    expect(() => catalog.validateCatalog({ version: 2, site: 'blog', items: [] }, site)).toThrow();
  });

  test('a failed fetch keeps the stored copy and fails the job', async () => {
    const sent = [];
    const client = { send: async (command) => { sent.push(command.input); } };
    const fetchImpl = async (url) => (url.includes('blog')
      ? { ok: true, text: async () => JSON.stringify({ version: 1, site: 'blog', items: [{ type: 'article', id: 'a1', title: 'T', url: 'https://blog.dliu.com/a1' }] }) }
      : { ok: false, status: 500 });
    await expect(catalog.refresh({ client, fetchImpl, env: { CATALOG_BUCKET: 'b', CATALOG_SITES: 'blog=blog.dliu.com,video=video.dliu.com' }, now: NOW }))
      .rejects.toThrow('video');
    expect(sent).toHaveLength(1);
    expect(sent[0].Key).toBe('catalog/blog.json');
    expect(JSON.parse(sent[0].Body).items['article:a1'].title).toBe('T');
  });

  test('redirects are refused (no fetches beyond the configured URL)', async () => {
    let options;
    await catalog.fetchCatalog(site, async (_url, o) => { options = o; return { ok: true, text: async () => '{"version":1,"site":"blog","items":[]}' }; });
    expect(options.redirect).toBe('error');
  });

  test('titles fall back to the ID when the catalog has none', () => {
    const rows = catalog.withTitles([{ site: 'blog', cid: 'a1' }, { site: 'blog', cid: 'gone' }], { 'blog:article:a1': { title: 'T', url: 'u' } }, 'article');
    expect(rows).toEqual([{ site: 'blog', cid: 'a1', title: 'T', url: 'u' }, { site: 'blog', cid: 'gone' }]);
  });
});

describe('content routes', () => {
  const config = { tenantId: 't', clientId: 'c', clientSecret: 's', allowedDomain: 'example.com' };
  const session = auth.issueSession({ user: 'user@example.com' }, config, NOW);
  const queries = [];
  const handler = createHandler({
    loadConfig: async () => config,
    runQuery: async (sql) => { queries.push(sql); return [{ site: 'blog', cid: 'a1', views: '3' }]; },
    loadTitles: async () => ({ 'blog:article:a1': { title: 'First', url: 'https://blog.dliu.com/a1' } }),
    now: () => NOW,
  });
  const signedIn = { cookies: [`${auth.SESSION_COOKIE}=${session}`] };
  const request = (path, params, extra = signedIn) => handler({ rawPath: path, requestContext: { http: { method: 'GET' } }, queryStringParameters: params, ...extra });

  beforeAll(() => { Object.assign(process.env, env, { SITE_URL: 'https://traffic.dliu.com' }); });

  test('signed-in only', async () => {
    expect((await request('/api/content', { part: 'articles' }, {})).statusCode).toBe(401);
    expect((await request('/api/content-visitor', { visitor: 'ip:1.2.3.4' }, {})).statusCode).toBe(401);
  });

  test('list parts carry catalog titles', async () => {
    const response = await request('/api/content', { part: 'articles', site: 'blog' });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).rows).toEqual([{ site: 'blog', cid: 'a1', views: '3', title: 'First', url: 'https://blog.dliu.com/a1' }]);
  });

  test('unknown parts and bad input are 400', async () => {
    expect((await request('/api/content', { part: 'nope' })).statusCode).toBe(400);
    expect((await request('/api/content', { part: 'retention', ct: 'video' })).statusCode).toBe(400);
    expect((await request('/api/content', { part: 'summary', ct: 'video', id: 'a b' })).statusCode).toBe(400);
    expect((await request('/api/content-visitor', { visitor: 'x y' })).statusCode).toBe(400);
  });

  test('signed=hide|include|only, hide by default; anything else is 400', async () => {
    expect(JSON.parse((await request('/api/content', { part: 'articles' })).body).filters.signed).toBe('hide');
    expect(JSON.parse((await request('/api/content', { part: 'articles', signed: 'only' })).body).filters.signed).toBe('only');
    expect((await request('/api/content', { part: 'articles', signed: 'yes' })).statusCode).toBe(400);
  });

  test('a visitor timeline shows signed-in events and the sign-ins of that browser, linking no other browser', async () => {
    queries.length = 0;
    await request('/api/content-visitor', { visitor: 'mv0azdfx1zuol250n119tqhg', part: 'events' });
    expect(queries[0]).toContain('signed_in');
    expect(queries[0]).not.toContain('NOT signed_in');
    queries.length = 0;
    expect((await request('/api/content-visitor', { visitor: 'mv0azdfx1zuol250n119tqhg', part: 'signed' })).statusCode).toBe(200);
    expect(queries[0]).toContain("WHERE vid = 'mv0azdfx1zuol250n119tqhg'");
    expect(queries[0]).not.toMatch(/\buh\b|vid <>/);
  });

  test('a visitor timeline ignores the site and bot filters', async () => {
    queries.length = 0;
    const response = await request('/api/content-visitor', { visitor: 'ip:1.2.3.4', site: 'blog', bots: 'hide' });
    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body).filters).toMatchObject({ site: 'all', bots: 'include' });
    expect(queries[0]).not.toContain("AND site = 'blog'");
  });
});
