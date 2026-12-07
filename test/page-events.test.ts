import { pageEventsSource, pageScriptSource } from '../lib/traffic-monitor-stack';

const SITES = [{ key: 'blog', host: 'blog.example.com' }, { key: 'cyy', host: 'cyy.example.com' }, { key: 'video', host: 'video.dliu.com' }];

function load() {
  const code = pageEventsSource(SITES);
  const logged: string[] = [];
  expect(code).toContain("import cf from 'cloudfront';");
  const handler = new Function('cf', `${code.replace("import cf from 'cloudfront';", '')}\nreturn handler;`)({
    logCustomData: (value: string) => logged.push(value),
  });
  return { code, handler, logged };
}

type Query = Record<string, string>;
function request(uri: string, query: Query = {}, headers: Record<string, string> = {}, cookies: Record<string, string> = {}, method = 'POST') {
  return {
    request: {
      uri,
      method,
      querystring: Object.fromEntries(Object.entries(query).map(([k, v]) => [k, { value: v }])),
      headers: Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, { value: v }])),
      cookies: Object.fromEntries(Object.entries(cookies).map(([k, v]) => [k, { value: v }])),
    },
  };
}

const GOOD: Query = { pv: 'abc123def', n: '2', h: 'blog.example.com', p: '%2F2026103100', t: '42', s: '87', sc: '390x844x300', l: '812', e: '0' };
const ORIGIN = { origin: 'https://blog.example.com' };
const VIDEO: Query = {
  h: 'video.dliu.com', v: 'vid_abc-123', sid: 'abcdef0123456789abcdef0123456789', n: '1', s: '0', src: 'watch',
};
const VIDEO_ORIGIN = { origin: 'https://video.dliu.com' };

// Runs the page script against a fake browser in which the traffic site is down.
function runScript(body: string, performance?: unknown) {
  const listeners: Record<string, Array<(e?: unknown) => void>> = {};
  const timers: Array<() => void> = [];
  const later: Array<() => void> = [];
  const frames: Array<() => void> = [];
  const pushed: string[] = [];
  const rejections: unknown[] = [];
  const sent: string[] = [];
  let layouts = 0;
  const location = { pathname: '/a', hostname: 'blog.example.com' };
  const on = (type: string, fn: (e?: unknown) => void) => { (listeners[type] = listeners[type] || []).push(fn); };
  const history = {
    pushState(_s: unknown, _t: string, url: string) { pushed.push(url); location.pathname = url; return 'done'; },
    replaceState() { return undefined; },
  };
  const document = {
    visibilityState: 'visible',
    documentElement: { get scrollHeight(): number { layouts += 1; if (layouts === 1) throw new Error('layout failed'); return 2000; }, scrollTop: 0 },
    body: null,
    addEventListener: on,
  };
  const window = {
    addEventListener: on,
    performance,
    innerHeight: 800,
    requestAnimationFrame: (fn: () => void) => frames.push(fn),
    fetch: (url: string) => { sent.push(url); const p = Promise.reject(new Error('down')); p.catch(() => undefined); return { catch: (f: (e: unknown) => void) => p.catch(f) }; },
  };
  const navigator = { sendBeacon: () => { throw new Error('beacon failed'); } };
  const onRejection = (reason: unknown) => rejections.push(reason);
  process.on('unhandledRejection', onRejection);
  new Function('window', 'document', 'location', 'history', 'navigator', 'screen', 'performance', 'setInterval', 'setTimeout', 'Image', body)(
    window, document, location, history, navigator, { width: 390, height: 844 }, undefined,
    (fn: () => void) => timers.push(fn), (fn: () => void) => later.push(fn), function Image() { throw new Error('no images'); });
  return { listeners, timers, later, frames, pushed, sent, history, location, rejections, done: () => process.off('unhandledRejection', onRejection) };
}

