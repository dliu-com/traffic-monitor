// The page script sites load from https://traffic.<root>/t/s.js (a file in the dashboard bucket).
// Two kinds of report:
//  1. /t/e (below, unchanged): per page view, seconds visible, furthest scroll, screen, load time, errors.
//  2. /t/events (the collector, lambda/collector): JSON batches of richer events, through the dlt() API.
//     Every page view sends "page" (path, entry/previous page, referrer origin, UTM, browser context),
//     "leave" (cumulative visible/active/idle seconds, depth, copies) and "perf" (Core Web Vitals and timing).
//     Sites add content: dlt('content', {type: 'article', id, root}) measures reading (depth marks, seconds
//     per heading, active/idle, copy lengths, link and share clicks); dlt('play', {...}), dlt('video', {...}),
//     dlt('progress', {...}) and dlt('qoe', {...}) describe a video play. dlt('search', {q, results}).
//     A site can call dlt before this script arrives: window.dlt = window.dlt || function () {
//     (dlt.q = dlt.q || []).push(arguments); } queues the calls and they run in order once it loads.
//     Never collected: copied text, form or key contents, canvas/font/audio fingerprints, session replays.
// For each page view it reports how long the page was visible, how far it was scrolled, the screen size,
// the load time and the number of script errors. It sets no cookies and stores nothing: the dl_vid cookie the
// visitor function already set is sent with the report. Reports go out after 10 s, 30 s, 1, 2, 5 and 10 minutes
// of reading and whenever the page is hidden, each with the totals so far; the dashboard keeps the latest.
// The first view counts from when the page started loading (as GA4 does), not from when this script arrived.
// The page comes first: every callback swallows its own errors, nothing waits for a report, and scrolling
// is measured at most once per frame. If traffic.<root> is down, the page behaves as if the script was absent.
(function () {
  // The dlt() events, sent to /t/events in JSON batches. Everything is guarded by safe(); see the header.
  function richEvents(w, d, base, safe, currentView) {
    var collector = base + '/t/events?h=' + encodeURIComponent(location.hostname);
    var ID = /^[A-Za-z0-9_-]{1,80}$/;
    var SECTION = /^[A-Za-z0-9_-]{1,60}$/;
    var MARKS = [10, 30, 60, 120, 300, 600];
    var queue = [];
    var seq = 0;
    var sent = 0;
    var timer = 0;
    var lastInput = Date.now();
    var lastTick = Date.now();
    var pv = '';
    var page = null;
    var article = null;
    var play = null;
    var perf = { lcp: 0, inp: 0, cls: 0, sent: 0 };
    var first = 1;

    var rid = function (n) {
      var out = '';
      while (out.length < n) out += Math.random().toString(36).slice(2);
      return out.slice(0, n);
    };
    var num = function (v, max) {
      var n = Number(v);
      return isFinite(n) && n >= 0 ? Math.min(Math.round(n), max) : 0;
    };
    var text = function (v, max) {
      return typeof v === 'string' ? v.slice(0, max) : '';
    };
    var visible = function () { return d.visibilityState === 'visible'; };

    var post = function (body) {
      try {
        if (navigator.sendBeacon && navigator.sendBeacon(collector, body)) return;
      } catch (e) { /* fall through */ }
      try {
        w.fetch(collector, { method: 'POST', body: body, keepalive: true, mode: 'no-cors', credentials: 'include', headers: { 'content-type': 'text/plain' } })
          .catch(function () { /* lost */ });
      } catch (e) { /* lost */ }
    };
    var flush = function () {
      if (timer) { clearTimeout(timer); timer = 0; }
      while (queue.length) {
        var batch = queue.splice(0, 50);
        var body = JSON.stringify({ v: 1, ev: batch });
        while (body.length > 30000 && batch.length > 1) {
          queue.unshift(batch.pop());
          body = JSON.stringify({ v: 1, ev: batch });
        }
        if (body.length <= 30000) post(body);
      }
    };
    var emit = function (e, fields) {
      if (sent >= 1500) return;
      sent += 1;
      seq += 1;
      fields.e = e;
      fields.pv = pv;
      fields.n = seq;
      queue.push(fields);
      if (queue.length >= 50) flush();
      else if (!timer) timer = setTimeout(safe(flush), 2000);
    };

    // ---------- Page views ----------
    var context = function () {
      var m = function (q) { try { return w.matchMedia && w.matchMedia(q).matches ? 1 : 0; } catch (e) { return 0; } };
      var c = navigator.connection || {};
      var tz = '';
      try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { /* none */ }
      return {
        lang: text(navigator.language, 20), tz: text(tz, 40), vw: num(w.innerWidth, 20000), vh: num(w.innerHeight, 20000),
        sw: num(screen.width, 20000), sh: num(screen.height, 20000), dpr: num((w.devicePixelRatio || 1) * 100, 1000),
        dark: m('(prefers-color-scheme: dark)'), pointer: m('(pointer: coarse)') ? 'coarse' : m('(pointer: fine)') ? 'fine' : 'none',
        touch: num(navigator.maxTouchPoints, 20), conn: text(c.effectiveType, 10), mem: num(navigator.deviceMemory, 64),
        save: c.saveData ? 1 : 0,
      };
    };
    var utm = function () {
      var out = {};
      var any = 0;
      try {
        var q = new URLSearchParams(location.search);
        ['source', 'medium', 'campaign', 'term', 'content'].forEach(function (k) {
          var v = q.get('utm_' + k);
          if (v) { out[k] = v.slice(0, 100); any = 1; }
        });
      } catch (e) { /* none */ }
      return any ? out : null;
    };
    var leave = function () {
      if (!page) return;
      emit('leave', { vis: num(page.vis, 86400), act: num(page.act, 86400), idle: num(page.idle, 86400), depth: num(currentView().scroll, 100), cp: page.cp, cc: page.cc });
    };
    var startPage = function (previous) {
      // The same ID as the /t/e report of this view, so the two can be joined.
      pv = currentView().id;
      page = { vis: 0, act: 0, idle: 0, cp: 0, cc: 0, clicks: 0 };
      var ev = { path: text(location.pathname, 200) };
      var ref = '';
      var refPath = '';
      if (previous) {
        ev.prev = text(previous, 200);
      } else {
        try {
          var r = d.referrer ? new URL(d.referrer) : null;
          if (r && r.host === location.host) ev.prev = text(r.pathname, 200);
          else if (r && /^https?:$/.test(r.protocol)) {
            ref = r.origin;
            if (/(^|\.)dliu\.com$/.test(r.hostname)) refPath = text(r.pathname, 200);
          }
        } catch (e) { /* no referrer */ }
      }
      ev.ref = ref;
      if (refPath) ev.refp = refPath;
      ev.entry = previous || ev.prev ? 0 : 1;
      var u = utm();
      if (u) ev.utm = u;
      if (first) { ev.ctx = context(); first = 0; }
      emit('page', ev);
    };

    // ---------- Performance ----------
    var observe = function (type, fn, opts) {
      try {
        var o = new w.PerformanceObserver(safe2(function (list) { list.getEntries().forEach(fn); }));
        o.observe(opts || { type: type, buffered: true });
      } catch (e) { /* unsupported */ }
    };
    var safe2 = function (fn) { return function (a) { try { fn(a); } catch (e) { /* ignore */ } }; };
    if (w.PerformanceObserver) {
      observe('largest-contentful-paint', function (e) { perf.lcp = e.startTime; });
      observe('layout-shift', function (e) { if (!e.hadRecentInput) perf.cls += e.value; });
      observe('event', function (e) { if (e.interactionId) perf.inp = Math.max(perf.inp, e.duration); }, { type: 'event', buffered: true, durationThreshold: 40 });
    }
    var sendPerf = function () {
      if (perf.sent) return;
      var p = w.performance;
      var nav = p && p.getEntriesByType ? p.getEntriesByType('navigation')[0] : null;
      if (!nav) return;
      perf.sent = 1;
      var res = p.getEntriesByType('resource') || [];
      var kb = 0;
      for (var i = 0; i < res.length; i++) kb += res[i].transferSize || 0;
      emit('perf', {
        lcp: num(perf.lcp, 600000), inp: num(perf.inp, 600000), cls: num(perf.cls * 1000, 100000),
        ttfb: num(nav.responseStart, 600000), dcl: num(nav.domContentLoadedEventEnd, 600000), load: num(nav.loadEventEnd, 600000),
        kb: num((nav.transferSize || 0) / 1024, 1000000), res: num(res.length, 10000), rkb: num(kb / 1024, 1000000),
      });
    };

    // ---------- Articles ----------
    var headings = function () {
      try {
        var root = article.root ? d.querySelector(article.root) : null;
        article.node = root || d.body;
        article.heads = Array.prototype.slice.call(article.node.querySelectorAll('h2, h3'), 0, 50);
      } catch (e) { article.heads = []; }
    };
    var section = function () {
      var key = '';
      var limit = w.innerHeight * 0.3;
      for (var i = 0; i < article.heads.length; i++) {
        var h = article.heads[i];
        if (h.getBoundingClientRect().top > limit) break;
        key = SECTION.test(h.id || '') ? h.id : 'h' + i;
      }
      return key || '_top';
    };
    var articleDepth = function () {
      var node = article.node;
      if (!node || !node.getBoundingClientRect) return;
      var box = node.getBoundingClientRect();
      if (box.height <= 0) return;
      var pct = Math.max(0, Math.min(100, Math.round(((w.innerHeight - box.top) * 100) / box.height)));
      if (pct > article.depth) article.depth = pct;
    };
    var articleProgress = function () {
      if (!article) return;
      var marks = [25, 50, 75, 100].filter(function (m) { return article.depth >= m; });
      emit('a_prog', { ct: 'article', cid: article.id, sid: article.sid, vis: num(article.vis, 86400), act: num(article.act, 86400), idle: num(article.idle, 86400), depth: article.depth, marks: marks, sec: article.sec, cp: article.cp, cc: article.cc });
    };
    var content = function (meta) {
      if (meta && meta.type === 'article' && ID.test(String(meta.id))) {
        if (article && article.id === String(meta.id)) return;
        if (article) { articleProgress(); emit('a_end', { ct: 'article', cid: article.id, sid: article.sid }); }
        article = { id: String(meta.id), sid: rid(16), root: typeof meta.root === 'string' ? meta.root.slice(0, 100) : '', vis: 0, act: 0, idle: 0, depth: 0, sec: {}, nsec: 0, cp: 0, cc: 0, mark: 0 };
        headings();
        emit('a_start', { ct: 'article', cid: article.id, sid: article.sid });
        return;
      }
      if (meta === null && article) {
        articleProgress();
        emit('a_end', { ct: 'article', cid: article.id, sid: article.sid });
        article = null;
        flush();
      }
    };

    // ---------- Video ----------
    var SOURCES = /^(watch|dliu-embed|external-embed)$/;
    var startPlay = function (meta) {
      if (play) endPlay();
      if (!meta || meta.type !== 'video' || !ID.test(String(meta.id)) || !SOURCES.test(meta.source)) return;
      var duration = num(meta.duration, 86400);
      var bs = duration > 3600 ? Math.ceil(duration / 720 / 5) * 5 : 5;
      var origin = typeof meta.origin === 'string' && /^https?:\/\/[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(meta.origin) ? meta.origin : '';
      play = { id: String(meta.id), sid: rid(16), dur: duration, bs: bs, nb: duration ? Math.min(720, Math.ceil(duration / bs)) : 0, bits: {}, w: 0, mp: 0, rep: 0, ended: 0, mark: 0, events: 0, qoe: null };
      emit('v_start', { ct: 'video', cid: play.id, sid: play.sid, src: meta.source, org: origin, auto: meta.autoplay ? 1 : 0, muted: meta.muted ? 1 : 0, dur: duration, q: text(meta.quality, 10), kbps: num(meta.kbps, 1000000) });
    };
    var bitmap = function () {
      var hex = '';
      for (var i = 0; i < play.nb; i += 4) {
        var v = 0;
        for (var j = 0; j < 4; j++) if (play.bits[i + j]) v |= 8 >> j;
        hex += v.toString(16);
      }
      return hex;
    };
    var videoProgress = function () {
      if (!play) return;
      var watched = 0;
      for (var k in play.bits) if (Object.prototype.hasOwnProperty.call(play.bits, k)) watched += 1;
      emit('v_prog', { ct: 'video', cid: play.id, sid: play.sid, w: num(play.w, 86400), mp: num(play.mp, 86400), bs: play.bs, nb: play.nb, b: bitmap(), cmp: play.nb ? Math.min(100, Math.round((watched * 100) / play.nb)) : 0, rep: play.rep });
      if (play.qoe) { emit('v_qoe', play.qoe); play.qoe = null; }
    };
    var endPlay = function () {
      videoProgress();
      emit('v_end', { ct: 'video', cid: play.id, sid: play.sid });
      play = null;
      flush();
    };
    var KINDS = /^(play|pause|seek|ended|rate|volume|mute|fullscreen|captions|quality|error)$/;
    var videoEvent = function (a) {
      if (!play || !a || !KINDS.test(a.k) || play.events >= 500) return;
      play.events += 1;
      if (a.k === 'play' && play.ended) { play.rep += 1; play.ended = 0; }
      if (a.k === 'ended') play.ended = 1;
      var ev = { ct: 'video', cid: play.id, sid: play.sid, k: a.k, pos: num(a.pos, 86400) };
      if (a.k === 'seek') { ev.from = num(a.from, 86400); ev.to = num(a.to, 86400); }
      if (a.val !== undefined && a.val !== null) ev.val = text(String(a.val), 30);
      if (a.kbps !== undefined) ev.kbps = num(a.kbps, 1000000);
      emit('v_ev', ev);
      if (a.k === 'pause' || a.k === 'ended') videoProgress();
    };
    var progress = function (a) {
      if (!play || !a) return;
      var pos = Number(a.pos);
      if (isFinite(pos) && pos >= 0) {
        if (pos > play.mp) play.mp = pos;
        var b = Math.floor(pos / play.bs);
        if (b < play.nb || !play.nb) play.bits[b] = 1;
      }
      var wv = Number(a.w);
      if (isFinite(wv) && wv > play.w) play.w = wv;
      var next = play.mark < MARKS.length ? MARKS[play.mark] : 600 + 300 * (play.mark - MARKS.length + 1);
      if (play.w >= next) { play.mark += 1; videoProgress(); }
    };
    var qoe = function (a) {
      if (!play || !a) return;
      play.qoe = { ct: 'video', cid: play.id, sid: play.sid, startup: num(a.startup_ms, 600000), bufn: num(a.buf_n, 100000), bufms: num(a.buf_ms, 86400000), qsw: num(a.qsw, 100000), kbps: num(a.kbps, 1000000), q: text(a.quality, 10), err: text(a.err, 30) };
    };

    // ---------- Input, clicks, copies ----------
    var input = function () { lastInput = Date.now(); };
    ['scroll', 'keydown', 'pointerdown', 'pointermove', 'touchstart', 'wheel'].forEach(function (type) {
      try { w.addEventListener(type, input, { passive: true, capture: true }); } catch (e) { /* none */ }
    });
    try {
      d.addEventListener('copy', safe(function () {
        var n = String(w.getSelection ? w.getSelection() : '').length;
        page.cp += 1; page.cc += n;
        if (article) { article.cp += 1; article.cc += n; }
      }), true);
      d.addEventListener('click', function (event) {
        try {
          if (!page || page.clicks >= 100) return;
          var node = event.target && event.target.closest ? event.target : null;
          if (!node) return;
          var share = node.closest('[data-dl-share]');
          var ev = null;
          if (share && /^[a-z0-9-]{1,20}$/.test(share.getAttribute('data-dl-share'))) {
            ev = { kind: 'share', to: share.getAttribute('data-dl-share') };
          } else {
            var link = node.closest('a[href]');
            if (!link) return;
            var u = new URL(link.href, location.href);
            if (!/^https?:$/.test(u.protocol)) return;
            if (u.host === location.host) ev = { kind: 'in', to: text(u.pathname, 200) };
            else ev = { kind: /(^|\.)dliu\.com$/.test(u.hostname) ? 'site' : 'out', to: text(u.origin + u.pathname, 300) };
          }
          page.clicks += 1;
          if (article) { ev.ct = 'article'; ev.cid = article.id; ev.sid = article.sid; }
          emit('click', ev);
        } catch (e) { /* ignore */ }
      }, true);
    } catch (e) { /* none */ }

    var api = function (name, a) {
      try {
        if (name === 'content') content(a);
        else if (name === 'play') { if (a === null) { if (play) endPlay(); } else startPlay(a); }
        else if (name === 'video') videoEvent(a);
        else if (name === 'progress') progress(a);
        else if (name === 'qoe') qoe(a);
        else if (name === 'search' && a && typeof a.q === 'string' && a.q.trim()) emit('search', { q: a.q.trim().slice(0, 100), results: num(a.results, 100000) });
      } catch (e) { /* ignore */ }
    };

    return {
      page: function (previous) { startPage(previous); },
      tick: function () {
        var now = Date.now();
        var step = Math.min(5000, Math.max(0, now - lastTick)) / 1000;
        lastTick = now;
        if (!visible()) return;
        var active = now - lastInput < 15000;
        page.vis += step;
        if (active) page.act += step; else page.idle += step;
        if (article) {
          article.vis += step;
          if (active) article.act += step; else article.idle += step;
          if (!article.heads.length && article.vis < 30) headings();
          var key = section();
          if (Object.prototype.hasOwnProperty.call(article.sec, key) || article.nsec < 50) {
            if (!Object.prototype.hasOwnProperty.call(article.sec, key)) article.nsec += 1;
            article.sec[key] = Math.round(((article.sec[key] || 0) + step) * 10) / 10;
          }
          articleDepth();
          var next = article.mark < MARKS.length ? MARKS[article.mark] : 600 + 300 * (article.mark - MARKS.length + 1);
          if (article.vis >= next) { article.mark += 1; articleProgress(); }
        }
      },
      hidden: function () {
        lastTick = Date.now();
        if (article) { articleDepth(); articleProgress(); }
        if (play) videoProgress();
        leave();
        sendPerf();
        flush();
      },
      api: api,
    };
  }

  try {
    var w = window;
    var d = document;
    if (w.__dlTraffic) return;
    w.__dlTraffic = 1;
    var base = 'https://traffic.dliu.com';
    try {
      var current = d.currentScript;
      if (current && current.src) base = new URL(current.src).origin;
    } catch (e) { /* keep the default */ }
    var endpoint = base + '/t/e';
    var marks = [10, 30, 60, 120, 300, 600];
    var view;
    var errors = 0;
    var measuring = 0;

    // Runs fn, never letting an error reach the page.
    var safe = function (fn) {
      return function () {
        try { fn(); } catch (e) { /* ignore */ }
      };
    };

    // When the page started loading: navigation start, or when a prerendered page was shown.
    var pageStart = function () {
      var p = w.performance;
      if (!p || !p.now) return Date.now();
      var nav = p.getEntriesByType ? p.getEntriesByType('navigation')[0] : null;
      var activated = nav && nav.activationStart > 0 ? nav.activationStart : 0;
      return Math.min(Date.now(), Date.now() - p.now() + activated);
    };

    var newView = function (first) {
      view = { id: (Math.random().toString(36).slice(2) + '0000000000').slice(0, 10), path: location.pathname, seq: 0, shown: 0, total: 0, scroll: 0, mark: 0 };
      if (d.visibilityState === 'visible') view.shown = first ? pageStart() : Date.now();
    };

    var seconds = function () {
      return Math.round((view.total + (view.shown ? Date.now() - view.shown : 0)) / 1000);
    };

    // How far down the page the bottom of the screen has been, in percent.
    var measure = function () {
      measuring = 0;
      var height = Math.max(d.documentElement.scrollHeight, d.body ? d.body.scrollHeight : 0);
      var bottom = (w.pageYOffset || d.documentElement.scrollTop || 0) + w.innerHeight;
      if (height > 0) view.scroll = Math.max(view.scroll, Math.min(100, Math.round((bottom * 100) / height)));
    };

    var loadTime = function () {
      var p = w.performance;
      var nav = p && p.getEntriesByType ? p.getEntriesByType('navigation')[0] : null;
      var end = nav ? nav.loadEventEnd || nav.domContentLoadedEventEnd : 0;
      return end > 0 ? Math.round(end) : '';
    };

    // Fire and forget: a report that fails is simply lost.
    var send = function () {
      measure();
      view.seq += 1;
      var url = endpoint + '?pv=' + view.id + '&n=' + view.seq + '&h=' + encodeURIComponent(location.hostname) +
        '&p=' + encodeURIComponent(view.path) + '&t=' + seconds() + '&s=' + view.scroll +
        '&sc=' + screen.width + 'x' + screen.height + 'x' + Math.round((w.devicePixelRatio || 1) * 100) +
        '&l=' + loadTime() + '&e=' + Math.min(errors, 999);
      try {
        if (navigator.sendBeacon && navigator.sendBeacon(url)) return;
      } catch (e) { /* fall through */ }
      try {
        w.fetch(url, { method: 'POST', keepalive: true, mode: 'no-cors', credentials: 'include' }).catch(function () { /* lost */ });
      } catch (e) {
        try { new Image().src = url; } catch (e2) { /* lost */ }
      }
    };

    var hidden = function () {
      if (view.shown) {
        view.total += Date.now() - view.shown;
        view.shown = 0;
        send();
      }
      rich.hidden();
    };

    // Single-page sites change the path without loading a page: report the old view and start a new one.
    var route = function () {
      if (location.pathname === view.path) return;
      var previous = view.path;
      hidden();
      newView();
      rich.page(previous);
    };

    newView(1);
    var rich = richEvents(w, d, base, safe, function () { return view; });
    rich.page('');
    var pending = w.dlt && w.dlt.q && w.dlt.q.length ? w.dlt.q.slice(0, 500) : [];
    w.dlt = function (name, a) { rich.api(name, a); };
    for (var i = 0; i < pending.length; i++) rich.api(pending[i][0], pending[i][1]);
    d.addEventListener('visibilitychange', safe(function () {
      if (d.visibilityState === 'visible') {
        if (!view.shown) view.shown = Date.now();
      } else {
        hidden();
      }
    }));
    w.addEventListener('pagehide', safe(hidden));
    w.addEventListener('scroll', safe(function () {
      if (measuring) return;
      measuring = 1;
      if (w.requestAnimationFrame) w.requestAnimationFrame(safe(measure));
      else setTimeout(safe(measure), 100);
    }), { passive: true });
    w.addEventListener('error', function () { errors += 1; });
    w.addEventListener('unhandledrejection', function () { errors += 1; });
    w.addEventListener('popstate', safe(route));
    var onRoute = safe(route);
    ['pushState', 'replaceState'].forEach(function (name) {
      var original = history[name];
      if (typeof original !== 'function') return;
      history[name] = function () {
        var result = original.apply(this, arguments);
        onRoute();
        return result;
      };
    });
    setInterval(safe(function () {
      route();
      rich.tick();
      if (view.shown && view.mark < marks.length && seconds() >= marks[view.mark]) {
        view.mark += 1;
        send();
      }
    }), 2000);
  } catch (e) { /* the page is unaffected */ }
})();

