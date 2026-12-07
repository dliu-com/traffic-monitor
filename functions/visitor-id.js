// CloudFront Function (cloudfront-js-2.0), viewer-response.
// Gives each browser a long-lived random visitor ID shared across all subdomains.
// The COOKIE_DOMAIN placeholder is replaced at deploy time with the root domain (e.g. dliu.com).
// The ID is also written to the access log (viewer-response-log-data), so a visitor's first
// request, which has no cookie yet, is counted under the same ID as the rest of their visit.
// When the site forwards CloudFront-Viewer-City (the shared dliu-traffic-geo origin request policy),
// the city is logged too, as "<id>.<hex of the city's UTF-8 bytes>". CloudFront URL-escapes log
// fields, so the value uses only characters it leaves alone.
// HTML responses ask Chromium browsers (Accept-CH) for their device model and system version, which they
// send on later requests; those are logged after the city as "_m<hex of the model>" and "_v<version>".
// Signed IDs: when the key is in the KeyValueStore (make set-visitor-key), new IDs are 40 characters,
//   "s" + key id + 15 random + issue time (base36 seconds, 7) + first 16 hex of HMAC-SHA256(key, those 24),
// so the collector (lambda/collector) can tell an ID this function issued from one a client made up.
// An older unsigned ID (8-39 characters, or 40 not starting with "s") is replaced by a signed one; the old
// value goes into dl_vprev (90 days, for the Blog's reaction migration) and is logged as "_o<old>" after the
// city. Inside a cross-site iframe (an embed on another site) the browser would drop dl_vid (SameSite=Lax), so
// the function sets dl_evid ("e" + the same layout) instead, as a Partitioned SameSite=None cookie.
// Without the key, or if the KeyValueStore read fails, the function issues unsigned IDs as before.
import cf from 'cloudfront';
import crypto from 'crypto';

var COOKIE_NAME = 'dl_vid';
var COOKIE_DOMAIN = '__COOKIE_DOMAIN__';
var MAX_AGE = 31536000;
var ACCEPT_CH = 'Sec-CH-UA-Model, Sec-CH-UA-Platform-Version';
var KVS_ID = '__KVS_ID__';
var KEY_NAME = 'vid-key';
var KEY_ID = '1';
var EMBED_COOKIE = 'dl_evid';
var PREVIOUS_COOKIE = 'dl_vprev';
var PREVIOUS_MAX_AGE = 7776000;
var CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';

function randomChars(n) {
  var out = '';
  for (var i = 0; i < n; i++) out += CHARS.charAt(Math.floor(Math.random() * CHARS.length));
  return out;
}

function randomId() {
  return Date.now().toString(36) + randomChars(16);
}

function mac(key, body) {
  return crypto.createHmac('sha256', key).update(body).digest('hex').slice(0, 16);
}

function signedId(prefix, key) {
  var issued = ('0000000' + Math.floor(Date.now() / 1000).toString(36)).slice(-7);
  var body = prefix + KEY_ID + randomChars(15) + issued;
  return body + mac(key, body);
}

function isSigned(value, prefix) {
  return typeof value === 'string' && value.length === 40 && value.charAt(0) === prefix && /^[a-z0-9]{40}$/.test(value);
}

function validSigned(value, prefix, key) {
  return isSigned(value, prefix) && value.charAt(1) === KEY_ID && mac(key, value.slice(0, 24)) === value.slice(24);
}

async function signingKey() {
  try {
    if (KVS_ID.indexOf('__') === 0) return '';
    var value = await cf.kvs(KVS_ID).get(KEY_NAME);
    return typeof value === 'string' && value.length >= 32 ? value : '';
  } catch (e) {
    return '';
  }
}

// CloudFront percent-encodes non-ASCII characters in the header; decode it, then hex-encode the
// UTF-8 bytes (encodeURIComponent gives %XX for every byte that is not plain ASCII).
function cityHex(request) {
  var header = request.headers['cloudfront-viewer-city'];
  if (!header || !header.value) return '';
  var value = header.value;
  try { value = decodeURIComponent(value); } catch (e) { /* keep the raw value */ }
  var encoded;
  try { encoded = encodeURIComponent(value.slice(0, 60)); } catch (e) { return ''; }
  var hex = '';
  for (var i = 0; i < encoded.length; i++) {
    if (encoded.charAt(i) === '%') {
      hex += encoded.substr(i + 1, 2).toLowerCase();
      i += 2;
    } else {
      hex += ('0' + encoded.charCodeAt(i).toString(16)).slice(-2);
    }
  }
  return hex;
}

