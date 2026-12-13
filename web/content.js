// Content reports (/api/content), shared by the Site page and the content item page: per-item lists for each
// content type the site reports (videos, articles), audience, journeys, time of day, embeds, quality and
// performance, and returning visitors. The design depends on content types, not on sites.
import {
  api, card, countryLabel, el, filters, fmt, formatTime, includeBots, ipLink, isBot, kpis, pageLink, staticTable,
  visitorLink, widget, VISITOR_PATTERN,
} from './dash.js';
import { t } from './i18n.js';

const SVG = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}) => {
  const node = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
};

// ---- the report filters, kept in the URL: ?bots= (hide by default, unless "Include bots" is ticked) and ?signed=
// (browsers in which someone signed in to a dliu.com app; hidden by default) ----
const MODES = ['hide', 'include', 'only'];
export function botsMode() {
  const value = new URLSearchParams(location.search).get('bots');
  if (MODES.includes(value)) return value;
  return includeBots() ? 'include' : 'hide';
}
export function signedMode() {
  const value = new URLSearchParams(location.search).get('signed');
  return MODES.includes(value) ? value : 'hide';
}
function modeSwitch(param, current, label, labels, onChange) {
  const group = el('div', { class: 'dl-segmented dl-segmented-small', role: 'group', 'aria-label': label });
  const draw = () => {
    for (const button of group.children) button.setAttribute('aria-pressed', String(button.value === current()));
  };
  for (const mode of MODES) {
    const button = el('button', { type: 'button', value: mode, text: labels[mode] });
    button.addEventListener('click', () => {
      const url = new URL(location.href);
      url.searchParams.set(param, mode);
      history.replaceState(null, '', url);
      draw();
      onChange();
    });
    group.append(button);
  }
  draw();
  return group;
}
export const botsSwitch = (onChange) => modeSwitch('bots', botsMode, t('机器人', 'Bots'),
  { hide: t('排除机器人', 'Hide bots'), include: t('包括机器人', 'Include bots'), only: t('只看机器人', 'Only bots') }, onChange);
export const signedSwitch = (onChange) => modeSwitch('signed', signedMode, t('已登录用户', 'Signed-in users'),
  { hide: t('排除已登录', 'Hide signed-in'), include: t('包括已登录', 'Include signed-in'), only: t('只看已登录', 'Only signed-in') }, onChange);
export const contentLink = (path, params) => {
  let link = pageLink(path, params);
  const q = new URLSearchParams(location.search);
  for (const param of ['bots', 'signed']) if (MODES.includes(q.get(param))) link += `&${param}=${q.get(param)}`;
  return link;
};
export const itemLink = (site, ct, id) => contentLink('/item', { site, ct, id });

export const contentNote = () => el('p', { class: 'dl-muted content-note' }, [t(
  '内容报告来自页面脚本的事件。“计次（1 小时）”：同一访客对同一内容 1 小时内只算一次。爬虫 User-Agent 立即排除；其他机器人（托管网络、扫描器等）要等机器人检查（每 6 小时）处理完那一天才会排除，在此之前算作真人。访客按 Cookie 计；没有 Cookie 时按 IP 估算。默认排除已登录用户：浏览器在任何 dliu.com 应用（博客、本仪表板）首次登录之后的浏览不计入（之后登出也一样）；登录之前的浏览照常计入。',
  'Content reports come from the page script’s events. “Capped (1 h)” counts one per visitor and item per hour. Crawler user agents are left out at once; other bots (hosting networks, scanners and so on) only once the bot check (every 6 hours) has processed that day, and count as people until then. Visitors are counted by cookie, or estimated by IP without one. Signed-in users are left out by default: every view a browser starts from its first sign-in to a dliu.com app (the Blog, this dashboard) on, even after signing out; its views before that still count.',
)]);

