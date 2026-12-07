const fs = require('fs');
const path = require('path');

const logged = [];
const crypto = require('crypto');
const KEY = 'k'.repeat(40);
let kvsKey = null;
const cf = {
  logCustomData: (value) => logged.push(value),
  kvs: () => ({ get: async () => { if (kvsKey === null) throw new Error('missing'); return kvsKey; } }),
};

const source = () => fs.readFileSync(path.join(__dirname, '..', 'functions', 'visitor-id.js'), 'utf8')
  .replace("import cf from 'cloudfront';", '').replace("import crypto from 'crypto';", '');

function loadHandler(domain = 'dliu.com', kvsId = '__KVS_ID__') {
  const code = source().replace('__COOKIE_DOMAIN__', domain).replace("'__KVS_ID__'", `'${kvsId}'`);
  return new Function('cf', 'crypto', `${code}\nreturn handler;`)(cf, crypto);
}

function event(host, cookies = {}) {
  return {
    request: { headers: host ? { host: { value: host } } : {}, cookies },
    response: { statusCode: 200, headers: {}, cookies: {} },
  };
}

describe('visitor-id CloudFront function', () => {
  const handler = loadHandler();

  test('an error leaves the response as it was, never a 503', async () => {
    const broken = new Function('cf', 'crypto', `${source()}\nreturn handler;`)({ logCustomData: () => { throw new Error('log failed'); } }, crypto);
    const e = event('blog.dliu.com', { dl_vid: { value: 'abc123def456' } });
    expect((await broken(e))).toBe(e.response);
    expect((await broken({ request: {}, response: e.response }))).toBe(e.response);
  });

  test('sets a new shared-domain cookie when absent', async () => {
    const response = await handler(event('xiangqi.dliu.com'));
    const cookie = response.cookies.dl_vid;
    expect(cookie.value).toMatch(/^[a-z0-9]{8,40}$/);
    expect(cookie.attributes).toBe('Domain=.dliu.com; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax');
  });

  test('sets the cookie on the apex domain', async () => {
    expect((await handler(event('dliu.com'))).cookies.dl_vid.attributes).toMatch(/^Domain=\.dliu\.com;/);
  });

  test('omits Domain for hosts outside the root domain', async () => {
    const response = await handler(event('d111.cloudfront.net'));
    expect(response.cookies.dl_vid.attributes).not.toMatch(/Domain=/);
    expect((await handler(event('evildliu.com'))).cookies.dl_vid.attributes).not.toMatch(/Domain=/);
  });

  test('leaves an existing valid cookie alone', async () => {
    const response = await handler(event('cyy.dliu.com', { dl_vid: { value: 'abc123def456' } }));
    expect(response.cookies.dl_vid).toBeUndefined();
  });

  test('logs the visitor id for existing and new visitors', async () => {
    logged.length = 0;
    await handler(event('cyy.dliu.com', { dl_vid: { value: 'abc123def456' } }));
    const fresh = (await handler(event('cyy.dliu.com'))).cookies.dl_vid.value;
    await handler(event('cyy.dliu.com', { dl_vid: { value: 'bad value;' } }));
    expect(logged.slice(0, 2)).toEqual(['abc123def456', fresh]);
    expect(logged).toHaveLength(3);
    expect(logged[2]).toMatch(/^[a-z0-9]+$/);
  });

  test('logs the viewer city after the id as hex UTF-8', async () => {
    const withCity = async (value, cookies = { dl_vid: { value: 'abc123def456' } }) => {
      const e = event('cyy.dliu.com', cookies);
      e.request.headers['cloudfront-viewer-city'] = { value };
      logged.length = 0;
      await handler(e);
      return logged[0];
    };
    const hex = (text) => Buffer.from(text, 'utf8').toString('hex');
    expect(await withCity('Dublin')).toBe(`abc123def456.${hex('Dublin')}`);
    expect(await withCity('New York')).toBe(`abc123def456.${hex('New York')}`);
    expect(await withCity('S%C3%A3o Paulo')).toBe(`abc123def456.${hex('São Paulo')}`);
    expect(await withCity('%E4%B8%8A%E6%B5%B7')).toBe(`abc123def456.${hex('上海')}`);
    expect(await withCity("a|b<script>'%")).toBe(`abc123def456.${hex("a|b<script>'%")}`);
    expect(await withCity('x'.repeat(500))).toBe(`abc123def456.${hex('x'.repeat(60))}`);
    expect(await withCity('')).toBe('abc123def456');
    expect(await withCity('Paris', {})).toMatch(new RegExp(`^[a-z0-9]{8,40}\\.${hex('Paris')}$`));
    expect(await withCity('\ud800')).toBe('abc123def456');
  });

  test('logs client hints (model, system version) after the city', async () => {
    const withHints = async (headers) => {
      const e = event('cyy.dliu.com', { dl_vid: { value: 'abc123def456' } });
      Object.assign(e.request.headers, headers);
      logged.length = 0;
      await handler(e);
      return logged[0];
    };
    const hex = (text) => Buffer.from(text, 'utf8').toString('hex');
    const model = (value) => ({ 'sec-ch-ua-model': { value } });
    const version = (value) => ({ 'sec-ch-ua-platform-version': { value } });
    expect(await withHints({ ...model('"SM-G996B"'), ...version('"14.0.0"') })).toBe(`abc123def456_m${hex('SM-G996B')}_v14.0.0`);
    expect(await withHints({ 'cloudfront-viewer-city': { value: 'Dublin' }, ...model('"Pixel 8"') })).toBe(`abc123def456.${hex('Dublin')}_m${hex('Pixel 8')}`);
    expect(await withHints({ ...model('""'), ...version('"15.2.0"') })).toBe('abc123def456_v15.2.0');
    expect(await withHints({ ...model('"a\'b<x>"'), ...version('"1.2.3.4.5"') })).toBe('abc123def456');
    expect(await withHints({ ...model(`"${'x'.repeat(41)}"`), ...version('"abc"') })).toBe('abc123def456');
  });

  test('asks browsers for client hints on HTML responses only', async () => {
    const respond = async (type, headers = {}) => {
      const e = event('cyy.dliu.com', { dl_vid: { value: 'abc123def456' } });
      if (type) e.response.headers['content-type'] = { value: type };
      Object.assign(e.response.headers, headers);
      return (await handler(e)).headers['accept-ch'];
    };
    expect(await respond('text/html; charset=utf-8')).toEqual({ value: 'Sec-CH-UA-Model, Sec-CH-UA-Platform-Version' });
    expect(await respond('application/javascript')).toBeUndefined();
    expect(await respond(null)).toBeUndefined();
    expect(await respond('text/html', { 'accept-ch': { value: 'Sec-CH-UA' } })).toEqual({ value: 'Sec-CH-UA' });
  });

  test('replaces a malformed cookie', async () => {
    const response = await handler(event('cyy.dliu.com', { dl_vid: { value: 'bad value;' } }));
    expect(response.cookies.dl_vid.value).toMatch(/^[a-z0-9]+$/);
  });

  test('generates distinct ids', async () => {
    const ids = new Set(await Promise.all(Array.from({ length: 200 }, async () => ((await handler(event('dliu.com')))).cookies.dl_vid.value)));
    expect(ids.size).toBe(200);
  });

  test('keeps other response cookies', async () => {
    const e = event('blog.dliu.com');
    e.response.cookies = { other: { value: '1' } };
    const response = await handler(e);
    expect(response.cookies.other.value).toBe('1');
    expect(response.cookies.dl_vid).toBeDefined();
  });
});