// A client hint header's value is a quoted string, e.g. "SM-G996B" or "14.0.0".
function hint(request, name) {
  var header = request.headers[name];
  if (!header || !header.value) return '';
  var value = header.value.trim();
  if (value.charAt(0) === '"' && value.charAt(value.length - 1) === '"') value = value.slice(1, -1);
  return value;
}

function hintsSuffix(request) {
  var suffix = '';
  var model = hint(request, 'sec-ch-ua-model');
  if (/^[A-Za-z0-9 ._()+-]{1,40}$/.test(model)) {
    suffix += '_m';
    for (var i = 0; i < model.length; i++) suffix += ('0' + model.charCodeAt(i).toString(16)).slice(-2);
  }
  var version = hint(request, 'sec-ch-ua-platform-version');
  if (/^[0-9]{1,3}(\.[0-9]{1,3}){0,3}$/.test(version)) suffix += '_v' + version;
  return suffix;
}

function logVisit(id, request, previous) {
  var hex = cityHex(request);
  cf.logCustomData((hex ? id + '.' + hex : id) + (previous ? '_o' + previous : '') + hintsSuffix(request));
}

function askForHints(response) {
  var type = response.headers['content-type'];
  if (type && /^text\/html/i.test(type.value) && !response.headers['accept-ch']) {
    response.headers['accept-ch'] = { value: ACCEPT_CH };
  }
}

// A failing function would turn the site's response into a 503, so any error leaves the response as it was.
async function handler(event) {
  try {
    return await visit(event.request, event.response);
  } catch (e) {
    return event.response;
  }
}

function cookieValue(request, name) {
  var cookie = request.cookies && request.cookies[name];
  return cookie && typeof cookie.value === 'string' ? cookie.value : '';
}

function header(request, name) {
  var h = request.headers[name];
  return h && h.value ? h.value.toLowerCase() : '';
}

function setCookie(response, name, value, attributes) {
  response.cookies = response.cookies || {};
  response.cookies[name] = { value: value, attributes: attributes };
}

async function visit(request, response) {
  askForHints(response);
  var host = request.headers.host ? request.headers.host.value.toLowerCase() : '';
  var shared = host === COOKIE_DOMAIN || host.endsWith('.' + COOKIE_DOMAIN);
  var domain = shared ? 'Domain=.' + COOKIE_DOMAIN + '; ' : '';
  var existing = cookieValue(request, COOKIE_NAME);
  var key = await signingKey();

  if (!key) {
    if (/^[a-z0-9]{8,40}$/.test(existing)) {
      logVisit(existing, request);
      return response;
    }
    var fresh = randomId();
    setCookie(response, COOKIE_NAME, fresh, domain + 'Path=/; Max-Age=' + MAX_AGE + '; Secure; HttpOnly; SameSite=Lax');
    logVisit(fresh, request);
    return response;
  }

  // An embed on another site: a partitioned ID of its own, never the first-party dl_vid.
  if (header(request, 'sec-fetch-dest') === 'iframe' && header(request, 'sec-fetch-site') === 'cross-site') {
    var embed = cookieValue(request, EMBED_COOKIE);
    if (!validSigned(embed, 'e', key)) {
      embed = signedId('e', key);
      setCookie(response, EMBED_COOKIE, embed, domain + 'Path=/; Max-Age=' + MAX_AGE + '; Secure; HttpOnly; SameSite=None; Partitioned');
    }
    logVisit(embed, request);
    return response;
  }

  if (validSigned(existing, 's', key)) {
    logVisit(existing, request);
    return response;
  }
  // A well-formed unsigned ID from before signing is linked to its replacement; a forged or damaged signed one is not.
  var previous = /^[a-z0-9]{8,40}$/.test(existing) && !isSigned(existing, 's') ? existing : '';
  var id = signedId('s', key);
  setCookie(response, COOKIE_NAME, id, domain + 'Path=/; Max-Age=' + MAX_AGE + '; Secure; HttpOnly; SameSite=Lax');
  if (previous) {
    setCookie(response, PREVIOUS_COOKIE, previous, domain + 'Path=/; Max-Age=' + PREVIOUS_MAX_AGE + '; Secure; HttpOnly; SameSite=Lax');
  }
  logVisit(id, request, previous);
  return response;
}
