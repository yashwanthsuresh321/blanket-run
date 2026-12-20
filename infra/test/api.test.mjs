// Tests the Lambda side: how a request becomes core.dispatch(method, path, body, user, query), and how the
// signed-in user is read from the Cognito claims API Gateway passes on. core.js itself is tested by ../../test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRouter, userFrom } from '../lambda/api.mjs';

const event = (method, rawPath, { body, claims, query } = {}) => ({
  rawPath, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  queryStringParameters: query,
  requestContext: { http: { method }, ...(claims ? { authorizer: { jwt: { claims } } } : {}) },
});
function fakeCore() {
  const calls = [];
  return { calls, async dispatch(...a) { calls.push(a); return { status: 200, body: { ok: true } }; } };
}

test('strips /api and passes method, body, user and query to core', async () => {
  const core = fakeCore(), route = makeRouter(async () => core);
  const r = await route(event('POST', '/api/bundles/3/claim', {
    body: { confirm: true }, query: { a: '1' },
    claims: { sub: 'u-1', name: 'Asha', email: 'asha@example.com', 'cognito:groups': '[coordinators]' },
  }));
  assert.equal(r.statusCode, 200);
  assert.deepEqual(core.calls[0], ['POST', '/bundles/3/claim', { confirm: true }, { id: 'u-1', name: 'Asha', coordinator: true }, { a: '1' }]);
});

test('no token means no user (core answers 401 for anything but reading)', async () => {
  const core = fakeCore(), route = makeRouter(async () => core);
  await route(event('GET', '/api/state'));
  assert.equal(core.calls[0][3], null);
});

test('a bad JSON body is a 400 and never reaches core', async () => {
  const core = fakeCore(), route = makeRouter(async () => core);
  const r = await route(event('POST', '/api/bundles', { body: '{nope' }));
  assert.equal(r.statusCode, 400);
  assert.equal(JSON.parse(r.body).code, 'BAD_INPUT');
  assert.equal(core.calls.length, 0);
});

test('groups: flattened string, real list, none', () => {
  const ev = groups => ({ requestContext: { authorizer: { jwt: { claims: { sub: 's', email: 'b@example.com', 'cognito:groups': groups } } } } });
  assert.equal(userFrom(ev('[volunteers coordinators]')).coordinator, true);
  assert.equal(userFrom(ev(['coordinators'])).coordinator, true);
  assert.equal(userFrom(ev(undefined)).coordinator, false);
  assert.equal(userFrom(ev('[admins]')).admin, true);
  assert.equal(userFrom(ev('[coordinators]')).admin, undefined);
  assert.equal(userFrom(ev(undefined)).name, 'b@example.com', 'falls back to the email when there is no name');
  assert.equal(userFrom({ requestContext: {} }), null);
});
