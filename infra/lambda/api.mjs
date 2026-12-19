// Blanket Run on AWS: Lambda handlers behind the HTTP API. Each one is a thin HTTP wrapper around
// the app's own store.js, doing what the matching Express route in server.js does.
//
//   GET  /bundles              -> list     bundles not yet delivered
//   GET  /state                -> state    the full snapshot (same as the local GET /api/state)
//   POST /bundles/{id}/claim   -> claim    {volunteer}  -> {runId}
//   POST /runs/{id}/release    -> release  {volunteer}  (the volunteer returns the bundle to the pool)
//   (CloudFormation)           -> seed     loads the demo data once, after the tables are created
//   ANY  /api/{proxy+}         -> router   every route the app uses (core.js), for the Amplify front end
//   (every 30 minutes)         -> tick     weather check
//
// The claim itself (store.claim) is one DynamoDB transaction whose bundle update carries
// ConditionExpression status = AVAILABLE, the twin of the old SQL
//   UPDATE bundles SET status='CLAIMED' ... WHERE id=? AND status='AVAILABLE'
// so when 50 volunteers press Claim at once exactly one of them gets it.

const json = (statusCode, body) => ({ statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const fail = (statusCode, code, error) => json(statusCode, { code, error }); // same {code, error} shape as server.js

// store.js throws AppError {code, status, message} on purpose; those are answered as they are, like
// server.js does. Anything else is logged and becomes a plain 500.
// (Checked by shape: the bundle is minified, so class names are not kept.)
function fromError(e) {
  if (typeof e?.code === 'string' && Number.isInteger(e?.status)) return fail(e.status, e.code, e.message);
  console.error(e);
  return fail(500, 'SERVER', 'Something went wrong');
}

class BadBody extends Error {}
function readBody(event) {
  if (!event.body) return {};
  try { return JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) ?? {}; }
  catch { throw new BadBody(); }
}

// `getStore` resolves to store.js in Lambda, or to a fake in tests.
export function makeHandlers(getStore) {
  const handle = fn => async event => {
    try { return await fn(await getStore(), event); }
    catch (e) {
      if (e instanceof BadBody) return fail(400, 'BAD_INPUT', 'Send a JSON body like {"volunteer": "Asha"}.');
      return fromError(e);
    }
  };
  // Every change: do it, re-check active runs, answer (server.js's mutate(), minus the live-update broadcast).
  const mutate = fn => handle(async (store, event) => {
    const out = await fn(store, event.pathParameters?.id, readBody(event));
    await store.recheck();
    return json(200, out === undefined ? { ok: true } : out);
  });
  return {
    list: handle(async store => json(200, { bundles: (await store.snapshot()).bundles })),
    state: handle(async store => json(200, await store.snapshot())),
    claim: mutate((store, id, body) => store.claim(id, body.volunteer)),
    release: mutate((store, id, body) => store.release(id, body.volunteer)),
    // CloudFormation custom resource (through the CDK Provider): seed on create, nothing on delete.
    // seedIfEmpty() does nothing when there is data already, so a re-run is harmless.
    seed: async event => {
      const store = await getStore();
      if (event.RequestType !== 'Delete') await store.seedIfEmpty();
      return { PhysicalResourceId: 'blanket-run-demo-data' };
    },
  };
}

// store.js is CommonJS at the repo root; esbuild bundles it (and the AWS SDK) into each function.
// It is loaded on first use, so importing this file in tests needs no AWS.
let store;
const live = makeHandlers(async () => (store ??= await import('../../store.js').then(m => m.default ?? m)));
export const { list, state, claim, release, seed } = live;

// The whole app API, ANY /api/{proxy+}: the same routes as the local Express server (core.js), so the
// front end on Amplify needs nothing else. `getCore` resolves to core.js here, or to a fake in tests.
export function makeRouter(getCore) {
  return async event => {
    let body;
    try { body = readBody(event); }
    catch { return fail(400, 'BAD_INPUT', 'Send a JSON body.'); }
    const method = event.requestContext?.http?.method || event.httpMethod;
    const path = (event.rawPath || event.path || '').replace(/^\/api(?=\/|$)/, '') || '/';
    const out = await (await getCore()).dispatch(method, path, body);
    return json(out.status, out.body);
  };
}
let core;
const getCore = async () => (core ??= await import('../../core.js').then(m => m.default ?? m));
export const router = makeRouter(getCore);
// Every 30 minutes (EventBridge schedule): read tonight's low and flag a cold night.
export const tick = async () => { await (await getCore()).checkWeather(); return { ok: true }; };
