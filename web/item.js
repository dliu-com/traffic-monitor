import {
  $, card, countryShort, el, fmt, formatTime, kpis, pageLink, periodBar, periodText, setStatus, siteLink, siteName,
  start, state, staticTable, widget,
} from './dash.js';
import { t } from './i18n.js';
import {
  barChart, botsMode, botsSwitch, content, signedMode, signedSwitch, contentNote, duration, sessionRowClass, sourceName, visitorCell,
} from './content.js';

// One video or article: its numbers, retention curve or reading funnel, and every play or read.
const page = $('page');
const params = new URLSearchParams(location.search);
const site = params.get('site') || '';
const ct = params.get('ct') === 'article' ? 'article' : 'video';
const id = params.get('id') || '';
const isVideo = ct === 'video';
const ID = /^[A-Za-z0-9_-]{1,80}$/;

const home = el('a', { text: t('所有网站', 'All sites') });
const siteCrumb = el('a');
const title = el('h2', {}, [id]);
const openLink = el('a', { class: 'dl-button dl-button-small', target: '_blank', rel: 'noopener noreferrer', hidden: true, text: t('打开 ↗', 'Open ↗') });
const periodNote = el('p', { class: 'period-note' });
const kpiBox = el('div', { class: 'kpi-box' });

const q = (part) => content({ site, ct, id, part });
const pct = (part, total) => (Number(total) ? `${Math.round((100 * Number(part)) / Number(total))}%` : '');

const dailyCard = card(isVideo ? t('每天播放', 'Plays per day') : t('每天浏览', 'Views per day'), { subtitle: t('按 UTC 日期', 'by UTC day') });
const shapeCard = card(isVideo ? t('留存曲线', 'Retention curve') : t('阅读漏斗', 'Reading funnel'), {
  subtitle: isVideo ? t('每一段（通常 5 秒）有多少次播放看过；回看同一段只算一次', 'how many plays watched each stretch (usually 5 seconds); rewatching a stretch counts once')
    : t('读到每个深度的浏览次数', 'views that reached each depth'),
});
const detailCard = isVideo
  ? card(t('播放操作', 'Player actions'), { subtitle: t('暂停、拖动、倍速、静音、全屏、字幕、清晰度…', 'pause, seek, speed, mute, fullscreen, captions, quality…') })
  : card(t('各章节停留', 'Time per section'), { subtitle: t('按标题（h2/h3）在屏幕上的时间', 'time each heading’s section (h2/h3) was on screen') });
const detail = staticTable({
  empty: t('此时段没有数据', 'No data in this period'),
  columns: isVideo ? [
    { label: t('操作', 'Action'), value: (r) => r.action },
    { label: t('值', 'Value'), value: (r) => r.value, cls: 'dl-muted' },
    { label: t('次数', 'Events'), value: (r) => fmt(r.events), cls: 'dl-num' },
    { label: t('播放', 'Plays'), value: (r) => fmt(r.plays), cls: 'dl-num' },
  ] : [
    { label: t('章节', 'Section'), value: (r) => r.section, cls: 'wrap' },
    { label: t('浏览', 'Views'), value: (r) => fmt(r.views), cls: 'dl-num' },
    { label: t('合计', 'Total'), value: (r) => duration(r.seconds), cls: 'dl-num' },
    { label: t('平均', 'Average'), value: (r) => duration(r.average_seconds), cls: 'dl-num' },
  ],
});
detailCard.body.append(detail.node);

const clicksCard = card(t('点击', 'Clicks'), { subtitle: t('从此内容点出去的链接', 'links clicked from this item') });
const clicks = staticTable({
  empty: t('没有点击', 'No clicks'),
  columns: [
    { label: t('类型', 'Kind'), value: (r) => r.kind },
    { label: t('目标', 'Target'), value: (r) => r.target, cls: 'wrap' },
    { label: t('点击', 'Clicks'), value: (r) => fmt(r.clicks), cls: 'dl-num' },
  ],
});
clicksCard.body.append(clicks.node);

