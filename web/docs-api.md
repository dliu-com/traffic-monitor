# Traffic API

Human guide: https://traffic.dliu.com/docs#api.
Shared authentication reference: https://auth.dliu.com/docs/api.md.

There are three separate interfaces:

| Interface | Base | Authentication |
| --- | --- | --- |
| Site/player collection and public statistics | `https://traffic.dliu.com` | Anonymous; collection validates the reporting site |
| Website dashboard | `https://traffic.dliu.com` | Existing Microsoft website session cookie |
| AI-agent read API | `https://j6svfudbwk.execute-api.eu-west-1.amazonaws.com` | Microsoft delegated access token, `traffic.read` and `api.access` |

The managed API is deployed in eu-west-1. Do not send a bearer token to the website,
collectors, a URL query string or any untrusted destination. Website cookies do
not authorize the managed API; bearer headers do not authorize the website.

## Authentication and access

Open https://auth.dliu.com/, sign in with the assigned Microsoft API account and
export a **new** token after the Traffic integration is published. The console
requests `api://<shared-api-resource-guid>/traffic.read`. Previously exported
tokens do not gain this scope. The Admin-only delegated permission requires
administrator consent, and the shared User-only role must have value `api.access`.

Read the shared authentication reference for the exact two-line token file:
`token=` and `expires_at=`. Its normal path is `~/.dliu_token` on macOS/Linux or
`%USERPROFILE%\.dliu_token` on Windows. Parse it as data, never source it as shell
code. Use the real UTC expiry; return to Auth for a new export when it expires.
Never print, commit or paste the token into shell history.

Send `Authorization: Bearer <access-token>` over HTTPS to the managed API only.
API Gateway validates Microsoft's signature, issuer, audience, validity and route
scope. Lambda additionally requires its trusted gateway ID, v2 tenant/audience
claims, subject/user identity, approved shared client, `api.access` and exact
`traffic.read`. No app-only token, API key or custom Auth introspection is supported.

The assigned API operator can read **all owner-visible dashboard data**, including
private sites, IP addresses, visitor IDs, request records, reading estimates,
bot/reputation data and video audience estimates. Assignment is a sensitive
operator grant, not public or per-site sharing. Only predefined read queries are
exposed: no custom SQL, raw bucket download, writes, deletions or job starts.

### Example client

This Python example reads the token file without executing it, rejects malformed or
expired records, and fetches one small report. It never logs the token.

```python
import json
from datetime import datetime, timezone
from pathlib import Path
from urllib.request import Request, urlopen

API_BASE = "https://j6svfudbwk.execute-api.eu-west-1.amazonaws.com"
fields = {}
for line in (Path.home() / ".dliu_token").read_text(encoding="utf-8").splitlines():
    key, separator, value = line.partition("=")
    if not separator or key not in {"token", "expires_at"} or key in fields:
        raise ValueError("Invalid token file")
    fields[key] = value
if set(fields) != {"token", "expires_at"} or not fields["token"]:
    raise ValueError("Incomplete token file")
expiry = datetime.fromisoformat(fields["expires_at"].replace("Z", "+00:00"))
if expiry.tzinfo is None or expiry <= datetime.now(timezone.utc):
    raise ValueError("Export a new token from auth.dliu.com")
request = Request(API_BASE + "/api/overview?range=7d&part=summary",
                  headers={"Authorization": "Bearer " + fields["token"]})
with urlopen(request, timeout=40) as response:
    report = json.load(response)
print(report)
```

HTTP failures raise an error rather than silently producing an empty report.
Do not forward returned private data to another service or publish it.

## Managed read routes

All routes below are `GET` and require the same `traffic.read` scope plus
`api.access` role. They share the website dashboard's query/response implementation.
Query values must be URL-encoded.

