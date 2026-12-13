import { stats, tiers, table } from './diagram.js';
import { t } from './i18n.js';

const root = document.getElementById('api');
const section = (title, text) => {
  const heading = document.createElement('h2');
  heading.textContent = title;
  const paragraph = document.createElement('p');
  paragraph.textContent = text;
  root.append(heading, paragraph);
};

root.append(stats([
  [t('4 种', '4'), t('访问方式：公开、浏览器、AI 代理、上报', 'access modes: public, browser, AI agent, reporting'), 'shield'],
  [t('每天', 'Daily'), t('公开统计更新一次', 'public statistics refresh'), 'clock'],
  [t('只读', 'Read-only'), t('访客不能运行查询', 'guests cannot run queries'), 'lock'],
]));
root.append(tiers({
  title: t('谁能使用哪些接口', 'Who can use which endpoints'),
  rows: [
    { label: t('调用者', 'Callers'), badge: t('互联网', 'Internet'), tone: 'untrusted', nodes: [
      { icon: 'browser', title: t('访客和程序', 'Guests and scripts'), text: t('读取公开统计和健康状态', 'Read public statistics and health') },
      { icon: 'entra', title: t('网站主人和 AI 代理', 'Owner and AI agents'), text: t('网站登录，或 auth.dliu.com 导出的 Microsoft 令牌', 'Website sign-in, or a Microsoft token exported from auth.dliu.com') },
      { icon: 'code', title: t('网站脚本和播放器', 'Site scripts and players'), text: t('异步发送访问和播放报告', 'Send page and playback reports asynchronously') },
    ] },
    { label: t('入口', 'Entry points'), badge: t('边缘', 'Edge'), tone: 'edge', link: t('访问网站，或独立托管 API', 'website requests, or the separate managed API'), nodes: [
      { icon: 'cloudfront', title: 'CloudFront', text: t('/stats、/health、/api 和 /t', '/stats, /health, /api and /t') },
      { icon: 'entra', title: 'API Gateway', text: t('独立的 AI 读取入口；验证 Microsoft 令牌', 'Separate AI read entry point; validates Microsoft tokens') },
    ] },
    { label: t('处理', 'Processing'), badge: t('应用', 'App'), tone: 'app', link: t('按访问类型分开处理', 'handled by access type'), nodes: [
      { icon: 'lambda', title: t('仪表板后端', 'Dashboard backend'), text: t('检查网站会话，或受信任的网关令牌、角色和权限，再复用相同查询', 'Checks website session, or trusted gateway token, role and scope, before reusing the same queries') },
      { icon: 'cloudfront', title: t('报告收集器', 'Report collector'), text: t('检查来源和内容；无需登录', 'Checks source and fields; no sign-in needed') },
    ] },
    { label: t('数据', 'Data'), badge: t('私有', 'Private'), tone: 'private', link: t('日志与按需汇总', 'logs and on-demand aggregation'), nodes: [
      { icon: 's3', title: t('S3 日志和公开文件', 'S3 logs and public files'), text: t('私人日志不直接公开', 'Private logs are not exposed directly') },
      { icon: 'athena', title: 'Athena', text: t('只为授权报表查询历史记录', 'Queries history for authorised reports only') },
    ] },
  ],
}));
section(t('公开读取', 'Public reads'), t('无需登录。公开数字每天更新，包含已完成的 UTC 日期，不包含今天的实时流量；私人网站和访客明细不公开。', 'No sign-in needed. Public numbers refresh daily over completed UTC days, not today’s live traffic; private sites and visitor details are excluded.'));
root.append(table([t('接口', 'Endpoint'), t('用途', 'Purpose')], [
  ['/stats/7d.json, /stats/30d.json, /stats/90d.json', t('网站、国家和日期的汇总数字', 'Aggregate figures by site, country and day')],
  ['/health', t('存储、登录设置、请求日志和机器人检查的健康状态', 'Health of storage, sign-in settings, request logging and bot checks')],
]));
section(t('私人报表：网站和 AI 代理', 'Private reports: website and AI agents'), t('浏览器继续使用本站的 Microsoft 登录会话。AI 代理使用 auth.dliu.com 导出的 Microsoft 访问令牌，向单独的托管 API 发起请求；必须拥有 traffic.read 权限和共享 API 用户角色。可读取网站主人看到的全部数据，包括 IP、访客和私人网站，但不能修改数据或启动任务。无需新 API 密钥或自建令牌签发器。', 'Browsers keep using this site’s Microsoft sign-in session. AI agents use a Microsoft access token exported from auth.dliu.com against the separate managed API; traffic.read and the shared API user role are required. They may read all owner-visible data, including IPs, visitors and private sites, but cannot change data or start jobs. No new API key or custom token issuer is used.'));
root.append(table([t('接口', 'Endpoint'), t('用途', 'Purpose')], [
  ['/api/me', t('当前用户和可查询的网站', 'Current user and configured sites')],
  ['/api/overview', t('访问总计、趋势和各网站汇总', 'Visit totals, trends and site summaries')],
  ['/api/list', t('可搜索、分页的请求、页面、IP 和来源列表', 'Searchable, paginated requests, pages, IPs and referrers')],
  ['/api/ip, /api/visitor, /api/page', t('单个 IP、访客或页面的详细报告', 'Details for one IP, visitor or page')],
  ['/api/video-audience', t('每个视频的播放次数、观看时长以及观看页和嵌入来源', 'Plays and watch time per video, split by watch page and embed')],
  ['/api/content', t('收集器的内容报表：文章和视频列表、单个内容详情（留存曲线、阅读漏斗、章节）、受众、浏览路径、时段热图、嵌入网站、播放质量、性能和回访；默认排除已登录用户（signed=hide|include|only）', 'Collector content reports: article and video lists, one item\'s details (retention curve, reading funnel, sections), audience, journeys, time heatmap, embed sites, playback quality, performance and returning visitors; signed-in users left out by default (signed=hide|include|only)')],
  ['/api/content-visitor', t('一个访客在所有网站的内容事件时间线', 'One visitor\'s content-event timeline across sites')],
  ['/api/bot-records, /api/bots, /api/abuse, /api/networks', t('机器人活动、运行状态、信誉检查和网络名称', 'Bot activity, job status, reputation checks and network names')],
]));
section(t('只读边界', 'Read-only boundary'), t('/api/bots/run 只能由已登录的浏览器在本站启动；AI API 不提供此操作。具体托管 API 地址、令牌文件读取方法和每个接口的参数见 /docs/api.md；不要把令牌发送给上报接口。', '/api/bots/run is available only to the signed-in browser on this site; the AI API does not expose it. The actual managed API address, token-file instructions and route parameters are in /docs/api.md; never send tokens to the collection endpoints.'));
section(t('网站和播放器上报', 'Site and player reports'), t('共享页面脚本从 /t/s.js 加载，并向 /t/e 上报；视频播放器向 /t/v 上报。页面脚本的 dlt() 接口把文章阅读、视频播放、点击、性能等内容事件以 JSON 批量发送到 POST /t/events?h=<网站主机名>（text/plain，最多 50 个事件、32 KB）：边缘函数先检查方法、来源和大小，再由收集 Lambda 按每种事件的固定格式逐一校验后保存；无论结果如何都回答 204，被拒绝和丢失的事件只计入运维指标。收集器不提供私人查询权限。视频数据是客户端估算，可能丢失或被篡改，不能用于计费。', 'The shared page script loads from /t/s.js and reports to /t/e; video players report to /t/v. The page script\'s dlt() interface sends content events (article reading, video playback, clicks, performance) as JSON batches to POST /t/events?h=<site host> (text/plain, at most 50 events and 32 KB): an edge function checks the method, origin and size, then a collector Lambda checks every event against that event type\'s fixed format before storing it; the answer is always 204, and rejected or lost events only show in the operational metrics. Collection grants no private query access. Video metrics are client-reported estimates: reports can be lost or altered and must not be used for billing.'));
section(t('选择时间和理解结果', 'Choosing a period and reading results'), t('私人报表可选择预设或自定义时间范围；网站、国家和机器人筛选只在相应报表中适用。视频按会话最早收到的报告归入时间范围，并使用该范围内最新的累计时长；缺失首次报告的开始会单独标为估算。日志投递和查询缓存会让新数据延迟几分钟出现。精确参数、限制和示例见机器可读版本。', 'Private reports accept preset or custom periods; site, country and bot filters apply only to the relevant reports. Video sessions belong to the period of their earliest received report and use the latest cumulative duration in that period; missing first reports are marked as estimated starts. Log delivery and query caching delay fresh data by a few minutes. Exact parameters, limits and examples are in the machine-readable version.'));
const link = document.createElement('a');
link.href = '/docs/api.md';
link.textContent = t('给机器读的技术版本（Markdown）', 'Technical version for machines (Markdown)');
const footer = document.createElement('p');
footer.append(link);
root.append(footer);
