import { pageScriptSource } from '../lib/traffic-monitor-stack';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { checkEvent } = require('../lambda/collector/index.js');

type Listener = (e?: any) => void;

// A fake browser that records the /t/events bodies the page script sends. `queued` are dlt() calls made
// before the script arrived (the standard stub's dlt.q).
function browser(queued: unknown[][] = []) {
  let now = 1_000_000;
  const realNow = Date.now;
  Date.now = () => now;
  const listeners: Record<string, Listener[]> = {};
  const docListeners: Record<string, Listener[]> = {};
  const timers: Array<() => void> = [];
  const later: Array<() => void> = [];
  const bodies: string[] = [];
  const legacy: string[] = [];
  const location = { pathname: '/post-1', hostname: 'blog.dliu.com', host: 'blog.dliu.com', search: '?utm_source=news&x=1', href: 'https://blog.dliu.com/post-1' };
  const heading = (id: string, top: number) => ({ id, getBoundingClientRect: () => ({ top }) });
  const heads = [heading('s-intro', -500), heading('s-two', 100), heading('bad id!', 900)];
  const root = { getBoundingClientRect: () => ({ top: -1200, height: 2000 }), querySelectorAll: () => heads };
  const document: any = {
    visibilityState: 'visible',
    referrer: 'https://video.dliu.com/watch/1234567890',
    documentElement: { scrollHeight: 2000, scrollTop: 0 },
    body: root,
    currentScript: { src: 'https://traffic.dliu.com/t/s.js' },
    querySelector: (sel: string) => (sel === 'article' ? root : null),
    addEventListener: (type: string, fn: Listener) => { (docListeners[type] = docListeners[type] || []).push(fn); },
  };
  const window: any = {
    addEventListener: (type: string, fn: Listener) => { (listeners[type] = listeners[type] || []).push(fn); },
    innerHeight: 800,
    innerWidth: 1200,
    devicePixelRatio: 2,
    matchMedia: (q: string) => ({ matches: q.includes('dark') || q.includes('fine') }),
    getSelection: () => 'copied words',
    requestAnimationFrame: (fn: () => void) => fn(),
    dlt: queued.length ? Object.assign(() => undefined, { q: queued }) : undefined,
  };
  const navigator = {
    language: 'en-GB',
    maxTouchPoints: 0,
    sendBeacon: (url: string, body?: string) => {
      if (url.includes('/t/events')) {
        expect(url).toBe('https://traffic.dliu.com/t/events?h=blog.dliu.com');
        bodies.push(body as string);
      } else legacy.push(url);
      return true;
    },
  };
  new Function('window', 'document', 'location', 'history', 'navigator', 'screen', 'setInterval', 'setTimeout', 'Image', pageScriptSource())(
    window, document, location, { pushState() { /* none */ }, replaceState() { /* none */ } }, navigator, { width: 1920, height: 1080 },
    (fn: () => void) => timers.push(fn), (fn: () => void) => later.push(fn), function Image() { /* none */ });
  const dlt = (...args: unknown[]) => window.dlt(...args);
  const events = () => bodies.flatMap((b) => JSON.parse(b).ev);
  return {
    dlt,
    window,
    document,
    bodies,
    legacy,
    events,
    // Moves the clock on in 1-second interval ticks (the script caps one tick at 5 s).
    advance(seconds: number) {
      for (let i = 0; i < seconds; i++) { now += 1000; for (const t of timers) t(); }
    },
    flush() { for (const fn of later.splice(0)) fn(); },
    hide() { document.visibilityState = 'hidden'; for (const fn of docListeners.visibilitychange || []) fn(); },
    click(target: any) { for (const fn of docListeners.click || []) fn({ target }); },
    copy() { for (const fn of docListeners.copy || []) fn(); },
    done() { Date.now = realNow; },
  };
}

const link = (href: string, share?: string) => {
  const node: any = {
    href,
    getAttribute: () => share,
    closest: (sel: string) => (sel === '[data-dl-share]' ? (share ? node : null) : sel === 'a[href]' ? node : null),
  };
  return node;
};

// Every event the script sends must pass the collector's schema: a mismatch would silently drop data.
function expectAccepted(events: any[]) {
  for (const e of events) expect([e.e, checkEvent(e)]).toEqual([e.e, '']);
}