| Route | Purpose | Additional parameters / parts |
| --- | --- | --- |
| `/api/me` | Assigned operator identity and configured sites | None; `{user,name,sites}`. Managed `user` is the Microsoft object ID, not an email |
| `/api/networks` | Hosting-network names used by the dashboard | None; `{networks}` |
| `/api/overview` | Totals, chart, sites and site sparklines | `part=summary|timeseries|sites|site_series` |
| `/api/list` | Paged/searchable dashboard tables | Required `list`; see below |
| `/api/ip` | All activity for one IP across sites, bots included | Required `ip`; `part=summary|sites|reputation` |
| `/api/visitor` | All activity for one visitor ID across sites, bots included | Required `visitor`; `part=summary|sites|reading` |
| `/api/page` | Views, sources and reading for one page | Required concrete `site` and `path`; `part=summary|timeseries|sources|reading|reading_buckets|reading_views` |
| `/api/video-audience` | Video plays/watch seconds, by video and watch/embed source | Time filters; returns `{filters,rows}`; at most 1,000 aggregate rows |
| `/api/content` | Collector content reports (articles, videos, page views) | Required `part`. Lists: `videos|articles` (with catalog `title`/`url`). Site-wide: `audience|journeys|entries_exits|heatmap|embeds|qoe|performance|cohorts|returning|searches|clicks`. One item (`ct=video|article` and `id`): `summary|daily|sessions`, plus `retention|actions` for videos and `sections` for articles. Optional `tzo` (minutes east of UTC, heatmap) and `signed=hide|include|only` (browsers in which someone signed in to a dliu.com app; `hide` by default, before and after the sign-in). Returns `{filters,rows}`, at most 500 rows |
| `/api/content-visitor` | Every collector event of one visitor on every site, bots included | Required `visitor` (cookie ID or `ip:<address>`); `part=events|linked|signed` (`linked`: older unsigned IDs upgraded to/from this one; `signed`: this browser's sign-ins by app and the other browsers of the same signed-in user, never the user hash). Ignores `site`, `country`, `bots` and `signed` |
| `/api/bot-records` | Bot-only totals, chart, reasons and sites | `part=summary|timeseries|reasons|sites`; always bots only |
| `/api/bots` | Current bot-classifier status | None; `{status}`; status may be null before any run |
| `/api/abuse` | Existing AbuseIPDB lookup history and stored reputation | Required `part=runs|summary|scores|usage|abusive`; uses last 30 days, not common filters |

For the part-based traffic routes, omitting `part` returns all named parts as
separate arrays: `{filters,summary:[...],timeseries:[...],...}`. Supplying one
part returns `{filters,rows:[...]}`. Prefer `part` to keep each request small.
`/api/abuse` requires a part; its query parts return `{rows}`, while `runs` returns
`{limit,today,waiting,next_run,last_run,runs,days}`. It never calls AbuseIPDB
or starts a lookup; it reads existing results only.

### Content report rules

- Test events are never counted; each event counts once (retried batches are de-duplicated by page view and sequence).
- Cumulative figures (watch/visible seconds, completion, depth, buffering) are a session's maximum, so lost or repeated reports never inflate them.
- A play/read session counts in the period its page view started. Sessions without a start event still count, as `estimated_*`.
- Bots: a page view is a bot when any of its events had a bot or empty user agent or came from an IP the daily bot job flagged that UTC day. Days the job has not processed yet count as people, so recent totals can drop after it runs. `bots=hide` (default), `include` or `only`.
- Visitors: the signed `dl_vid` cookie, else the embed cookie `dl_evid`, else `ip:<address>` (an estimate; `ip_visitors` counts those). Neither is a reliable person.
- Raw counts every session; `capped_*` counts a session only if the same visitor's previous session of the same item started at least 60 minutes earlier.
- Videos include legacy `/t/v` reports as sources `legacy-watch` / `legacy-embed` (visitor by IP, embedding site unknown). `/api/video-audience` is unchanged.
- Titles come from the sites' `content-catalog.json` (published items only, refreshed every 6 hours); rows without a title show the ID.

### Common filters

These apply to overview, list, IP, visitor, page, bot records and video audience:

| Parameter | Values / default |
| --- | --- |
| `site` | Configured key from `/api/me`, or `all` (default) |
| `range` | `24h`, `3d`, `7d` (default), `30d`, `90d` |
| `from`, `to` | Pair of UTC `YYYY-MM-DD` inclusive dates, or UTC `YYYY-MM-DDTHH:MM[:SS]Z` instants with an exclusive end; override `range` |
| `country` | Uppercase two-letter country code, `unknown`, or omitted |
| `bots` | `hide` (default), `include`, `only` |

Date-pair spans may differ by at most 366 days; instant ranges must be positive
and at most 366 days. `24h` is a rolling period; longer presets use UTC calendar
days including today. Returned `filters` contains `site,country,bots,now,startDay,
endDay,since,until,unit`; `now` is epoch milliseconds, `since/until` are SQL-format
UTC strings or null, and `unit` is minute/hour/day.

IP/visitor queries intentionally cover all sites/countries and include bots;
the returned general filters do not override that behavior. The video report
uses **time only**; site/country/bot filters are validated but do not narrow it.
Bot records always use bot-only data. Stored reputation is the latest available
check, not constrained by a traffic range.

### Lists and pagination

`/api/list?list=...` accepts:

| List | What it returns | Required extra parameter |
| --- | --- | --- |
| `ips` | IP activity, location, network, device/user agent, bot reason | None |
| `countries` | Country totals | None |
| `pages` | Page totals | None |
| `referrers` | External referring-host totals | None |
| `requests` | Request time, site, IP, visitor, method, path, status, referrer, UA and bot fields | Optional `ip`, `visitor`, `path`; `pages=only` narrows to page views |
| `page_visitors` | Visitors who viewed a page | `path` |
| `page_ips` | IPs that viewed a page | `path` |
| `related` | Other IPs sharing a visitor cookie with one IP, across sites | `ip` |
| `visitor_ips` | IPs used by one visitor, across sites | `visitor` |
| `visitor_pages` | Pages read by one visitor, across sites | `visitor` |
| `agents` | User-agent totals; use `bots=only` for the Bots page | None |
| `cookies` | Visitor-cookie IDs seen on one IP, across sites | `ip` |

`limit` defaults to 20 and is clamped to 1..100; `offset` defaults to 0 and is
clamped to 0..100000. `q` searches the list's displayed text: at most 100
characters; up to eight whitespace-separated terms, case-insensitive AND.
Allowed search characters are letters, numbers, marks, spaces and
`. _ : / @ ? = & + ~ , # % ( ) -`.

Response: `{filters,offset,limit,total,rows}`. Increase offset by the returned
limit until a short/empty page or the known total is reached. An empty page
returns `total:0` even if a previous page reported a nonzero total; concurrent
log delivery can also change counts between requests.

### Result types and estimates

Athena row objects use column names as keys, and **non-null scalar values are
strings**, including numbers and booleans. Null remains null. Convert numeric
fields explicitly. API envelope metadata uses ordinary JSON numbers/booleans.
Traffic timestamps are UTC ISO strings. Example of a video row's shape (illustrative,
not live data):

