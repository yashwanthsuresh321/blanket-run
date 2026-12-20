// Blanket Run on AWS: the Lambda handlers. The app's whole API lives in ../../core.js (the same code the local
// Express server runs); this file connects it to API Gateway, the schedule and CloudFormation.
//
//   GET  /api/state, /api/rev     -> router  open to everyone (reading)
//   ANY  /api/{proxy+}            -> router  signed in: API Gateway checks the Cognito token first; core.js then
//                                            checks the role (coordinators group) for coordinator routes
//   (every 5 minutes)             -> tick    release expired claims, refresh the forecast every 30 minutes
//   (CloudFormation)              -> seed    loads the demo data once, after the tables are created
//
// The claim itself (store.claim) is one DynamoDB transaction whose bundle update carries
// ConditionExpression status = AVAILABLE, so when 50 volunteers press Claim at once exactly one gets it.

const json = (statusCode, body) => ({ statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

class BadBody extends Error {}
function readBody(event) {
  if (!event.body) return {};
  try { return JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) ?? {}; }
  catch { throw new BadBody(); }
}

// The person behind a request, from the Cognito ID token API Gateway has already verified.
// Groups arrive as "[coordinators other]" (HTTP API flattens the list), or as a real list.
export function userFrom(event) {
  const c = event.requestContext?.authorizer?.jwt?.claims;
  if (!c || !c.sub) return null;
  const raw = c['cognito:groups'];
  const groups = Array.isArray(raw) ? raw : String(raw || '').replace(/^\[|\]$/g, '').split(/[\s,]+/).filter(Boolean);
  const user = { id: c.sub, name: String(c.name || c.email || 'Volunteer').slice(0, 24), coordinator: groups.includes('coordinators') };
  if (groups.includes('admins')) user.admin = true;
  return user;
}

// `getCore` resolves to core.js here, or to a fake in tests.
export function makeRouter(getCore) {
  return async event => {
    let body;
    try { body = readBody(event); }
    catch (e) { if (e instanceof BadBody) return json(400, { code: 'BAD_INPUT', error: 'Send a JSON body.' }); throw e; }
    const method = event.requestContext?.http?.method || event.httpMethod;
    const path = (event.rawPath || event.path || '').replace(/^\/api(?=\/|$)/, '') || '/';
    const out = await (await getCore()).dispatch(method, path, body, userFrom(event), event.queryStringParameters || {});
    return json(out.status, out.body);
  };
}

// core.js (and store.js, and the AWS SDK) are bundled by esbuild and loaded on first use, so importing this
// file in tests needs no AWS.
let core, store;
const getCore = async () => (core ??= await import('../../core.js').then(m => m.default ?? m));
export const router = makeRouter(getCore);
export const tick = async () => (await getCore()).tick();
// CloudFormation custom resource (through the CDK Provider): seed on create, nothing on delete.
// seedIfEmpty() does nothing when there is data already, so a re-run is harmless.
export const seed = async event => {
  store ??= await import('../../store.js').then(m => m.default ?? m);
  if (event.RequestType !== 'Delete') await store.seedIfEmpty();
  return { PhysicalResourceId: 'blanket-run-demo-data' };
};