describe('signed visitor IDs', () => {
  const handler = loadHandler('dliu.com', 'kvs-test');
  const sign = (body) => body + crypto.createHmac('sha256', KEY).update(body).digest('hex').slice(0, 16);
  const valid = sign('s1abcdefghijklmno0abcdef');
  beforeEach(() => { kvsKey = KEY; logged.length = 0; });
  afterAll(() => { kvsKey = null; });

  test('issues a 40-character signed ID the collector can verify', async () => {
    const id = (await handler(event('blog.dliu.com'))).cookies.dl_vid.value;
    expect(id).toMatch(/^s1[a-z0-9]{38}$/);
    expect(sign(id.slice(0, 24))).toBe(id);
  });

  test('keeps a valid signed ID and logs it', async () => {
    const response = await handler(event('blog.dliu.com', { dl_vid: { value: valid } }));
    expect(response.cookies.dl_vid).toBeUndefined();
    expect(logged).toEqual([valid]);
  });

  test('upgrades a legacy ID, links it in dl_vprev and logs _o<old> before the client hints', async () => {
    const e = event('blog.dliu.com', { dl_vid: { value: 'mo5legacy0123456789abcde' } });
    e.request.headers['cloudfront-viewer-city'] = { value: 'Dublin' };
    e.request.headers['sec-ch-ua-platform-version'] = { value: '"14.0.0"' };
    const response = await handler(e);
    const id = response.cookies.dl_vid.value;
    expect(id).toMatch(/^s1/);
    expect(response.cookies.dl_vprev).toEqual({ value: 'mo5legacy0123456789abcde', attributes: 'Domain=.dliu.com; Path=/; Max-Age=7776000; Secure; HttpOnly; SameSite=Lax' });
    expect(logged[0]).toBe(`${id}.${Buffer.from('Dublin').toString('hex')}_omo5legacy0123456789abcde_v14.0.0`);
  });

  test('replaces a forged signed ID without linking it', async () => {
    const forged = `${valid.slice(0, 39)}${valid[39] === '0' ? '1' : '0'}`;
    const response = await handler(event('blog.dliu.com', { dl_vid: { value: forged } }));
    expect(response.cookies.dl_vid.value).not.toBe(forged);
    expect(response.cookies.dl_vprev).toBeUndefined();
    expect(logged[0]).not.toContain('_o');
  });

  test('a cross-site iframe gets a partitioned dl_evid, never dl_vid', async () => {
    const e = event('video.dliu.com');
    e.request.headers['sec-fetch-dest'] = { value: 'iframe' };
    e.request.headers['sec-fetch-site'] = { value: 'cross-site' };
    const response = await handler(e);
    expect(response.cookies.dl_vid).toBeUndefined();
    expect(response.cookies.dl_evid.value).toMatch(/^e1[a-z0-9]{38}$/);
    expect(response.cookies.dl_evid.attributes).toBe('Domain=.dliu.com; Path=/; Max-Age=31536000; Secure; HttpOnly; SameSite=None; Partitioned');
    const again = event('video.dliu.com', { dl_evid: { value: response.cookies.dl_evid.value } });
    again.request.headers = { ...e.request.headers };
    expect((await handler(again)).cookies.dl_evid).toBeUndefined();
  });

  test('a same-site iframe (an embed on another dliu.com site) uses dl_vid', async () => {
    const e = event('video.dliu.com', { dl_vid: { value: valid } });
    e.request.headers['sec-fetch-dest'] = { value: 'iframe' };
    e.request.headers['sec-fetch-site'] = { value: 'same-site' };
    const response = await handler(e);
    expect(response.cookies.dl_evid).toBeUndefined();
    expect(logged).toEqual([valid]);
  });

  test('falls back to unsigned IDs when the key is missing or too short', async () => {
    kvsKey = null;
    expect((await handler(event('blog.dliu.com'))).cookies.dl_vid.value).toMatch(/^[a-z0-9]{24}$/);
    kvsKey = 'short';
    expect((await handler(event('blog.dliu.com', { dl_vid: { value: 'abc123def456' } }))).cookies.dl_vid).toBeUndefined();
  });
});