```json
{"video_id":"example-video","source":"embed","plays":"2","estimated_plays":"0","watch_seconds":"37","average_watch_seconds":"19"}
```

Video sessions are keyed by video ID plus random playback-session ID. The session
belongs to its earliest observed report in retained history, even when the first
report was lost (`estimated_plays`). Its highest-sequence cumulative report **in
the requested window** supplies watch time. Adjacent date windows do not count
one session twice; continuation time in later windows is not independently
allocated. A wider window can therefore have more seconds than the sum of
separate windows. The player excludes pause, buffering and seeks and counts
real elapsed playback time at any speed. These are lossy, client-reported
estimates, not tamper-proof billing data.

Log delivery normally takes several minutes; queries may reuse results for up
to five minutes. Historical bot records are removed during log compaction;
the older archive contains human traffic only. Page-reading detail arrays are
limited to the latest 100 views; use request lists for paged request history.
This API exposes dashboard views, not an unlimited raw-data export.

### Errors and limits

| HTTP status | Meaning / action |
| --- | --- |
| 400 | Invalid site, period, identifier, path, part, list or search; correct the request |
| 401 | Missing/invalid/expired Microsoft access token or untrusted gateway identity; acquire a valid token |
| 403 | Missing scope/role or unapproved client; check assignment and acquire a new token after consent |
| 404 | Unknown route/method; there is no managed `/api/bots/run` or auth route |
| 429 | Gateway or Lambda throttling; retry read-only calls with bounded exponential backoff |
| 500 | Query/dependency error; bounded retry and report failure, do not treat it as empty data |
| 503/504 | Service unavailable or gateway deadline; bounded retry; select a smaller period/one part |