// ---- small formatting helpers ----
export const duration = (value) => {
  const seconds = Math.max(0, Math.round(Number(value) || 0));
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = seconds % 60;
  return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
};
const pct = (value) => (value == null || value === '' ? '' : `${fmt(value)}%`);
const share = (part, total) => (Number(total) ? `${Math.round((100 * Number(part)) / Number(total))}%` : '');
const ms = (value) => (value == null || value === '' ? '' : `${fmt(value)} ms`);
const SOURCES = {
  watch: t('观看页', 'Watch page'), 'dliu-embed': t('dliu.com 嵌入', 'dliu.com embed'), 'external-embed': t('外部嵌入', 'External embed'),
  'legacy-watch': t('观看页（旧）', 'Watch page (old)'), 'legacy-embed': t('嵌入（旧）', 'Embed (old)'),
};
export const sourceName = (src) => SOURCES[src] || src || '';
export const visitorCell = (visitor) => {
  const text = String(visitor || '');
  if (text.startsWith('ip:')) return { text: t(`IP ${text.slice(3)}（估算）`, `IP ${text.slice(3)} (estimate)`), href: ipLink(text.slice(3)) };
  return { text, href: VISITOR_PATTERN.test(text) ? visitorLink(text) : null };
};
const titleOf = (r) => r.title || r.cid;

// GET /api/content with the page's period, country and bots filter.
export function content(params) {
  return api(`/api/content?${new URLSearchParams({ ...filters(), bots: botsMode(), signed: signedMode(), ...params })}`);
}

