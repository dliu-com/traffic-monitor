const { authorize } = require('../lambda/dashboard/api-access');
const { createHandler } = require('../lambda/dashboard');
const ROUTES = require('../lambda/dashboard/api-routes.json');

const environment = {
  API_GATEWAY_ID: 'traffic-gateway',
  API_TENANT_ID: 'test-tenant',
  API_AUDIENCE: 'shared-resource',
  API_CLIENT_ID: 'shared-resource',
  SITES: 'video=video.dliu.com',
};
const event = (path = '/api/me') => ({
  rawPath: path,
  requestContext: {
    apiId: 'traffic-gateway', routeKey: `GET ${path}`, http: { method: 'GET' },
    authorizer: { jwt: {
      scopes: ['traffic.read'],
      claims: {
        ver: '2.0', iss: 'https://login.microsoftonline.com/test-tenant/v2.0', tid: 'test-tenant',
        aud: 'shared-resource', azp: 'shared-resource', oid: 'test-user', sub: 'test-subject',
        roles: '[api.access]', name: 'Test user',
      },
    } },
  },
});
let previous;
beforeEach(() => {
  previous = { ...process.env };
  Object.assign(process.env, environment);
});
afterEach(() => { process.env = previous; });

test.each(['[api.access]', '["api.access"]', ['api.access'], 'api.access'])('accepts the gateway role encoding %j', roles => {
  const request = event();
  request.requestContext.authorizer.jwt.claims.roles = roles;
  expect(authorize(request)).toEqual({ user: 'test-user', name: 'Test user' });
});

test.each([
  ['ver', '1.0', 401], ['tid', 'other-tenant', 401], ['iss', 'https://attacker.example', 401],
  ['aud', 'other-resource', 401], ['azp', 'other-client', 403], ['oid', '', 401],
  ['sub', '', 401], ['roles', '[other-role]', 403], ['roles', '[api.access-other]', 403],
])('rejects an invalid %s claim before querying', async (claim, value, status) => {
  const request = event('/api/overview');
  request.requestContext.authorizer.jwt.claims[claim] = value;
  const runQuery = jest.fn();
  expect((await createHandler({ runQuery })(request)).statusCode).toBe(status);
  expect(runQuery).not.toHaveBeenCalled();
});

test('rejects missing scope, missing authorizer, and another gateway without cookie fallback', async () => {
  const requests = [event(), event(), event()];
  requests[0].requestContext.authorizer.jwt.scopes = ['video.read'];
  delete requests[1].requestContext.authorizer;
  requests[2].requestContext.apiId = 'another-gateway';
  const loadConfig = jest.fn();
  const handler = createHandler({ loadConfig });
  for (const [index, request] of requests.entries()) {
    request.headers = { cookie: '__Host-tm_session=forged', authorization: 'Bearer forged' };
    expect((await handler(request)).statusCode).toBe(index === 0 ? 403 : 401);
  }
  expect(loadConfig).not.toHaveBeenCalled();
});

test('approved agent reads private video data without loading website secrets', async () => {
  const loadConfig = jest.fn();
  const runQuery = jest.fn().mockResolvedValue([{ video_id: 'test-video', plays: '2' }]);
  const request = event('/api/video-audience');
  request.queryStringParameters = { range: '24h' };
  const result = await createHandler({ loadConfig, runQuery })(request);
  expect(result.statusCode).toBe(200);
  expect(JSON.parse(result.body).rows).toEqual([{ video_id: 'test-video', plays: '2' }]);
  expect(loadConfig).not.toHaveBeenCalled();
  expect(runQuery).toHaveBeenCalledTimes(1);
});

test.each(ROUTES)('agent can read the existing dashboard route %s', async path => {
  const request = event(path);
  request.queryStringParameters = { site: 'video', path: '/example', ip: '203.0.113.1', visitor: 'abc012345', list: 'requests', part: path === '/api/content-visitor' ? 'events' : 'summary', ct: 'video', id: 'test-video' };
  const handler = createHandler({
    loadConfig: () => { throw new Error('Website config must not load'); },
    runQuery: async () => [],
    loadHosting: async () => ({}),
    s3: { send: async () => ({ Body: { transformToString: async () => '{"state":"finished"}' } }) },
  });
  expect((await handler(request)).statusCode).toBe(200);
});

test.each(['/api/bots/run', '/auth/login', '/health', '/api/unknown'])('managed API does not expose %s', async path => {
  const runQuery = jest.fn();
  const result = await createHandler({ runQuery })(event(path));
  expect(result.statusCode).toBe(404);
  expect(runQuery).not.toHaveBeenCalled();
});

test('managed API cannot perform writes even on a read route', async () => {
  const request = event('/api/me');
  request.requestContext.http.method = 'POST';
  expect((await createHandler()(request)).statusCode).toBe(404);
});

test('website origin never trusts a bearer header instead of its cookie', async () => {
  const request = { rawPath: '/api/me', headers: { authorization: 'Bearer forged' }, requestContext: { apiId: 'function-url', routeKey: '$default', http: { method: 'GET' } } };
  const config = { clientSecret: 'test-secret' };
  expect((await createHandler({ loadConfig: async () => config })(request)).statusCode).toBe(401);
});

test('every allowed managed route is a documented dashboard read', () => {
  const docs = require('fs').readFileSync(require('path').join(__dirname, '../web/docs-api.md'), 'utf8');
  for (const route of ROUTES) expect(docs).toContain(`\`${route}\``);
  expect(ROUTES).not.toContain('/api/bots/run');
});
