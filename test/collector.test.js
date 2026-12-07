const crypto = require('crypto');

const KEY = 'k'.repeat(40);
const SECRET = 'origin-secret';

function signed(prefix, key = KEY) {
  const head = `${prefix}1${'a'.repeat(15)}${'0000001'}`;
  return head + crypto.createHmac('sha256', key).update(head).digest('hex').slice(0, 16);
}

// Loads the collector with fake Firehose/S3/SSM clients. `fail` makes Firehose fail.
function load({ fail = false, s3Fail = false, key = KEY } = {}) {
  jest.resetModules();
  const records = [];
  const fallback = [];
  const logs = [];
  jest.doMock('@aws-sdk/client-firehose', () => ({
    FirehoseClient: class { async send(cmd) { if (fail) throw Object.assign(new Error('x'), { name: 'ServiceUnavailable' }); records.push(Buffer.from(cmd.input.Record.Data).toString()); } },
    PutRecordCommand: class { constructor(input) { this.input = input; } },
  }));
  jest.doMock('@aws-sdk/client-s3', () => ({
    S3Client: class { async send(cmd) { if (s3Fail) throw new Error('s3'); fallback.push(cmd.input); } },
    PutObjectCommand: class { constructor(input) { this.input = input; } },
  }), { virtual: false });
  jest.doMock('@aws-sdk/client-ssm', () => ({
    SSMClient: class { async send() { if (!key) throw Object.assign(new Error('nf'), { name: 'ParameterNotFound' }); return { Parameter: { Value: key } }; } },
    GetParameterCommand: class { constructor(input) { this.input = input; } },
  }));
  Object.assign(process.env, {
    SITES: 'blog=blog.dliu.com,video=video.dliu.com', STREAM_NAME: 's', FALLBACK_BUCKET: 'b',
    ORIGIN_SECRET: SECRET, VISITOR_KEY_PARAMETER: '/traffic-monitor/visitor-key',
  });
  jest.spyOn(console, 'log').mockImplementation((line) => logs.push(line));
  jest.spyOn(console, 'error').mockImplementation((line) => logs.push(line));
  const collector = require('../lambda/collector/index.js');
  const metrics = () => logs.filter((l) => l.includes('CloudWatchMetrics')).map((l) => JSON.parse(l));
  const count = (name, reason) => metrics().filter((m) => name in m && (!reason || m.Reason === reason)).reduce((s, m) => s + m[name], 0);
  return { collector, records, fallback, logs, count };
}

const PAGE = { e: 'page', pv: 'abcdefghij', n: 1, path: '/a', ref: '', entry: 1 };
const START = { e: 'v_start', pv: 'abcdefghij', n: 2, ct: 'video', cid: '1234567890', sid: 'abcdefghijklmnop', src: 'watch', org: '', auto: 0, muted: 0, dur: 60, q: '', kbps: 0 };

function call(body, { headers = {}, cookies = [], host = 'blog.dliu.com', method = 'POST' } = {}) {
  return {
    requestContext: { http: { method } },
    queryStringParameters: { h: host },
    headers: {
      'x-dl-origin': SECRET, origin: `https://${host}`, 'user-agent': 'Mozilla/5.0 test',
      'cloudfront-viewer-address': '203.0.113.7:4431', 'cloudfront-viewer-country': 'GB', 'cloudfront-viewer-asn': '64500', ...headers,
    },
    cookies,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    isBase64Encoded: false,
  };
}

afterEach(() => jest.restoreAllMocks());