// A bar chart of values against labels (retention curves, reading funnels).
export function barChart(labels, values, { label, format = fmt }) {
  const box = el('div', { class: 'chart' });
  if (!values.length) return box;
  const width = 1000, height = 220, left = 44, bottom = 22, top = 10;
  const svg = svgEl('svg', { viewBox: `0 0 ${width} ${height}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': label });
  const max = Math.max(1, ...values);
  const plotW = width - left, plotH = height - bottom - top;
  const step = plotW / values.length;
  const y = (v) => top + plotH - (v / max) * plotH;
  for (const fraction of [0, 0.5, 1]) {
    const yy = top + plotH - fraction * plotH;
    svg.append(svgEl('line', { x1: left, x2: width, y1: yy, y2: yy, class: 'grid-line' }));
    const axis = svgEl('text', { x: 2, y: yy + 4, class: 'axis' });
    axis.textContent = format(Math.round(max * fraction));
    svg.append(axis);
  }
  const every = Math.ceil(values.length / 10);
  values.forEach((v, i) => {
    const x = left + i * step;
    const bar = svgEl('rect', { x: x + step * 0.1, width: Math.max(1, step * 0.8), y: y(v), height: top + plotH - y(v), class: 'bar' });
    const tip = svgEl('title');
    tip.textContent = `${labels[i]}: ${format(v)}`;
    bar.append(tip);
    svg.append(bar);
    if (i % every === 0) {
      const axis = svgEl('text', { x: x + step / 2, y: height - 6, 'text-anchor': 'middle', class: 'axis' });
      axis.textContent = labels[i];
      svg.append(axis);
    }
  });
  box.append(svg, el('div', { class: 'legend' }, [el('span', { class: 'key-bar', text: label })]));
  return box;
}

// ---- the lists of items, one card per content type ----
function videoList(site) {
  const node = card(t('视频', 'Videos'), { subtitle: t('点击标题查看留存曲线和详情', 'click a title for its retention curve and details') });
  const table = staticTable({
    empty: t('此时段没有播放', 'No plays in this period'),
    columns: [
      { label: t('视频', 'Video'), value: titleOf, href: (r) => itemLink(r.site || site, 'video', r.cid), title: (r) => r.cid, cls: 'wrap' },
      { label: t('播放', 'Plays'), value: (r) => fmt(r.plays), cls: 'dl-num', title: () => t('全部播放会话', 'Every playback session') },
      { label: t('计次（1 小时）', 'Capped (1 h)'), value: (r) => fmt(r.capped_plays), cls: 'dl-num', title: () => t('同一访客 1 小时内只算一次', 'One per visitor per hour') },
      { label: t('访客', 'Visitors'), value: (r) => fmt(r.visitors), cls: 'dl-num', title: (r) => (Number(r.ip_visitors) ? t(`其中 ${r.ip_visitors} 个按 IP 估算`, `${r.ip_visitors} estimated by IP`) : null) },
      { label: t('观看时长', 'Watch time'), value: (r) => duration(r.watch_seconds), cls: 'dl-num' },
      { label: t('平均每次', 'Average'), value: (r) => duration(r.average_seconds), cls: 'dl-num' },
      { label: t('完成度', 'Completion'), value: (r) => pct(r.average_completion), cls: 'dl-num', title: () => t('平均看到的位置（占时长）', 'Average furthest point, as a share of the length') },
      { label: t('来源', 'Sources'), value: sourcesText, cls: 'dl-muted' },
      { label: t('最近播放', 'Last play'), value: (r) => formatTime(r.last_play), cls: 'nowrap dl-muted' },
    ],
  });
  node.body.append(table.node);
  return { ...node, table };
}
const sourcesText = (r) => [
  [Number(r.watch_plays), t('观看页', 'watch')], [Number(r.site_embed_plays), t('站内嵌入', 'dliu.com embed')],
  [Number(r.external_embed_plays), t('外部嵌入', 'external')], [Number(r.legacy_embed_plays), t('旧嵌入', 'old embed')],
].filter(([n]) => n > 0).map(([n, label]) => `${label} ${fmt(n)}`).join(' · ');

function articleList(site) {
  const node = card(t('文章', 'Articles'), { subtitle: t('点击标题查看阅读漏斗和各章节', 'click a title for its reading funnel and sections') });
  const table = staticTable({
    empty: t('此时段没有阅读', 'No reads in this period'),
    columns: [
      { label: t('文章', 'Article'), value: titleOf, href: (r) => itemLink(r.site || site, 'article', r.cid), title: (r) => r.cid, cls: 'wrap' },
      { label: t('浏览', 'Views'), value: (r) => fmt(r.views), cls: 'dl-num' },
      { label: t('计次（1 小时）', 'Capped (1 h)'), value: (r) => fmt(r.capped_views), cls: 'dl-num', title: () => t('同一访客 1 小时内只算一次', 'One per visitor per hour') },
      { label: t('访客', 'Visitors'), value: (r) => fmt(r.visitors), cls: 'dl-num', title: (r) => (Number(r.ip_visitors) ? t(`其中 ${r.ip_visitors} 个按 IP 估算`, `${r.ip_visitors} estimated by IP`) : null) },
      { label: t('阅读时长', 'Reading time'), value: (r) => duration(r.read_seconds), cls: 'dl-num', title: () => t('页面可见的时间', 'Time the page was visible') },
      { label: t('平均每次', 'Average'), value: (r) => duration(r.average_seconds), cls: 'dl-num' },
      { label: '25%', value: (r) => share(r.depth_25, r.views), cls: 'dl-num', title: () => t('读到 25% 的浏览比例', 'Share of views that reached 25%') },
      { label: '50%', value: (r) => share(r.depth_50, r.views), cls: 'dl-num' },
      { label: '75%', value: (r) => share(r.depth_75, r.views), cls: 'dl-num' },
      { label: '100%', value: (r) => share(r.depth_100, r.views), cls: 'dl-num' },
      { label: t('最近阅读', 'Last read'), value: (r) => formatTime(r.last_view), cls: 'nowrap dl-muted' },
    ],
  });
  node.body.append(table.node);
  return { ...node, table };
}

// A keyed table of rows whose first column links nowhere.
function simpleCard(title, subtitle, columns, empty) {
  const node = card(title, { subtitle });
  const table = staticTable({ columns, empty: empty || t('此时段没有数据', 'No data in this period') });
  node.body.append(table.node);
  return { ...node, table };
}

const AUDIENCE = {
  country: t('国家/地区', 'Country'), language: t('语言', 'Language'), time_zone: t('时区', 'Time zone'), device: t('输入方式', 'Input'),
  screen: t('窗口宽度', 'Window width'), color_scheme: t('配色', 'Colour scheme'), connection: t('网络', 'Connection'),
  memory_gb: t('设备内存（GB）', 'Device memory (GB)'), referrer: t('来源（入口）', 'Referrer (entries)'),
  utm_source: 'UTM source', utm_medium: 'UTM medium', utm_campaign: 'UTM campaign',
};

const WEEKDAYS = [t('一', 'Mon'), t('二', 'Tue'), t('三', 'Wed'), t('四', 'Thu'), t('五', 'Fri'), t('六', 'Sat'), t('日', 'Sun')];
export function heatmap(rows) {
  const grid = new Map(rows.map((r) => [`${r.weekday}-${r.hour}`, Number(r.views) || 0]));
  const max = Math.max(1, ...grid.values());
  const table = el('table', { class: 'heatmap', 'aria-label': t('按星期和小时的浏览量', 'Page views by weekday and hour') });
  const head = el('tr', {}, [el('th')]);
  for (let h = 0; h < 24; h += 1) head.append(el('th', { text: h % 3 === 0 ? String(h) : '' }));
  table.append(el('thead', {}, [head]));
  const body = el('tbody');
  WEEKDAYS.forEach((day, i) => {
    const tr = el('tr', {}, [el('th', { text: day })]);
    for (let h = 0; h < 24; h += 1) {
      const v = grid.get(`${i + 1}-${h}`) || 0;
      const level = v ? Math.max(1, Math.ceil((v / max) * 5)) : 0;
      tr.append(el('td', { class: `heat-${level}`, title: `${day} ${String(h).padStart(2, '0')}:00 · ${fmt(v)}` }));
    }
    body.append(tr);
  });
  table.append(body);
  return el('div', { class: 'dl-table-wrap' }, [table]);
}

// The tabs of content reports on the Site page.
export function contentSection(site) {
  const params = (part, extra = {}) => ({ site, part, ...extra });
  const tabs = el('nav', { class: 'dl-tabs', 'aria-label': t('内容报告', 'Content reports') });
  const panels = el('div');
  const status = el('p', { class: 'dl-muted' });
  const sections = [];
  let open = null;

  function section(key, label, build) {
    const button = el('button', { type: 'button', text: label, 'aria-selected': 'false' });
    const panel = el('div', { hidden: true });
    const loaders = build(panel);
    const entry = { key, button, panel, loaders, loaded: false };
    button.addEventListener('click', () => show(entry));
    tabs.append(button);
    panels.append(panel);
    sections.push(entry);
  }
  function show(entry) {
    open = entry;
    for (const s of sections) {
      s.button.setAttribute('aria-selected', String(s === entry));
      s.panel.hidden = s !== entry;
    }
    const url = new URL(location.href);
    url.searchParams.set('tab', entry.key);
    history.replaceState(null, '', url);
    if (!entry.loaded) {
      entry.loaded = true;
      for (const load of entry.loaders) load();
    }
  }

  section('content', t('内容', 'Content'), (panel) => {
    const videos = videoList(site);
    const articles = articleList(site);
    videos.node.hidden = true;
    articles.node.hidden = true;
    panel.append(videos.node, articles.node, status);
    let seen = {};
    const done = () => {
      if (seen.videos !== undefined && seen.articles !== undefined) {
        status.textContent = seen.videos || seen.articles ? '' : t('此时段没有内容报告（只有接入内容统计的网站才有）。', 'No content reports in this period (only sites that report content have them).');
      }
    };
    return [
      () => { seen = {}; },
      widget(videos.node, () => content(params('videos')), ({ rows }) => { videos.table.set(rows); videos.node.hidden = !rows.length; seen.videos = rows.length; done(); }),
      widget(articles.node, () => content(params('articles')), ({ rows }) => { articles.table.set(rows); articles.node.hidden = !rows.length; seen.articles = rows.length; done(); }),
    ];
  });

  section('audience', t('受众', 'Audience'), (panel) => {
    const grid = el('div', { class: 'grid' });
    panel.append(grid);
    return [widget(panel, () => content(params('audience')), ({ rows }) => {
      const byDim = new Map();
      for (const r of rows) (byDim.get(r.dim) || byDim.set(r.dim, []).get(r.dim)).push(r);
      grid.replaceChildren(...[...byDim.entries()].map(([dim, list]) => {
        const c = simpleCard(AUDIENCE[dim] || dim, null, [
          { label: AUDIENCE[dim] || dim, value: (r) => (dim === 'country' ? countryLabel(r.value === 'unknown' ? null : r.value) : r.value), cls: 'wrap' },
          { label: t('浏览', 'Views'), value: (r) => fmt(r.views), cls: 'dl-num' },
          { label: t('访客', 'Visitors'), value: (r) => fmt(r.visitors), cls: 'dl-num' },
        ]);
        c.table.set(list.slice(0, 15));
        return c.node;
      }));
      if (!rows.length) grid.replaceChildren(el('p', { class: 'dl-muted', text: t('此时段没有数据', 'No data in this period') }));
    })];
  });

  section('journeys', t('路径', 'Journeys'), (panel) => {
    const flows = simpleCard(t('从哪里来，到哪里去', 'From → to'), t('上一页（同站）、其他 dliu.com 网站或外部来源', 'the previous page on the site, another dliu.com site, or outside'), [
      { label: t('来自', 'From'), value: (r) => r.from_page, cls: 'wrap' },
      { label: t('到', 'To'), value: (r) => r.to_page, cls: 'wrap' },
      { label: t('浏览', 'Views'), value: (r) => fmt(r.views), cls: 'dl-num' },
      { label: t('访客', 'Visitors'), value: (r) => fmt(r.visitors), cls: 'dl-num' },
    ]);
    const ends = simpleCard(t('入口和出口', 'Entries and exits'), t('每次访问的第一页和最后一页（闲置 30 分钟算新访问）', 'first and last page of each visit (30 idle minutes start a new one)'), [
      { label: t('页面', 'Page'), value: (r) => r.page, cls: 'wrap' },
      { label: t('入口', 'Entries'), value: (r) => fmt(r.entries), cls: 'dl-num' },
      { label: t('出口', 'Exits'), value: (r) => fmt(r.exits), cls: 'dl-num' },
      { label: t('浏览', 'Views'), value: (r) => fmt(r.views), cls: 'dl-num' },
    ]);
    const clicks = simpleCard(t('点击', 'Clicks'), t('站内、其他 dliu.com 网站、外部和分享', 'in the site, to other dliu.com sites, outside, and share'), [
      { label: t('类型', 'Kind'), value: (r) => r.kind },
      { label: t('目标', 'Target'), value: (r) => r.target, cls: 'wrap' },
      { label: t('点击', 'Clicks'), value: (r) => fmt(r.clicks), cls: 'dl-num' },
      { label: t('访客', 'Visitors'), value: (r) => fmt(r.visitors), cls: 'dl-num' },
    ]);
    const searches = simpleCard(t('站内搜索', 'In-site searches'), t('只有带搜索框的网站才有', 'only sites with a search box send them'), [
      { label: t('搜索词', 'Term'), value: (r) => r.term, cls: 'wrap' },
      { label: t('次数', 'Searches'), value: (r) => fmt(r.searches), cls: 'dl-num' },
      { label: t('无结果', 'No results'), value: (r) => fmt(r.no_results), cls: 'dl-num' },
      { label: t('访客', 'Visitors'), value: (r) => fmt(r.visitors), cls: 'dl-num' },
    ]);
    panel.append(flows.node, el('div', { class: 'grid grid-pair' }, [ends.node, clicks.node]), searches.node);
    return [
      widget(flows.node, () => content(params('journeys')), ({ rows }) => flows.table.set(rows.slice(0, 50))),
      widget(ends.node, () => content(params('entries_exits')), ({ rows }) => ends.table.set(rows.slice(0, 30))),
      widget(clicks.node, () => content(params('clicks')), ({ rows }) => clicks.table.set(rows.slice(0, 30))),
      widget(searches.node, () => content(params('searches')), ({ rows }) => searches.table.set(rows.slice(0, 30))),
    ];
  });

  section('time', t('时段', 'Time of day'), (panel) => {
    const c = card(t('星期 × 小时', 'Weekday × hour'), { subtitle: t('浏览量，按你的时区', 'page views, in your time zone') });
    panel.append(c.node);
    const tzo = String(-new Date().getTimezoneOffset());
    return [widget(c.node, () => content(params('heatmap', { tzo })), ({ rows }) => c.body.replaceChildren(heatmap(rows)))];
  });

  section('embeds', t('嵌入', 'Embeds'), (panel) => {
    const c = simpleCard(t('来源和嵌入网站', 'Sources and embedding sites'), t('只记录嵌入网站的来源（域名），不记录完整网址', 'only the embedding site’s origin is kept, never its full URL'), [
      { label: t('来源', 'Source'), value: (r) => sourceName(r.src) },
      { label: t('嵌入网站', 'Embedding site'), value: (r) => r.origin, cls: 'wrap' },
      { label: t('播放', 'Plays'), value: (r) => fmt(r.plays), cls: 'dl-num' },
      { label: t('计次（1 小时）', 'Capped (1 h)'), value: (r) => fmt(r.capped_plays), cls: 'dl-num' },
      { label: t('访客', 'Visitors'), value: (r) => fmt(r.visitors), cls: 'dl-num' },
      { label: t('观看时长', 'Watch time'), value: (r) => duration(r.watch_seconds), cls: 'dl-num' },
      { label: t('平均每次', 'Average'), value: (r) => duration(r.average_seconds), cls: 'dl-num' },
      { label: t('完成度', 'Completion'), value: (r) => pct(r.average_completion), cls: 'dl-num' },
      { label: t('视频数', 'Videos'), value: (r) => fmt(r.videos), cls: 'dl-num' },
    ], t('此时段没有视频播放', 'No video plays in this period'));
    panel.append(c.node);
    return [widget(c.node, () => content(params('embeds')), ({ rows }) => c.table.set(rows))];
  });

  section('quality', t('质量与性能', 'Quality & speed'), (panel) => {
    const qoe = simpleCard(t('视频播放质量', 'Video playback quality'), t('按最后选择的清晰度；“(all)”为合计', 'by the last chosen quality; “(all)” is the total'), [
      { label: t('清晰度', 'Quality'), value: (r) => r.quality },
      { label: t('播放', 'Plays'), value: (r) => fmt(r.plays), cls: 'dl-num' },
      { label: t('启动（中位）', 'Startup (median)'), value: (r) => ms(r.median_startup_ms), cls: 'dl-num' },
      { label: t('启动（P90）', 'Startup (p90)'), value: (r) => ms(r.p90_startup_ms), cls: 'dl-num' },
      { label: t('卡顿次数', 'Rebuffers'), value: (r) => fmt(r.rebuffers), cls: 'dl-num' },
      { label: t('卡顿占比', 'Rebuffering'), value: (r) => (r.rebuffer_percent == null ? '' : `${r.rebuffer_percent}%`), cls: 'dl-num' },
      { label: t('切换清晰度', 'Switches'), value: (r) => fmt(r.quality_switches), cls: 'dl-num' },
      { label: t('平均码率', 'Average bitrate'), value: (r) => (r.average_kbps ? `${fmt(r.average_kbps)} kbps` : ''), cls: 'dl-num' },
      { label: t('出错的播放', 'Plays with errors'), value: (r) => fmt(r.plays_with_errors), cls: 'dl-num' },
    ], t('此时段没有视频播放', 'No video plays in this period'));
    const perf = simpleCard(t('页面性能', 'Page speed'), t('Core Web Vitals，第 75 百分位（同 Google 的口径）', 'Core Web Vitals at the 75th percentile, as Google reports them'), [
      { label: t('页面', 'Page'), value: (r) => r.path, cls: 'wrap' },
      { label: t('浏览', 'Views'), value: (r) => fmt(r.views), cls: 'dl-num' },
      { label: 'LCP', value: (r) => ms(r.p75_lcp_ms), cls: 'dl-num', title: () => t('最大内容绘制：≤2500 ms 为好', 'Largest Contentful Paint: good at 2500 ms or less') },
      { label: 'INP', value: (r) => ms(r.p75_inp_ms), cls: 'dl-num', title: () => t('交互到下一次绘制：≤200 ms 为好', 'Interaction to Next Paint: good at 200 ms or less') },
      { label: 'CLS', value: (r) => (r.p75_cls_x1000 == null ? '' : (Number(r.p75_cls_x1000) / 1000).toFixed(3)), cls: 'dl-num', title: () => t('累计布局偏移：≤0.1 为好', 'Cumulative Layout Shift: good at 0.1 or less') },
      { label: 'TTFB', value: (r) => ms(r.p75_ttfb_ms), cls: 'dl-num' },
      { label: t('加载', 'Load'), value: (r) => ms(r.p75_load_ms), cls: 'dl-num' },
    ]);
    panel.append(qoe.node, perf.node);
    return [
      widget(qoe.node, () => content(params('qoe')), ({ rows }) => qoe.table.set(rows)),
      widget(perf.node, () => content(params('performance')), ({ rows }) => perf.table.set(rows.slice(0, 30))),
    ];
  });

  section('returning', t('回访', 'Returning'), (panel) => {
    const box = el('div', { class: 'kpi-box' });
    const cohorts = card(t('每周群组', 'Weekly cohorts'), { subtitle: t('按此时段内首次出现的那一周（周一起，UTC），之后每周回来的访客', 'by the week (from Monday, UTC) a visitor was first seen in the period, and how many came back each later week') });
    panel.append(box, cohorts.node);
    return [
      widget(box, () => content(params('returning')), ({ rows }) => {
        const r = rows[0] || {};
        box.replaceChildren(kpis([
          [t('访客', 'Visitors'), fmt(r.visitors), t('按 Cookie 计；没有 Cookie 时按 IP 估算', 'By cookie, or estimated by IP without one')],
          [t('回访访客', 'Returning visitors'), fmt(r.returning_visitors), t('在 2 天或以上（UTC）浏览过', 'Viewed on 2 or more UTC days')],
          [t('只来一天', 'One day only'), fmt(r.one_day_visitors)],
          [t('按 IP 估算', 'Estimated by IP'), fmt(r.ip_visitors)],
          [t('每位访客浏览', 'Views per visitor'), String(r.views_per_visitor ?? '')],
        ]));
      }),
      widget(cohorts.node, () => content(params('cohorts')), ({ rows }) => cohorts.body.replaceChildren(cohortTable(rows))),
    ];
  });

  function load() {
    for (const s of sections) s.loaded = false;
    const wanted = new URLSearchParams(location.search).get('tab');
    show(sections.find((s) => s.key === wanted) || open || sections[0]);
  }
  const head = el('div', { class: 'section-head' }, [el('h2', { class: 'section-title', text: t('内容报告', 'Content reports') }), el('div', { class: 'section-tools' }, [signedSwitch(load), botsSwitch(load)])]);
  const node = el('section', { class: 'content-reports private-only' }, [head, contentNote(), tabs, panels]);
  return { node, load };
}

function cohortTable(rows) {
  const byCohort = new Map();
  let weeks = 0;
  for (const r of rows) {
    const week = Number(r.week);
    weeks = Math.max(weeks, week);
    (byCohort.get(r.cohort) || byCohort.set(r.cohort, new Map()).get(r.cohort)).set(week, Number(r.visitors));
  }
  const columns = [{ label: t('首次出现的一周', 'First week'), value: (r) => r.cohort.slice(0, 10), cls: 'nowrap' }];
  for (let w = 0; w <= weeks; w += 1) {
    columns.push({
      label: w ? t(`第 ${w} 周`, `Week ${w}`) : t('当周', 'Same week'),
      value: (r) => (r.weeks.has(w) ? (w ? `${fmt(r.weeks.get(w))} · ${share(r.weeks.get(w), r.weeks.get(0))}` : fmt(r.weeks.get(0))) : ''),
      cls: 'dl-num',
    });
  }
  const table = staticTable({ columns, empty: t('此时段没有数据', 'No data in this period') });
  table.set([...byCohort.entries()].map(([cohort, map]) => ({ cohort, weeks: map })));
  return table.node;
}

// Rows of sessions (plays or reads) on the item page and the visitor page.
export const sessionRowClass = (r) => (isBot(r) ? 'bot' : null);