describe('page-events CloudFront function', () => {
  test('the page script never lets an error or a failed report reach the page', async () => {
    const page = runScript(pageScriptSource());
    const fire = (type: string) => { for (const fn of page.listeners[type] || []) expect(() => fn()).not.toThrow(); };
    fire('scroll');
    fire('scroll');
    expect(page.frames).toHaveLength(1);
    expect(() => page.frames[0]()).not.toThrow();
    expect(page.history.pushState(null, '', '/b')).toBe('done');
    expect(page.pushed).toEqual(['/b']);
    for (const tick of page.timers) expect(() => tick()).not.toThrow();
    fire('pagehide');
    fire('visibilitychange');
    await new Promise((resolve) => setTimeout(resolve, 10));
    page.done();
    for (const fn of page.later) expect(() => fn()).not.toThrow();
    const reports = page.sent.filter((url) => url.includes('/t/e?'));
    expect(reports.length).toBeGreaterThan(0);
    expect(reports[0]).toContain('&p=%2Fa&');
    expect(page.sent.some((url) => url === 'https://traffic.dliu.com/t/events?h=blog.example.com')).toBe(true);
    expect(page.rejections).toEqual([]);
  });

  test('the first view counts from when the page started loading, not when the script arrived', async () => {
    const { handler } = load();
    const performance = { now: () => 4200, getEntriesByType: () => [{ activationStart: 0 }] };
    const page = runScript(pageScriptSource(), performance);
    for (const fn of page.listeners.scroll) fn();
    page.frames[0](); // the fake page's first layout read fails on purpose
    for (const fn of page.listeners.pagehide) fn();
    await new Promise((resolve) => setTimeout(resolve, 10));
    page.done();
    expect(page.sent.find((url) => url.includes('/t/e?'))).toMatch(/&t=4&/);
  });

  test('fits within the CloudFront Functions size limit', () => {
    expect(Buffer.byteLength(load().code)).toBeLessThan(10240);
  });

  test('/t/events passes only a same-site text/plain POST of at most 32 KB to the collector', () => {
    const { handler, logged } = load();
    const ok = { origin: 'https://blog.example.com', 'content-type': 'text/plain;charset=UTF-8', 'content-length': '200' };
    const pass = request('/t/events', { h: 'blog.example.com' }, ok);
    expect(handler(pass)).toBe(pass.request);
    // Referer is enough (some browsers omit Origin); the collector checks again.
    const referer = request('/t/events', { h: 'blog.example.com' }, { referer: 'https://blog.example.com/x', 'content-type': 'text/plain' });
    expect(handler(referer)).toBe(referer.request);
    const cases: Array<[ReturnType<typeof request>, string]> = [
      [request('/t/events', { h: 'blog.example.com' }, ok, {}, 'GET'), 'r.blog.method'],
      [request('/t/events', { h: 'evil.example' }, ok), 'r.-.site'],
      [request('/t/events', { h: 'blog.example.com' }, { ...ok, origin: 'https://cyy.example.com' }), 'r.blog.origin'],
      [request('/t/events', { h: 'blog.example.com' }, { ...ok, 'content-type': 'application/json' }), 'r.blog.type'],
      [request('/t/events', { h: 'blog.example.com' }, { ...ok, 'content-length': '40000' }), 'r.blog.size'],
    ];
    for (const [req, line] of cases) {
      const response = handler(req);
      expect(response.statusCode).toBe(204);
      expect(logged.pop()).toBe(line);
    }
  });

  test('logs a valid report with the visitor cookie and hex path', () => {
    const { handler, logged } = load();
    const response = handler(request('/t/e', GOOD, ORIGIN, { dl_vid: 'visitor0001' }));
    expect(response.statusCode).toBe(204);
    const path = Buffer.from('/2026103100').toString('hex');
    expect(logged).toEqual([`1.abc123def.2.blog.visitor0001.42.87.390x844x300.812.0.${path}`]);
  });

  test('hex-encodes non-ASCII paths as UTF-8', () => {
    const { handler, logged } = load();
    handler(request('/t/e', { ...GOOD, p: encodeURIComponent('/文章 1') }, ORIGIN));
    expect(logged[0].split('.').pop()).toBe(Buffer.from('/文章 1', 'utf8').toString('hex'));
    expect(logged[0].split('.')[4]).toBe('');
  });

  test('blanks optional fields that fail their checks', () => {
    const { handler, logged } = load();
    handler(request('/t/e', { ...GOOD, sc: 'big', l: '9999999' }, ORIGIN, { dl_vid: 'BAD!' }));
    expect(logged[0].split('.').slice(4, 9)).toEqual(['', '42', '87', '', '']);
  });

  test.each([
    ['an unknown site', { h: 'evil.example.net' }, ORIGIN],
    ['a page on another site', {}, { origin: 'https://cyy.example.com' }],
    ['a referer on another host', {}, { referer: 'https://evil.example.net/x' }],
    ['a bad page view id', { pv: 'a.b' }, ORIGIN],
    ['a missing report number', { n: '0' }, ORIGIN],
    ['too many seconds', { t: '86401' }, ORIGIN],
    ['scroll over 100', { s: '101' }, ORIGIN],
    ['a relative path', { p: 'x' }, ORIGIN],
    ['control characters in the path', { p: '%2Fa%0Ab' }, ORIGIN],
    ['a malformed path', { p: '%E0%A4%A' }, ORIGIN],
    ['a very long path', { p: '/' + 'a'.repeat(250) }, ORIGIN],
  ])('answers 204 but does not log %s', (_name, query, headers) => {
    const { handler, logged } = load();
    expect(handler(request('/t/e', { ...GOOD, ...query }, headers)).statusCode).toBe(204);
    expect(logged).toEqual([]);
  });

  test('does not log a report without Origin or Referer (not sent from a page)', () => {
    const { handler, logged } = load();
    expect(handler(request('/t/e', GOOD)).statusCode).toBe(204);
    expect(logged).toEqual([]);
  });

  test('accepts a report with only a Referer from the site (image fallback)', () => {
    const { handler, logged } = load();
    handler(request('/t/e', GOOD, { referer: 'https://blog.example.com/2026103100' }));
    expect(logged).toHaveLength(1);
  });

  test('logs anonymous video play and cumulative watch reports for the video site only', () => {
    const { handler, logged } = load();
    const response = handler(request('/t/v', VIDEO, VIDEO_ORIGIN));
    expect(response.statusCode).toBe(204);
    expect(response.headers['cache-control'].value).toBe('no-store');
    expect(logged).toEqual(['2.abcdef0123456789abcdef0123456789.1.vid_abc-123.watch.0']);

    handler(request('/t/v', { ...VIDEO, n: '999999', s: '86400', src: 'embed' }, VIDEO_ORIGIN));
    expect(logged[1]).toBe('2.abcdef0123456789abcdef0123456789.999999.vid_abc-123.embed.86400');
  });

  test.each([
    ['unknown host', { h: 'other.dliu.com' }, VIDEO_ORIGIN],
    ['untrusted origin', {}, { origin: 'https://attacker.example' }],
    ['invalid video ID', { v: 'id.with.dots' }, VIDEO_ORIGIN],
    ['invalid session ID', { sid: 'not-a-random-session-id' }, VIDEO_ORIGIN],
    ['invalid sequence', { n: '1000000' }, VIDEO_ORIGIN],
    ['invalid seconds', { s: '86401' }, VIDEO_ORIGIN],
    ['invalid source', { src: 'player' }, VIDEO_ORIGIN],
  ])('does not log video report with %s', (_name, query, headers) => {
    const { handler, logged } = load();
    expect(handler(request('/t/v', { ...VIDEO, ...query }, headers)).statusCode).toBe(204);
    expect(logged).toEqual([]);
  });

  test('video reports require POST and the collector does not need visitor cookies', () => {
    const { handler, logged } = load();
    expect(handler(request('/t/v', VIDEO, VIDEO_ORIGIN, {}, 'GET')).statusCode).toBe(204);
    expect(logged).toEqual([]);
    handler(request('/t/v', VIDEO, VIDEO_ORIGIN));
    expect(logged[0].split('.')).toHaveLength(6);
  });

  test('answers 404 to anything else', () => {
    const { handler, logged } = load();
    expect(handler(request('/t/other', GOOD, ORIGIN)).statusCode).toBe(404);
    expect(handler(request('/t/s.js', {}, {}, {}, 'POST')).statusCode).toBe(404);
    // The script itself is a file in the bucket now (behaviour t/s.js); the function never serves it.
    expect(handler(request('/t/s.js', {}, {}, {}, 'GET')).statusCode).toBe(404);
    expect(logged).toEqual([]);
  });
});