const sessionsCard = card(isVideo ? t('每次播放', 'Every play') : t('每次阅读', 'Every read'), { subtitle: t('最新的在前；机器人行标为灰色', 'newest first; bot rows are greyed') });
const visitorColumn = { label: t('访客', 'Visitor'), value: (r) => visitorCell(r.visitor).text, href: (r) => visitorCell(r.visitor).href, cls: 'nowrap' };
const sessions = staticTable({
  empty: t('此时段没有数据', 'No data in this period'),
  rowClass: sessionRowClass,
  columns: isVideo ? [
    { label: t('时间', 'Time'), value: (r) => formatTime(r.time), cls: 'nowrap' },
    visitorColumn,
    { label: t('国家/地区', 'Country'), value: (r) => countryShort(r.country), cls: 'nowrap' },
    { label: t('来源', 'Source'), value: (r) => sourceName(r.src), title: (r) => r.org || null, cls: 'nowrap' },
    { label: t('嵌入网站', 'Embedded on'), value: (r) => r.org || '', cls: 'wrap dl-muted' },
    { label: t('观看', 'Watched'), value: (r) => duration(r.watch_seconds), cls: 'dl-num' },
    { label: t('完成度', 'Completion'), value: (r) => (r.completion == null ? '' : `${fmt(r.completion)}%`), cls: 'dl-num' },
    { label: t('清晰度', 'Quality'), value: (r) => r.quality || '', cls: 'dl-muted' },
    { label: t('启动', 'Startup'), value: (r) => (r.startup_ms == null ? '' : `${fmt(r.startup_ms)} ms`), cls: 'dl-num' },
    { label: t('卡顿', 'Rebuffers'), value: (r) => fmt(r.rebuffers), cls: 'dl-num' },
    { label: t('计次', 'Counted'), value: (r) => (String(r.counted_capped) === 'true' ? '✓' : ''), title: () => t('计入“计次（1 小时）”', 'Counted in “Capped (1 h)”'), cls: 'dl-num' },
    { label: t('估算', 'Estimated'), value: (r) => (String(r.estimated) === 'true' ? t('是', 'yes') : ''), title: () => t('没收到开始事件', 'No start event was received'), cls: 'dl-muted' },
  ] : [
    { label: t('时间', 'Time'), value: (r) => formatTime(r.time), cls: 'nowrap' },
    visitorColumn,
    { label: t('国家/地区', 'Country'), value: (r) => countryShort(r.country), cls: 'nowrap' },
    { label: t('阅读', 'Read'), value: (r) => duration(r.read_seconds), cls: 'dl-num', title: () => t('页面可见的时间', 'Time the page was visible') },
    { label: t('活跃', 'Active'), value: (r) => duration(r.active_seconds), cls: 'dl-num', title: () => t('有滚动、点击或按键的时间', 'Time with scrolling, clicks or key presses') },
    { label: t('深度', 'Depth'), value: (r) => (r.depth == null ? '' : `${fmt(r.depth)}%`), cls: 'dl-num' },
    { label: t('复制', 'Copies'), value: (r) => fmt(r.copies), cls: 'dl-num' },
    { label: t('点击', 'Clicks'), value: (r) => fmt(r.clicks), cls: 'dl-num' },
    { label: t('计次', 'Counted'), value: (r) => (String(r.counted_capped) === 'true' ? '✓' : ''), title: () => t('计入“计次（1 小时）”', 'Counted in “Capped (1 h)”'), cls: 'dl-num' },
    { label: t('估算', 'Estimated'), value: (r) => (String(r.estimated) === 'true' ? t('是', 'yes') : ''), title: () => t('没收到开始事件', 'No start event was received'), cls: 'dl-muted' },
  ],
});
sessionsCard.body.append(sessions.node);

page.append(
  el('p', { class: 'crumbs' }, [home, ' › ', siteCrumb, ' › ', isVideo ? t('视频', 'Video') : t('文章', 'Article')]),
  el('div', { class: 'page-head' }, [el('h2', {}, [title, ' ', openLink]), el('div', { class: 'page-tools' }, [signedSwitch(load), botsSwitch(load), periodBar(load)])]),
  periodNote,
  contentNote(),
  kpiBox,
  el('div', { class: 'grid grid-pair' }, [dailyCard.node, shapeCard.node]),
  el('div', { class: 'grid grid-pair' }, [detailCard.node, clicksCard.node]),
  sessionsCard.node,
);

const SIGNED_TEXT = { hide: t('排除已登录用户', 'signed-in users hidden'), include: t('包括已登录用户', 'signed-in users included'), only: t('只看已登录用户', 'signed-in users only') };
const BOTS_TEXT = { hide: t('排除机器人', 'bots hidden'), include: t('包括机器人', 'bots included'), only: t('只看机器人', 'bots only') };

