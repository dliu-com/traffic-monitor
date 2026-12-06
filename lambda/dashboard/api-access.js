'use strict';

// Same trusted API Gateway claim guard as the other dliu.com managed APIs.
function parseRoles(roles) {
  if (typeof roles === 'string') {
    if (/^\[\s*"/.test(roles)) {
      try { roles = JSON.parse(roles); } catch { return null; }
    } else if (roles.startsWith('[') && roles.endsWith(']')) {
      const inner = roles.slice(1, -1);
      if (!inner) return [];
      roles = inner.split(' ');
      if (roles.some((role) => !role || /["\s]/.test(role))) return null;
    } else if (/^[^\s"[\]]+$/.test(roles)) {
      roles = [roles];
    } else {
      return null;
    }
  }
  return Array.isArray(roles) && roles.every((role) => typeof role === 'string') ? roles : null;
}

function authorize(event) {
  const context = event.requestContext;
  const jwt = context && context.authorizer && context.authorizer.jwt;
  const claims = jwt && jwt.claims;
  const tenant = process.env.API_TENANT_ID;
  const audience = process.env.API_AUDIENCE;
  const client = process.env.API_CLIENT_ID;
  if (!process.env.API_GATEWAY_ID || !context || context.apiId !== process.env.API_GATEWAY_ID ||
      !tenant || !audience || !client || !claims ||
      claims.ver !== '2.0' || claims.iss !== `https://login.microsoftonline.com/${tenant}/v2.0` ||
      claims.tid !== tenant || claims.aud !== audience ||
      typeof claims.oid !== 'string' || !claims.oid || typeof claims.sub !== 'string' || !claims.sub) {
    return { status: 401, error: 'Microsoft access token required' };
  }
  const roles = parseRoles(claims.roles);
  if (claims.azp !== client || !roles || !roles.includes('api.access') ||
      !Array.isArray(jwt.scopes) || !jwt.scopes.includes('traffic.read')) {
    return { status: 403, error: 'Traffic API permission required' };
  }
  return { user: claims.oid, name: typeof claims.name === 'string' ? claims.name : claims.oid };
}

module.exports = { authorize, parseRoles };