describe('page script dlt() events', () => {
  test('replays queued calls, measures the article, and splits on a different article only', () => {
    const page = browser([['content', { type: 'article', id: 'post-1', root: 'article' }]]);
    page.dlt('content', { type: 'article', id: 'post-1', root: 'article' }); // same article: no-op
    page.advance(20);
    page.copy();
    page.click(link('https://blog.dliu.com/post-2'));
    page.click(link('https://video.dliu.com/watch/1?x=secret'));
    page.click(link('https://example.org/a/b?token=1'));
    page.dlt('content', { type: 'article', id: 'post-2' });
    page.dlt('content', null);
    page.dlt('search', { q: '  hello  ', results: 3 });
    page.hide();
    page.flush();
    const events = page.events();
    page.done();
    expectAccepted(events);
    const types = events.map((e) => e.e);
    expect(types.filter((t) => t === 'a_start')).toHaveLength(2);
    expect(types.filter((t) => t === 'a_end')).toHaveLength(2);
    const [first, second] = events.filter((e) => e.e === 'a_start');
    expect([first.cid, second.cid]).toEqual(['post-1', 'post-2']);
    expect(first.sid).not.toBe(second.sid);

    const pageEvent = events.find((e) => e.e === 'page');
    expect(pageEvent).toMatchObject({ path: '/post-1', ref: 'https://video.dliu.com', refp: '/watch/1234567890', entry: 1, utm: { source: 'news' } });
    expect(pageEvent.ctx).toMatchObject({ lang: 'en-GB', vw: 1200, dpr: 200, dark: 1, pointer: 'fine' });
    // The page view ID is the legacy /t/e report's, so the two can be joined.
    expect(page.legacy.some((url) => url.includes(`pv=${pageEvent.pv}&`))).toBe(true);

    const progress = events.filter((e) => e.e === 'a_prog' && e.cid === 'post-1').pop();
    expect(progress.vis).toBeGreaterThanOrEqual(19);
    expect(progress.act + progress.idle).toBe(progress.vis);
    expect(progress.idle).toBeGreaterThan(0); // no input for over 15 s
    expect(progress.depth).toBe(100); // the article's bottom (-1200 + 2000) is above the fold (800)
    expect(progress.marks).toEqual([25, 50, 75, 100]);
    expect(Object.keys(progress.sec)).toEqual(['s-two']); // the last heading above 30% of the screen (240 px)
    expect(progress).toMatchObject({ cp: 1, cc: 'copied words'.length });
    expect(JSON.stringify(events)).not.toContain('copied words');

    const clicks = events.filter((e) => e.e === 'click');
    expect(clicks.map((c) => [c.kind, c.to])).toEqual([
      ['in', '/post-2'], ['site', 'https://video.dliu.com/watch/1'], ['out', 'https://example.org/a/b'],
    ]);
    expect(clicks[0]).toMatchObject({ ct: 'article', cid: 'post-1' });
    expect(events.find((e) => e.e === 'search')).toMatchObject({ q: 'hello', results: 3 });
    // Counters are unique within the script, so the collector can drop a repeated event.
    const ns = events.map((e) => e.n);
    expect(new Set(ns).size).toBe(ns.length);
  });

  test('a video play: retention buckets, replays, QoE and an end, all accepted by the collector', () => {
    const page = browser();
    page.dlt('play', { type: 'video', id: '1234567890', source: 'external-embed', origin: 'https://news.example', autoplay: false, muted: true, duration: 60, quality: '720p', kbps: 2500 });
    for (let pos = 0; pos <= 60; pos += 5) page.dlt('progress', { pos, w: pos, playing: true });
    page.dlt('video', { k: 'ended', pos: 60 });
    page.dlt('video', { k: 'play', pos: 0 }); // after ended: a replay
    page.dlt('video', { k: 'seek', pos: 30, from: 0, to: 30 });
    page.dlt('video', { k: 'rate', pos: 30, val: 1.5 });
    page.dlt('video', { k: 'bogus', pos: 1 });
    page.dlt('qoe', { startup_ms: 420, buf_n: 2, buf_ms: 900, qsw: 1, kbps: 2400, quality: '720p', err: '' });
    page.dlt('play', null);
    page.flush();
    const events = page.events();
    page.done();
    expectAccepted(events);
    const start = events.find((e) => e.e === 'v_start');
    expect(start).toMatchObject({ cid: '1234567890', src: 'external-embed', org: 'https://news.example', auto: 0, muted: 1, dur: 60 });
    const last = events.filter((e) => e.e === 'v_prog').pop();
    expect(last).toMatchObject({ bs: 5, nb: 12, b: 'fff', cmp: 100, rep: 1, mp: 60 });
    expect(events.filter((e) => e.e === 'v_ev').map((e) => e.k)).toEqual(['ended', 'play', 'seek', 'rate']);
    expect(events.find((e) => e.e === 'v_qoe')).toMatchObject({ startup: 420, bufn: 2, bufms: 900 });
    expect(events.pop()).toMatchObject({ e: 'v_end', sid: start.sid });
  });

  test('long videos use wider buckets so the bitmap stays at most 720 buckets', () => {
    const page = browser();
    page.dlt('play', { type: 'video', id: 'v1', source: 'watch', origin: '', duration: 7200 });
    page.dlt('progress', { pos: 7199, w: 10 });
    page.dlt('play', null);
    const events = page.events();
    page.done();
    expectAccepted(events);
    expect(events.find((e) => e.e === 'v_prog')).toMatchObject({ bs: 10, nb: 720 });
  });

  test('invalid calls are ignored and batches stay within 50 events and 30 KB', () => {
    const page = browser();
    page.dlt('content', { type: 'article', id: 'bad id' });
    page.dlt('play', { type: 'video', id: 'x', source: 'somewhere' });
    page.dlt('nonsense', 1);
    page.dlt('play', { type: 'video', id: 'v1', source: 'watch', origin: 'javascript:alert(1)', duration: 10 });
    for (let i = 0; i < 120; i++) page.dlt('video', { k: 'volume', pos: 1, val: 50 });
    page.dlt('play', null);
    page.flush();
    const events = page.events();
    page.done();
    expectAccepted(events);
    expect(events.find((e) => e.e === 'a_start')).toBeUndefined();
    expect(events.find((e) => e.e === 'v_start').org).toBe('');
    for (const body of page.bodies) {
      expect(JSON.parse(body).ev.length).toBeLessThanOrEqual(50);
      expect(body.length).toBeLessThanOrEqual(30000);
    }
    expect(events.filter((e) => e.e === 'v_ev')).toHaveLength(120);
  });
});
