'use strict';

// Signed-in browsers: the visitor IDs (dl_vid) of browsers in which someone signed in to a dliu.com app, so the
// private content reports can leave the owner's (and other signed-in users') own views out, before and after the
// sign-in alike (signed=hide, the default). Only a server that has just verified a sign-in records one:
// - the traffic dashboard's own /auth/callback (in-process), and
// - other apps' servers (the Blog's /auth/callback) by invoking the SignedInFunction Lambda directly, which only
//   roles granted lambda:InvokeFunction on it can do (IAM, never a browser).
// A mark is one JSON line under signed/dt=YYYY-MM-DD/ (Glue table signed_visitors): the time, the visitor ID, the app
// and how the ID was supplied. Nothing about the account is sent, stored or logged, so marks cannot be linked to a
// person or to each other beyond the browser itself; dl_vid is shared by every .dliu.com site, so one sign-in leaves
// that browser out on all of them.
const crypto = require('crypto');

const ID = /^[a-z0-9]{8,40}$/;
const APP = /^[a-z0-9-]{1,30}$/;
const PREFIX = 'signed';

/** s: a dl_vid this system signed, l: an older unsigned one, x: anything else (forged or malformed). */
function vidStatus(id, key) {
  if (!ID.test(id || '')) return 'x';
  if (!(id.length === 40 && id[0] === 's')) return 'l';
  const mac = crypto.createHmac('sha256', key).update(id.slice(0, 24)).digest('hex').slice(0, 16);
  return id[1] === '1' && crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(id.slice(24))) ? 's' : 'x';
}

/**
 * Builds the mark (JSON lines) for one verified sign-in, or returns { error }. vid is the browser's dl_vid; prev
 * (optional) its dl_vprev, the unsigned ID it had before the visitor function upgraded it, so views made under that
 * older ID are left out too. An unsigned vid is accepted (a browser whose cookie is upgraded on this very response).
 */
function buildMark({ vid, prev, app }, key, now = Date.now()) {
  if (!key) return { error: 'key' };
  if (typeof app !== 'string' || !APP.test(app)) return { error: 'app' };
  const status = vidStatus(vid, key);
  if (status === 'x') return { error: 'vid' };
  const ids = [[vid, 'vid']];
  if (prev !== undefined && prev !== null && prev !== '') {
    if (vidStatus(prev, key) !== 'l' || prev === vid) return { error: 'prev' };
    ids.push([prev, 'prev']);
  }
  const t = new Date(now).toISOString();
  return { lines: ids.map(([id, via]) => JSON.stringify({ t, vid: id, app, via })), t };
}

function cookie(event, name) {
  for (const part of [...(event.cookies || []), ...String(event.headers?.cookie || '').split(';')]) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

let keyCache = null;
function visitorKey(env = process.env) {
  if (!keyCache || Date.now() - keyCache.at > 10 * 60 * 1000) {
    const { SSMClient, GetParametersCommand } = require('@aws-sdk/client-ssm');
    const promise = new SSMClient({}).send(new GetParametersCommand({ Names: [env.VISITOR_KEY_PARAMETER], WithDecryption: true }))
      .then((r) => (r.Parameters && r.Parameters[0] ? r.Parameters[0].Value : ''))
      .catch((error) => { keyCache = null; throw error; });
    keyCache = { at: Date.now(), promise };
  }
  return keyCache.promise;
}

let s3Put = null;
function defaultPut(key, body, env = process.env) {
  if (!s3Put) {
    const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
    const client = new S3Client({});
    s3Put = (k, b) => client.send(new PutObjectCommand({ Bucket: env.SIGNED_BUCKET, Key: k, Body: b, ContentType: 'application/x-ndjson' }));
  }
  return s3Put(key, body);
}

/** Records a verified sign-in. Never throws: a failure is logged (without IDs) and reported as { ok: false }. */
async function recordSignIn(input, { env = process.env, getKey = () => visitorKey(env), put = (k, b) => defaultPut(k, b, env), now = Date.now() } = {}) {
  try {
    if (!env.VISITOR_KEY_PARAMETER || !env.SIGNED_BUCKET) return { ok: false, error: 'not configured' };
    const mark = buildMark(input, await getKey(), now);
    if (mark.error) {
      console.warn(JSON.stringify({ message: 'signed-in mark refused', reason: mark.error, app: APP.test(input?.app || '') ? input.app : '' }));
      return { ok: false, error: mark.error };
    }
    const key = `${PREFIX}/dt=${mark.t.slice(0, 10)}/${mark.t.replace(/[:.]/g, '')}-${crypto.randomBytes(6).toString('hex')}.json`;
    await put(key, `${mark.lines.join('\n')}\n`);
    console.log(JSON.stringify({ message: 'signed-in mark recorded', app: input.app, ids: mark.lines.length }));
    return { ok: true };
  } catch (error) {
    console.error(JSON.stringify({ message: 'signed-in mark failed', error: error.name }));
    return { ok: false, error: 'failed' };
  }
}

/** The SignedInFunction (direct invoke only): { v: 1, app, vid, prev? } -> { ok, error? }. Any other key is refused. */
async function handler(event) {
  if (!event || typeof event !== 'object' || event.v !== 1) return { ok: false, error: 'version' };
  const extra = Object.keys(event).filter((k) => !['v', 'app', 'vid', 'prev'].includes(k));
  if (extra.length) return { ok: false, error: 'fields' };
  return recordSignIn(event);
}

module.exports = { buildMark, cookie, handler, recordSignIn, vidStatus, PREFIX };