const loadSummary = widget(kpiBox, () => q('summary'), ({ filters, rows }) => {
  const s = rows[0] || {};
  if (s.title) {
    title.replaceChildren(s.title);
    document.title = `${s.title} · ${t('流量', 'Traffic')}`;
  }
  if (s.url) {
    openLink.setAttribute('href', s.url);
    openLink.hidden = false;
  }
  periodNote.textContent = t(`时段：${periodText(filters)}，${BOTS_TEXT[botsMode()]}，${SIGNED_TEXT[signedMode()]}。内容 ID：${id}`, `Showing ${periodText(filters)}, ${BOTS_TEXT[botsMode()]}, ${SIGNED_TEXT[signedMode()]}. Content ID: ${id}`);
  kpiBox.replaceChildren(kpis(isVideo ? [
    [t('播放', 'Plays'), fmt(s.plays), Number(s.estimated_plays) ? t(`其中 ${s.estimated_plays} 次没收到开始事件`, `${s.estimated_plays} without a start event`) : t('全部播放会话', 'Every playback session')],
    [t('计次（1 小时）', 'Capped (1 h)'), fmt(s.capped_plays), t('同一访客 1 小时内只算一次', 'One per visitor per hour')],
    [t('访客', 'Visitors'), fmt(s.visitors)],
    [t('观看时长', 'Watch time'), duration(s.watch_seconds), t(`平均每次 ${duration(s.average_seconds)}`, `${duration(s.average_seconds)} per play`)],
    [t('完成度', 'Completion'), s.average_completion == null ? '' : `${fmt(s.average_completion)}%`, t(`${fmt(s.completed_plays)} 次看到 90% 以上`, `${fmt(s.completed_plays)} plays reached 90%+`)],
    [t('重播', 'Replays'), fmt(s.replays)],
    [t('自动播放', 'Autoplays'), fmt(s.autoplays), t(`${fmt(s.muted_starts)} 次静音开始`, `${fmt(s.muted_starts)} started muted`)],
    [t('拖动 / 暂停', 'Seeks / pauses'), `${fmt(s.seeks)} / ${fmt(s.pauses)}`],
    [t('全屏 / 字幕 / 倍速', 'Fullscreen / captions / speed'), `${fmt(s.fullscreen_plays)} / ${fmt(s.caption_plays)} / ${fmt(s.speed_change_plays)}`, t('用过的播放次数', 'Plays that used them')],
  ] : [
    [t('浏览', 'Views'), fmt(s.views), Number(s.estimated_views) ? t(`其中 ${s.estimated_views} 次没收到开始事件`, `${s.estimated_views} without a start event`) : null],
    [t('计次（1 小时）', 'Capped (1 h)'), fmt(s.capped_views), t('同一访客 1 小时内只算一次', 'One per visitor per hour')],
    [t('访客', 'Visitors'), fmt(s.visitors)],
    [t('阅读时长', 'Reading time'), duration(s.read_seconds), t(`平均 ${duration(s.average_seconds)}，中位 ${duration(s.median_seconds)}`, `average ${duration(s.average_seconds)}, median ${duration(s.median_seconds)}`)],
    [t('活跃 / 闲置', 'Active / idle'), `${duration(s.active_seconds)} / ${duration(s.idle_seconds)}`, t('活跃：有滚动、点击或按键', 'Active: scrolling, clicks or key presses')],
    [t('读完', 'Read to the end'), pct(s.depth_100, s.views)],
    [t('复制', 'Copies'), fmt(s.copies), t(`共 ${fmt(s.copied_chars)} 个字符；只记录长度，不记录内容`, `${fmt(s.copied_chars)} characters; only the length is kept, never the text`)],
    [t('点击', 'Clicks'), fmt(s.clicks)],
  ]));
  if (!isVideo) {
    const depths = [25, 50, 75, 100];
    shapeCard.body.replaceChildren(barChart(['0%', ...depths.map((d) => `${d}%`)], [Number(s.views) || 0, ...depths.map((d) => Number(s[`depth_${d}`]) || 0)], { label: t('浏览', 'Views') }));
  }
});

const loadDaily = widget(dailyCard.node, () => q('daily'), ({ rows }) => {
  const field = isVideo ? 'plays' : 'views';
  dailyCard.body.replaceChildren(rows.length
    ? barChart(rows.map((r) => String(r.day).slice(5, 10)), rows.map((r) => Number(r[field]) || 0), { label: isVideo ? t('播放', 'Plays') : t('浏览', 'Views') })
    : el('p', { class: 'dl-muted', text: t('此时段没有数据', 'No data in this period') }));
});

const loadRetention = widget(shapeCard.node, () => q('retention'), ({ rows }) => {
  const label = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  const measured = rows[0] ? Number(rows[0].measured_plays) : 0;
  shapeCard.body.replaceChildren(rows.length
    ? barChart(rows.map((r) => label(Number(r.second))), rows.map((r) => Number(r.plays) || 0), { label: t(`播放（共 ${measured} 次有留存数据）`, `Plays (${measured} with retention data)`) })
    : el('p', { class: 'dl-muted', text: t('此时段没有留存数据（旧版播放器不上报）', 'No retention data in this period (the old player didn’t report it)') }));
});

const loadDetail = widget(detailCard.node, () => q(isVideo ? 'actions' : 'sections'), ({ rows }) => detail.set(rows));
const loadClicks = widget(clicksCard.node, () => q('clicks'), ({ rows }) => clicks.set(rows));
const loadSessions = widget(sessionsCard.node, () => q('sessions'), ({ rows }) => sessions.set(rows));

function load() {
  home.setAttribute('href', pageLink('/'));
  siteCrumb.setAttribute('href', `${siteLink(site)}&tab=content`);
  setStatus('');
  loadSummary();
  loadDaily();
  if (isVideo) loadRetention();
  loadDetail();
  loadClicks();
  loadSessions();
}

start(async () => {
  if (!Object.hasOwn(state.siteHosts, site) || !ID.test(id)) {
    location.replace(pageLink('/'));
    return;
  }
  siteCrumb.textContent = siteName(site);
  load();
});

