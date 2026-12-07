// CloudFront Function (cloudfront-js-2.0), viewer-request, on the t/* and t/events behaviors of the dashboard
// distribution. (The page script, /t/s.js, is a file in the site bucket with a behavior of its own.)
//   /t/e?...      - a page script report: checked, logged (viewer-request-log-data) and answered with 204
//   POST /t/v?... - an anonymous video audience report, checked and logged the same way
//   POST /t/events?h=<host> - a batch of page script events (JSON). Functions cannot read a body, so this only
//                   checks what it can (method, content type, size, a known site, Origin/Referer on that site)
//                   and passes the request on to the collector Lambda, which validates the body. A request that
//                   fails is answered here with 204 and logged as r.<site or ->.<reason>.
// Nothing else reaches the origin. A report is logged as
//   1.<page view>.<report number>.<site>.<dl_vid or empty>.<seconds visible>.<scroll %>.<screen>.<load ms>.<errors>.<hex of the path>
// A video report is logged as
//   2.<playback session>.<report number>.<video id>.<source>.<cumulative watch seconds>
// using only characters CloudFront leaves alone in log fields; anything that fails a check is not logged.
import cf from 'cloudfront';

// Host name -> site key, from config/sites.json.
var SITES = __SITES__;

function param(request, name) {
  var entry = request.querystring[name];
  if (!entry) return '';
  return entry.multiValue ? entry.multiValue[entry.multiValue.length - 1].value : entry.value;
}

function int(value, max) {
  if (!/^[0-9]{1,9}$/.test(value)) return -1;
  var n = parseInt(value, 10);
  return n <= max ? n : -1;
}

function hex(text) {
  var encoded = encodeURIComponent(text);
  var out = '';
  for (var i = 0; i < encoded.length; i++) {
    if (encoded.charAt(i) === '%') {
      out += encoded.substr(i + 1, 2).toLowerCase();
      i += 2;
    } else {
      out += ('0' + encoded.charCodeAt(i).toString(16)).slice(-2);
    }
  }
  return out;
}

// The page that sent the report must be on the site it names. Browsers always send Origin with the script's
// beacon and fetch reports (Referer with the image fallback), so a report with neither is not from a page.
function fromSite(request, host) {
  var origin = request.headers.origin || request.headers.referer;
  if (!origin) return false;
  var match = /^https:\/\/([^/:]+)/.exec(origin.value);
  return Boolean(match) && match[1].toLowerCase() === host;
}

function report(request) {
  var host = param(request, 'h').toLowerCase();
  var site = Object.prototype.hasOwnProperty.call(SITES, host) ? SITES[host] : null;
  if (!site || !fromSite(request, host)) return null;
  var path;
  try { path = decodeURIComponent(param(request, 'p')); } catch (e) { return null; }
  if (!/^\/[^\u0000-\u001f\u007f]{0,200}$/.test(path)) return null;
  var pv = param(request, 'pv');
  var seq = int(param(request, 'n'), 999);
  var secs = int(param(request, 't'), 86400);
  var scroll = int(param(request, 's'), 100);
  var screen = param(request, 'sc');
  var load = param(request, 'l');
  var errors = int(param(request, 'e'), 999);
  if (!/^[a-z0-9]{6,16}$/.test(pv) || seq < 1 || secs < 0 || scroll < 0 || errors < 0) return null;
  if (!/^[0-9]{2,5}x[0-9]{2,5}x[0-9]{2,4}$/.test(screen)) screen = '';
  if (load !== '' && int(load, 600000) < 0) load = '';
  var cookie = request.cookies.dl_vid;
  var vid = cookie && /^[a-z0-9]{8,40}$/.test(cookie.value) ? cookie.value : '';
  var pathHex = hex(path);
  // Log fields hold 800 bytes; very long non-ASCII paths are not logged.
  if (pathHex.length > 500) return null;
  return ['1', pv, seq, site, vid, secs, scroll, screen, load, errors, pathHex].join('.');
}

function videoReport(request) {
  if (request.method !== 'POST') return null;
  var host = param(request, 'h').toLowerCase();
  if (host !== 'video.dliu.com' || SITES[host] !== 'video' || !fromSite(request, host)) return null;
  var video = param(request, 'v');
  var sid = param(request, 'sid');
  var seq = int(param(request, 'n'), 999999);
  var seconds = int(param(request, 's'), 86400);
  var source = param(request, 'src');
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(video) || !/^[a-f0-9]{32}$/.test(sid)
    || seq < 1 || seconds < 0 || !/^(watch|embed)$/.test(source)) return null;
  return ['2', sid, seq, video, source, seconds].join('.');
}

var MAX_BODY = 32768;

function eventsCheck(request) {
  var host = param(request, 'h').toLowerCase();
  var site = Object.prototype.hasOwnProperty.call(SITES, host) ? SITES[host] : null;
  if (request.method !== 'POST') return [site, 'method'];
  if (!site) return [null, 'site'];
  if (!fromSite(request, host)) return [site, 'origin'];
  var type = request.headers['content-type'];
  if (!type || !/^text\/plain(;|$)/i.test(type.value)) return [site, 'type'];
  var length = request.headers['content-length'];
  if (length && !(int(length.value, MAX_BODY) > 0)) return [site, 'size'];
  return [site, ''];
}

var NO_CONTENT = { statusCode: 204, statusDescription: 'No Content', headers: { 'cache-control': { value: 'no-store' } } };

function handler(event) {
  var request = event.request;
  if (request.uri === '/t/events') {
    var check = eventsCheck(request);
    if (!check[1]) return request;
    cf.logCustomData('r.' + (check[0] || '-') + '.' + check[1]);
    return NO_CONTENT;
  }
  if (request.uri === '/t/e') {
    var line = report(request);
    if (line) cf.logCustomData(line);
    return NO_CONTENT;
  }
  if (request.uri === '/t/v') {
    var videoLine = videoReport(request);
    if (videoLine) cf.logCustomData(videoLine);
    return NO_CONTENT;
  }
  return { statusCode: 404, statusDescription: 'Not Found', headers: { 'cache-control': { value: 'no-store' } } };
}