describe('content collector', () => {
  test('records valid events with the server-side facts and a verified visitor ID', async () => {
    const { collector, records, count } = load();
    const vid = signed('s');
    const res = await collector.handler(call({ v: 1, ev: [PAGE, START] }, { cookies: [`dl_vid=${vid}`, 'other=1'] }));
    expect(res.statusCode).toBe(204);
    expect(records).toHaveLength(1);
    const rows = records[0].trim().split('\n').map((l) => JSON.parse(l));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ site: 'blog', ip: '203.0.113.7', country: 'GB', asn: '64500', vid, vidst: 's', e: 'page', pv: 'abcdefghij', n: 1, test: false });
    expect(JSON.parse(rows[0].d)).toEqual({ path: '/a', ref: '', entry: 1 });
    expect(rows[1]).toMatchObject({ ct: 'video', cid: '1234567890', sid: 'abcdefghijklmnop' });
    expect(count('Accepted')).toBe(2);
  });

  test('works without any cookie (embeds with blocked cookies are still counted)', async () => {
    const { collector, records } = load();
    await collector.handler(call({ v: 1, ev: [START], test: 1 }, { host: 'video.dliu.com' }));
    const row = JSON.parse(records[0]);
    expect(row).toMatchObject({ vid: '', vidst: '', evid: '', site: 'video', test: true });
  });

  test('a forged signed ID is dropped, a legacy unsigned one is kept and marked, IPv6 addresses are kept', async () => {
    const { collector, records } = load();
    const forged = signed('s', 'z'.repeat(40));
    await collector.handler(call({ v: 1, ev: [PAGE] }, { cookies: [`dl_vid=${forged}`, `dl_evid=${signed('e')}`], headers: { 'cloudfront-viewer-address': '2001:db8::1:443' } }));
    await collector.handler(call({ v: 1, ev: [PAGE] }, { cookies: ['dl_vid=legacy12345'] }));
    const [a, b] = records.map((r) => JSON.parse(r));
    expect(a).toMatchObject({ vid: '', vidst: 'x', evidst: 's', ip: '2001:db8::1' });
    expect(b).toMatchObject({ vid: 'legacy12345', vidst: 'l' });
  });

  test('without the CloudFront secret header the answer is 403 and nothing is recorded', async () => {
    const { collector, records } = load();
    expect((await collector.handler(call({ v: 1, ev: [PAGE] }, { headers: { 'x-dl-origin': 'nope' } }))).statusCode).toBe(403);
    const direct = call({ v: 1, ev: [PAGE] });
    delete direct.headers['x-dl-origin'];
    expect((await collector.handler(direct)).statusCode).toBe(403);
    expect(records).toEqual([]);
  });

  test.each([
    ['site', call({ v: 1, ev: [PAGE] }, { host: 'evil.example' })],
    ['origin', call({ v: 1, ev: [PAGE] }, { headers: { origin: 'https://evil.example' } })],
    ['method', call({ v: 1, ev: [PAGE] }, { method: 'GET' })],
    ['size', call('x'.repeat(33000))],
    ['json', call('{not json')],
    ['envelope', call({ v: 2, ev: [PAGE] })],
    ['envelope', call({ v: 1, ev: [PAGE], extra: 1 })],
    ['count', call({ v: 1, ev: Array(51).fill(PAGE) })],
  ])('rejects a malformed request (%s) with a privacy-safe 204 and a metric', async (reason, request) => {
    const { collector, records, count, logs } = load();
    expect((await collector.handler(request)).statusCode).toBe(204);
    expect(records).toEqual([]);
    expect(count('Rejected', reason)).toBeGreaterThan(0);
    expect(logs.join('\n')).not.toContain('203.0.113.7');
  });

  test('drops only the invalid events of a batch, by reason', async () => {
    const { collector, records, count } = load();
    const bad = [
      { ...PAGE, e: 'keystroke' },
      { ...PAGE, pv: 'x' },
      { ...PAGE, path: 'no-slash' },
      { ...PAGE, extra: 'field' },
      { ...START, cid: 'bad id' },
      { ...START, src: 'elsewhere' },
      { ...START, org: 'javascript:alert(1)' },
      { e: 'v_ev', pv: 'abcdefghij', n: 3, ct: 'video', cid: 'v', sid: 'abcdefghijklmnop', k: 'rate', pos: 1, val: '9' },
      { e: 'v_prog', pv: 'abcdefghij', n: 4, ct: 'video', cid: 'v', sid: 'abcdefghijklmnop', w: 1, mp: 1, bs: 5, nb: 12, b: 'ff', cmp: 0, rep: 0 },
      { e: 'click', pv: 'abcdefghij', n: 5, kind: 'out', to: 'https://x.example/a?q=1 2' },
      null,
    ];
    await collector.handler(call({ v: 1, ev: [PAGE, ...bad] }));
    expect(records[0].trim().split('\n')).toHaveLength(1);
    expect(count('Accepted')).toBe(1);
    expect(count('Rejected', 'type')).toBe(1);
    expect(count('Rejected', 'field')).toBe(8);
    expect(count('Rejected', 'envelope')).toBe(1);
    expect(count('Rejected', 'shape')).toBe(1);
  });

  test('a Firehose failure falls back to S3; a total failure is counted as Failed, not hidden', async () => {
    const one = load({ fail: true });
    await one.collector.handler(call({ v: 1, ev: [PAGE] }));
    expect(one.fallback).toHaveLength(1);
    expect(one.fallback[0].Key).toMatch(/^content\/failed\/\d{4}-\d{2}-\d{2}\//);
    expect(one.count('Accepted')).toBe(1);

    const two = load({ fail: true, s3Fail: true });
    expect((await two.collector.handler(call({ v: 1, ev: [PAGE] }))).statusCode).toBe(204);
    expect(two.count('Failed')).toBe(1);
    expect(two.count('Accepted')).toBe(0);
  });

  test('without a signing key yet, signed-looking IDs are kept as unchecked', async () => {
    const { collector, records } = load({ key: '' });
    await collector.handler(call({ v: 1, ev: [PAGE] }, { cookies: [`dl_vid=${signed('s')}`] }));
    expect(JSON.parse(records[0])).toMatchObject({ vidst: 'u' });
  });
});