Lambda errors use `{error:"..."}`; gateway errors may instead use `{message:"..."}`.
The default gateway stage allows 2 requests/s with a burst of 5 (best-effort AWS
throttling). No cross-origin browser access is configured. Athena retains the
existing per-query 1 GB scan cap, and dashboard Lambda concurrency remains 20.

## Upload / collection APIs

Uploads are anonymous telemetry, separate from the agent read API. They need no
Microsoft token. They are handled by a CloudFront Function without a database
write API or Lambda invocation. Existing requests on each site's CloudFront are
also recorded automatically: apps do not need to upload server request logs.

### Optional page-reading script

```html
<script src="https://traffic.dliu.com/t/s.js" async></script>
```

The site must be registered in Traffic; allow that script origin in CSP and
allow `https://traffic.dliu.com` in `connect-src`. The script reports visible
time, scroll, screen, load and error estimates; it does not set cookies.

`POST /t/e` via `sendBeacon(url)` with no body; all fields are query parameters.
The script can fall back to keepalive fetch or an image GET.

| Field | Contract |
| --- | --- |
| `h` | Registered reporting hostname matching HTTPS Origin, or Referer fallback |
| `p` | URL-encoded pathname starting `/`; at most 201 characters and 500 hex UTF-8 characters after encoding |
| `pv` | Stable random page-view ID, 6..16 lowercase letters/digits |
| `n` | Increasing report sequence, 1..999 |
| `t` | Cumulative visible seconds, 0..86400 |
| `s` | Maximum scroll percent, 0..100 |
| `sc` | `widthxheightxDPR-percent` (dimensions 2..5 digits, DPR 2..4 digits), or empty |
| `l` | Load milliseconds, 0..600000, or empty |
| `e` | Cumulative script errors, 0..999 |

The existing `dl_vid` cookie, if present and valid, links page reports to the
visitor; it is not an authentication credential. Invalid optional screen/load
fields are cleared. Latest/max cumulative reading reports deduplicate repeated
updates to one page view.

### Video playback

```text
POST https://traffic.dliu.com/t/v?h=video.dliu.com&v=example-video&sid=<32-lowercase-hex>&n=1&s=0&src=watch
```

No request body. `h` must be `video.dliu.com` and match the video document's
HTTPS Origin/Referer. Third-party embeds report from their video.dliu.com iframe,
not from the parent website. Fields:

| Field | Contract |
| --- | --- |
| `v` | Video ID, 1..80 letters/digits/underscore/hyphen |
| `sid` | Fresh in-memory 32-lowercase-hex session ID for each loaded player |
| `n` | Increasing sequence, 1..999999; first playing report uses 1 |
| `s` | Cumulative integer actual elapsed watch seconds, 0..86400; first report uses 0 |
| `src` | `watch` or `embed`, stable for the loaded player |

Send updates approximately every 15 seconds and flush on pause, ended, hidden
and pagehide. Reuse sid and cumulative counters for lifecycle flushes; do not
add seek distance, paused/buffering time or playback-rate-scaled media seconds.
No visitor or sign-in cookie is read. Use sendBeacon/keepalive transport.

Both collectors return **204 even when validation rejects a report**. That is
not an acknowledgement of storage; GET `/t/v` records nothing. A beacon returning
true means browser queueing only. Reports can be forged outside a browser and
may be lost. Never send credentials or sensitive custom payloads.

## Public reads

`GET https://traffic.dliu.com/stats/7d.json` (also `30d.json`, `90d.json`) needs no
token. Private sites and their contribution to public totals are omitted.
Schema: `{version,range,generated,filters,sites,columns,rows}`; rows are positional
arrays indexed by `columns`, unlike authenticated Athena row objects. Public
files are precomputed daily. `/health` is anonymous and is specified separately
at https://traffic.dliu.com/docs/health.md.
