const crypto = require('crypto');
const signed = require('../lambda/dashboard/signed');
const auth = require('../lambda/dashboard/auth');
const { createHandler } = require('../lambda/dashboard');

const KEY = 'k'.repeat(64);
const TENANT = '11111111-2222-3333-4444-555555555555';
const OID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const NOW = Date.UTC(2026, 11, 13, 20, 0, 0);
// A dl_vid as the visitor function issues it: "s" + key id + 15 random + 7 time, then 16 hex of the HMAC.
const mint = (body = 's1abcdefghijklmno0tpni00') => body + crypto.createHmac('sha256', KEY).update(body).digest('hex').slice(0, 16);
const VID = mint();
const LEGACY = 'mv0azdfx1zuol250n119tqhg';
const input = (extra = {}) => ({ app: 'blog', vid: VID, tid: TENANT, oid: OID, ...extra });

describe('signed-in browser marks', () => {
  test('a verified sign-in records the browser and its pre-upgrade ID with a pseudonymous user hash', () => {
    const mark = signed.buildMark(input({ prev: LEGACY }), KEY, NOW);
    const rows = mark.lines.map((l) => JSON.parse(l));
    expect(rows).toEqual([
      { t: '2026-12-13T20:00:00.000Z', vid: VID, uh: expect.stringMatching(/^[0-9a-f]{32}$/), app: 'blog', via: 'vid' },
      { t: '2026-12-13T20:00:00.000Z', vid: LEGACY, uh: rows[0].uh, app: 'blog', via: 'prev' },
    ]);
    // Neither the account's tenant nor object ID is stored.
    expect(mark.lines.join()).not.toContain(OID);
    expect(mark.lines.join()).not.toContain(TENANT);
  });

  test('the user hash is the same for one person in every app (any case), different for another, and keyed', () => {
    const a = signed.userHash(KEY, TENANT, OID);
    expect(signed.userHash(KEY, TENANT.toUpperCase(), OID.toUpperCase())).toBe(a);
    expect(JSON.parse(signed.buildMark(input({ app: 'traffic' }), KEY, NOW).lines[0]).uh).toBe(a);
    expect(signed.userHash(KEY, TENANT, OID.replace('a', 'b'))).not.toBe(a);
    expect(signed.userHash('other-key', TENANT, OID)).not.toBe(a);
  });

  test('forged, malformed or missing IDs and bad user IDs are refused; an unsigned current ID is accepted', () => {
    expect(signed.buildMark(input({ vid: `${VID.slice(0, 39)}0` }), KEY).error).toBe('vid');
    expect(signed.buildMark(input({ vid: '' }), KEY).error).toBe('vid');
    expect(signed.buildMark(input({ vid: '<script>' }), KEY).error).toBe('vid');
    expect(signed.buildMark(input({ vid: LEGACY }), KEY).lines).toHaveLength(1);
    expect(signed.buildMark(input({ prev: mint('s1zzzzzzzzzzzzzzz0tpni00') }), KEY).error).toBe('prev');
    expect(signed.buildMark(input({ prev: 'BAD' }), KEY).error).toBe('prev');
    expect(signed.buildMark(input({ oid: 'user@example.com' }), KEY).error).toBe('user');
    expect(signed.buildMark(input({ tid: undefined }), KEY).error).toBe('user');
    expect(signed.buildMark(input({ app: 'Blog!' }), KEY).error).toBe('app');
    expect(signed.buildMark(input(), '').error).toBe('key');
  });

  test('the invoked function accepts only the versioned contract and writes one object under signed/dt=', async () => {
    expect(await signed.handler({ ...input() })).toEqual({ ok: false, error: 'version' });
    expect(await signed.handler({ v: 1, ...input(), user: 'x' })).toEqual({ ok: false, error: 'fields' });
    const puts = [];
    const logs = jest.spyOn(console, 'log').mockImplementation(() => {});
    const env = { VISITOR_KEY_PARAMETER: '/k', SIGNED_BUCKET: 'b' };
    const result = await signed.recordSignIn(input({ prev: LEGACY }), { env, getKey: async () => KEY, put: async (k, b) => puts.push([k, b]), now: NOW });
    expect(result).toEqual({ ok: true });
    expect(puts).toHaveLength(1);
    expect(puts[0][0]).toMatch(/^signed\/dt=2026-12-13\/2026-12-13T200000000Z-[0-9a-f]{12}\.json$/);
    expect(puts[0][1].trim().split('\n')).toHaveLength(2);
    // The log line names no visitor, user or hash.
    const logged = logs.mock.calls.map((c) => c.join(' ')).join('\n');
    for (const secret of [VID, LEGACY, OID, TENANT, signed.userHash(KEY, TENANT, OID)]) expect(logged).not.toContain(secret);
    logs.mockRestore();
  });

  test('a storage failure is reported, never thrown, so a sign-in still completes', async () => {
    const errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    const env = { VISITOR_KEY_PARAMETER: '/k', SIGNED_BUCKET: 'b' };
    const result = await signed.recordSignIn(input(), { env, getKey: async () => KEY, put: async () => { throw new Error('denied'); } });
    expect(result).toEqual({ ok: false, error: 'failed' });
    errors.mockRestore();
  });
});

describe('the dashboard sign-in marks its own browser', () => {
  const config = { tenantId: TENANT, clientId: 'c', clientSecret: 's', allowedDomain: 'example.com' };
  const callback = (cookies) => ({ rawPath: '/auth/callback', requestContext: { http: { method: 'GET' } }, queryStringParameters: { code: 'c', state: 's' }, cookies });

  afterEach(() => jest.restoreAllMocks());

  test('after a verified sign-in, with the dl_vid and dl_vprev cookies; the identity never reaches the browser', async () => {
    jest.spyOn(auth, 'finishLogin').mockResolvedValue({ location: '/', cookies: ['a=b'], identity: { tid: TENANT, oid: OID } });
    const marks = [];
    const handler = createHandler({ loadConfig: async () => config, recordSignIn: async (m) => { marks.push(m); return { ok: true }; } });
    const response = await handler(callback([`dl_vid=${VID}`, `dl_vprev=${LEGACY}`, 'other=1']));
    expect(response.statusCode).toBe(302);
    expect(marks).toEqual([{ app: 'traffic', vid: VID, prev: LEGACY, tid: TENANT, oid: OID }]);
    expect(JSON.stringify(response)).not.toContain(OID);
  });

  test('not after a refused sign-in', async () => {
    jest.spyOn(auth, 'finishLogin').mockResolvedValue({ error: 'no', status: 403, cookies: [] });
    const marks = [];
    const handler = createHandler({ loadConfig: async () => config, recordSignIn: async (m) => marks.push(m) });
    expect((await handler(callback([`dl_vid=${VID}`]))).statusCode).toBe(403);
    expect(marks).toEqual([]);
  });
});
