// Blanket Run – data layer on DynamoDB (tables are described in tables.js).
//
// The key line is still one conditional write: a claim flips a bundle from AVAILABLE to CLAIMED with
// ConditionExpression "status = AVAILABLE", so only one caller can win. The claim runs as one transaction
// with two more writes: the volunteer's lock item (at most one active run each) and the run itself.
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, ScanCommand, QueryCommand,
  TransactWriteCommand, BatchWriteCommand } = require('@aws-sdk/lib-dynamodb');
const { unmarshall } = require('@aws-sdk/util-dynamodb');
const { TABLES, tableName } = require('./tables');

const TYPES = ['blankets', 'jackets'];
const region = () => process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'ap-south-1';
let client;
const db = () => client ??= DynamoDBDocumentClient.from(new DynamoDBClient({ region: region() }),
  { marshallOptions: { removeUndefinedValues: true } });
const tbl = name => tableName(name);

// details: extra fields for the client (for example what a shelter needs now), sent next to code and error.
class AppError extends Error {
  constructor(code, status, message, { broadcast = false, details } = {}) {
    super(message); this.code = code; this.status = status; this.broadcast = broadcast; this.details = details;
  }
}
const fail = (code, status, message, opts) => { throw new AppError(code, status, message, opts); };

// ---------- small helpers ----------
const now = () => new Date().toISOString();
const pause = ms => new Promise(r => setTimeout(r, ms));
const cleanName = v => String(v || '').trim().slice(0, 24);
const asId = v => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : null; };

async function get(table, Key) {
  return (await db().send(new GetCommand({ TableName: tbl(table), Key, ConsistentRead: true }))).Item;
}
async function scanAll(table, extra = {}) {
  const items = [];
  let ExclusiveStartKey;
  do {
    const r = await db().send(new ScanCommand({ TableName: tbl(table), ConsistentRead: true, ExclusiveStartKey, ...extra }));
    items.push(...(r.Items || []));
    ExclusiveStartKey = r.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return items;
}
// Ids are counters in the meta table, so bundles and runs keep the short numbers the UI shows (#5).
async function nextId(table) {
  const r = await db().send(new UpdateCommand({
    TableName: tbl('meta'), Key: { pk: `counter:${table}` },
    UpdateExpression: 'ADD #n :one', ExpressionAttributeNames: { '#n': 'n' }, ExpressionAttributeValues: { ':one': 1 },
    ReturnValues: 'UPDATED_NEW',
  }));
  return r.Attributes.n;
}
// Every change writes a note, so the note also moves the revision counter that screens poll (GET /api/rev)
// to know when to reload. No server has to hold open connections.
async function note(kind, msg) {
  const id = await nextId('activity');
  await db().send(new PutCommand({ TableName: tbl('activity'), Item: { feed: 'all', id, ts: now(), kind, msg } }));
  await bump();
}
const bump = () => nextId('rev');
async function rev() {
  const item = await get('meta', { pk: 'counter:rev' });
  return item ? item.n : 0;
}

// The weather reading lives in the meta table, so every Lambda (and the local server) sees the same one.
async function getWeather() {
  const item = await get('meta', { pk: 'weather' });
  return { lowC: null, checkedAt: null, error: null, simulatedLowC: null, ...(item ? item.w : {}) };
}
async function saveWeather(w) {
  await db().send(new PutCommand({ TableName: tbl('meta'), Item: { pk: 'weather', w } }));
}

// Transactions on the same item at the same moment can be cancelled with TransactionConflict;
// those are retried. Condition failures are real answers and are passed to the caller.
const isConflict = e => e.name === 'TransactionConflictException' ||
  (e.name === 'TransactionCanceledException' && (e.CancellationReasons || []).some(r => r.Code === 'TransactionConflict'));
const failedAt = (e, i) => e.name === 'TransactionCanceledException' && e.CancellationReasons?.[i]?.Code === 'ConditionalCheckFailed';
async function transact(TransactItems) {
  for (let attempt = 1; ; attempt++) {
    try { return await db().send(new TransactWriteCommand({ TransactItems })); }
    catch (e) {
      if (isConflict(e) && attempt < 12) { await pause(10 + Math.random() * 30 * attempt); continue; }
      throw e;
    }
  }
}
// The item a failed condition returns may still be in DynamoDB's wire format ({ S: "..." }).
const isWire = o => o && typeof o === 'object' && Object.values(o).every(v =>
  v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 1 && /^(S|N|BOOL|NULL|M|L|SS|NS|BS|B)$/.test(Object.keys(v)[0]));
const plain = item => (isWire(item) ? unmarshall(item) : item);

// ---------- reading the whole picture ----------
// The data is small (a city's drive), so each request reads it whole with strongly consistent scans.
async function loadWorld() {
  const [shelters, runs, bundles] = await Promise.all([
    scanAll('shelters'),
    scanAll('runs', { FilterExpression: '#s = :a', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':a': 'ACTIVE' } }),
    scanAll('bundles'),
  ]);
  shelters.sort((a, b) => a.id - b.id);
  runs.sort((a, b) => a.id - b.id);
  const byId = new Map(bundles.map(b => [b.id, b]));
  for (const r of runs) { const b = byId.get(r.bundleId) || {}; Object.assign(r, { type: b.type, qty: b.qty, point: b.point }); }
  return { shelters, runs, bundles };
}
// with (needV), so at delivery we can tell whether the shelter's need was changed while the volunteer was on the road.
const ver = (shelter, type) => shelter.needs[type].v ?? 0;
const shelterName = (world, id) => (world.shelters.find(s => s.id === id) || {}).name;

// What a shelter still needs after counting what is already on the way (leaving out one run, when re-routing it).
function remaining(world, shelterId, type, exceptRunId = 0) {
  const s = world.shelters.find(x => x.id === shelterId);
  const onTheWay = world.runs.filter(r => r.shelterId === shelterId && r.type === type && r.id !== exceptRunId)
    .reduce((n, r) => n + r.qty, 0);
  return (s ? s.needs[type].qty : 0) - onTheWay;
}
// The shelter with the most remaining need wins; an urgent shelter wins only a tie.
function suggest(world, type, skipShelterId = 0, exceptRunId = 0) {
  let best = null, bestRem = 0;
  for (const s of [...world.shelters].sort((a, b) => b.urgent - a.urgent || a.id - b.id)) {
    if (s.id === skipShelterId) continue;
    const r = remaining(world, s.id, type, exceptRunId);
    if (r > bestRem) { best = s; bestRem = r; }
  }
  return best;
}

async function updateRun(id, UpdateExpression, names = {}, values = {}) {
  try {
    await db().send(new UpdateCommand({
      TableName: tbl('runs'), Key: { id }, UpdateExpression, ConditionExpression: '#st = :active',
      ExpressionAttributeNames: { '#st': 'status', ...names }, ExpressionAttributeValues: { ':active': 'ACTIVE', ...values },
    }));
  } catch (e) { if (e.name !== 'ConditionalCheckFailedException') throw e; } // the run finished in the meantime
}

// After any change, make sure every active run still goes somewhere useful. One recheck at a time.
let recheckQueue = Promise.resolve();
function recheck() {
  const next = recheckQueue.then(doRecheck);
  recheckQueue = next.catch(() => {});
  return next;
}
async function doRecheck() {
  const world = await loadWorld();
  const used = {}; // shelter|type -> qty already counted by earlier runs
  for (const r of world.runs) {
    if (r.shelterId == null) {
      const alt = suggest(world, r.type, 0, r.id);
      if (!alt) continue;
      await updateRun(r.id, 'SET #sh = :sh, needV = :nv REMOVE #al', { '#sh': 'shelterId', '#al': 'alert' }, { ':sh': alt.id, ':nv': ver(alt, r.type) });
      r.shelterId = alt.id; r.alert = undefined;
    }
    const key = r.shelterId + '|' + r.type;
    const shelter = world.shelters.find(s => s.id === r.shelterId);
    const need = shelter ? shelter.needs[r.type].qty : 0;
    const before = used[key] || 0;
    used[key] = before + r.qty;
    if (need - before <= 0) {
      if (!r.alert) {
        const alt = suggest(world, r.type, r.shelterId, r.id);
        r.alert = { from: shelterName(world, r.shelterId), alt: alt ? alt.id : null };
        await updateRun(r.id, 'SET #al = :al', { '#al': 'alert' }, { ':al': r.alert });
        await note('alert', `${r.volunteer} alerted: ${r.alert.from} no longer needs ${r.type}`);
      }
    } else if (r.alert) {
      await updateRun(r.id, 'REMOVE #al', { '#al': 'alert' });
      r.alert = undefined;
    }
  }
}

// The state every screen renders. Field names match what public/index.html has always read.
async function snapshot() {
  const [world, feed] = await Promise.all([loadWorld(), db().send(new QueryCommand({
    TableName: tbl('activity'), KeyConditionExpression: '#f = :all', ExpressionAttributeNames: { '#f': 'feed' },
    ExpressionAttributeValues: { ':all': 'all' }, ScanIndexForward: false, Limit: 25, ConsistentRead: true,
  }))]);
  const delivered = world.bundles.filter(b => b.status === 'DELIVERED');
  return {
    bundles: world.bundles.filter(b => b.status !== 'DELIVERED').sort((a, b) => a.id - b.id)
      .map(b => ({ id: b.id, point: b.point, type: b.type, qty: b.qty, status: b.status, claimed_by: b.claimedBy ?? null })),
    delivered: { q: delivered.reduce((n, b) => n + b.qty, 0), n: delivered.length },
    shelters: world.shelters.map(s => ({
      id: s.id, name: s.name, urgent: !!s.urgent,
      needs: Object.fromEntries(TYPES.map(t => [t, {
        qty: s.needs[t].qty, original: s.needs[t].original, v: s.needs[t].v ?? 0,
        onTheWay: world.runs.filter(r => r.shelterId === s.id && r.type === t).reduce((n, r) => n + r.qty, 0),
      }])),
    })),
    runs: world.runs.map(r => ({
      id: r.id, bundleId: r.bundleId, volunteer: r.volunteer, shelterId: r.shelterId ?? null,
      shelterName: r.shelterId != null ? shelterName(world, r.shelterId) : null, type: r.type, qty: r.qty, point: r.point,
      alert: r.alert ? { ...r.alert, altName: r.alert.alt ? shelterName(world, r.alert.alt) : null } : null,
    })),
    activity: (feed.Items || []).map(a => ({ id: a.id, ts: a.ts.slice(0, 19).replace('T', ' '), kind: a.kind, msg: a.msg })),
  };
}
const shelters = async () => (await scanAll('shelters')).sort((a, b) => a.id - b.id);

// ---------- volunteer actions ----------
async function claim(bundleId, volunteer) {
  const v = cleanName(volunteer), id = asId(bundleId);
  if (!v) fail('BAD_INPUT', 400, 'Enter your name first.');
  if (!id) fail('NOT_FOUND', 404, 'That bundle no longer exists.');
  const runId = await nextId('runs');
  const tooLate = async old => {
    if (!old || !old.status) fail('NOT_FOUND', 404, 'That bundle no longer exists.');
    await note('reject', `${v} tried to claim #${id} but it was already ${old.status.toLowerCase()}${old.claimedBy ? ' by ' + old.claimedBy : ''}`);
    fail('ALREADY_CLAIMED', 409, `Too late. ${old.claimedBy || 'Someone'} claimed it first.`, { broadcast: true });
  };
  try {
    // The lock comes first so "finish your current run" wins over "too late", as it always has.
    await transact([
      { Put: {
        TableName: tbl('meta'), Item: { pk: `volunteer:${v}`, runId },
        ConditionExpression: 'attribute_not_exists(#pk)', ExpressionAttributeNames: { '#pk': 'pk' },
      } },
      { Update: {
        TableName: tbl('bundles'), Key: { id },
        UpdateExpression: 'SET #s = :claimed, claimedBy = :v', ConditionExpression: '#s = :available',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':claimed': 'CLAIMED', ':available': 'AVAILABLE', ':v': v },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      } },
      { Put: { TableName: tbl('runs'), Item: { id: runId, bundleId: id, volunteer: v, status: 'ACTIVE', createdAt: now() } } },
    ]);
  } catch (e) {
    if (failedAt(e, 0)) fail('HAS_ACTIVE_RUN', 409, 'Finish your current run before taking another.');
    if (failedAt(e, 1)) await tooLate(plain(e.CancellationReasons[1].Item));
    if (isConflict(e)) {                // still colliding after every retry: answer from what the bundle says now
      const current = await get('bundles', { id });
      if (!current || current.status !== 'AVAILABLE') await tooLate(current);
      fail('BUSY', 503, 'Many people are claiming at once. Try again.');
    }
    throw e;
  }
  // Won. Pick the destination now that the bundle is ours.
  const world = await loadWorld();
  const bundle = world.bundles.find(b => b.id === id);
  const dest = suggest(world, bundle.type, 0, runId);
  if (dest) await updateRun(runId, 'SET #sh = :sh, needV = :nv', { '#sh': 'shelterId' }, { ':sh': dest.id, ':nv': ver(dest, bundle.type) });
  await note('ok', `${v} claimed #${id} (${bundle.qty} ${bundle.type}) → ${dest ? dest.name : 'no shelter needs this yet'}`);
  return { runId };
}

async function ownRun(runId, volunteer) {
  const id = asId(runId);
  const run = id && await get('runs', { id });
  if (!run || run.status !== 'ACTIVE') fail('NOT_FOUND', 404, 'That run is not active.');
  if (run.volunteer !== cleanName(volunteer)) fail('FORBIDDEN', 403, 'This run belongs to another volunteer.');
  return run;
}
const endRun = (run, status) => ({ Update: {
  TableName: tbl('runs'), Key: { id: run.id },
  UpdateExpression: 'SET #s = :to REMOVE #al', ConditionExpression: '#s = :active',
  ExpressionAttributeNames: { '#s': 'status', '#al': 'alert' }, ExpressionAttributeValues: { ':to': status, ':active': 'ACTIVE' },
} });
const unlock = run => ({ Delete: { TableName: tbl('meta'), Key: { pk: `volunteer:${run.volunteer}` } } });

// confirm: the volunteer has seen that the need shrank and is delivering anyway (they are already there).
async function deliver(runId, volunteer, { confirm = false } = {}) {
  const run = await ownRun(runId, volunteer);
  if (run.shelterId == null) fail('NO_DEST', 409, 'No shelter needs this yet. Return it to the pool or wait.');
  const bundle = await get('bundles', { id: run.bundleId });
  for (let attempt = 1; ; attempt++) {
    const shelter = await get('shelters', { id: run.shelterId });
    const had = shelter.needs[bundle.type].qty, v = ver(shelter, bundle.type);
    // A coordinator changed this need after the run was routed, and the shelter now needs less than the
    // volunteer carries: stop and ask, offering the shelter that needs it most instead.
    if (!confirm && v !== (run.needV ?? 0) && had < bundle.qty) {
      const alt = suggest(await loadWorld(), bundle.type, shelter.id, run.id);
      fail('NEED_CHANGED', 409, had
        ? `${shelter.name} now needs only ${had} ${bundle.type}, not all ${bundle.qty}. The need was changed while you were on the way.`
        : `${shelter.name} no longer needs ${bundle.type}. The need was changed while you were on the way.`,
        { details: { shelter: shelter.name, needNow: had, carrying: bundle.qty, type: bundle.type, altId: alt ? alt.id : null, altName: alt ? alt.name : null } });
    }
    try {
      await transact([
        // Needs only go down to 0. The condition is the version we just checked: a coordinator edit made in
        // between fails it, and we read and check again.
        { Update: {
          TableName: tbl('shelters'), Key: { id: shelter.id },
          UpdateExpression: 'SET #n.#t.#q = :left',
          ConditionExpression: '#n.#t.#q = :had AND (attribute_not_exists(#n.#t.#v) OR #n.#t.#v = :v)',
          ExpressionAttributeNames: { '#n': 'needs', '#t': bundle.type, '#q': 'qty', '#v': 'v' },
          ExpressionAttributeValues: { ':left': Math.max(0, had - bundle.qty), ':had': had, ':v': v },
        } },
        { Update: {
          TableName: tbl('bundles'), Key: { id: bundle.id }, UpdateExpression: 'SET #s = :d',
          ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':d': 'DELIVERED' },
        } },
        endRun(run, 'DONE'),
        unlock(run),
      ]);
      const extra = bundle.qty - had > 0 ? ` (${bundle.qty - had} more than it needed)` : '';
      await note('ok', `${run.volunteer} delivered ${bundle.qty} ${bundle.type} to ${shelter.name}${extra}`);
      return;
    } catch (e) {
      if (failedAt(e, 2)) fail('NOT_FOUND', 404, 'That run is not active.');
      if (failedAt(e, 0) && attempt < 5) continue;
      throw e;
    }
  }
}

async function reroute(runId, volunteer) {
  const run = await ownRun(runId, volunteer);
  const world = await loadWorld();
  const type = (world.bundles.find(b => b.id === run.bundleId) || {}).type;
  const alt = suggest(world, type, run.shelterId ?? 0, run.id);
  if (!alt) fail('NO_ALT', 409, 'No other shelter needs this right now.');
  await updateRun(run.id, 'SET #sh = :sh, needV = :nv REMOVE #al', { '#sh': 'shelterId', '#al': 'alert' }, { ':sh': alt.id, ':nv': ver(alt, type) });
  await note('info', `${run.volunteer} re-routed to ${alt.name}`);
}

async function release(runId, volunteer) {
  const run = await ownRun(runId, volunteer);
  try {
    await transact([
      endRun(run, 'CANCELLED'),
      { Update: {
        TableName: tbl('bundles'), Key: { id: run.bundleId }, UpdateExpression: 'SET #s = :a REMOVE claimedBy',
        ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':a': 'AVAILABLE' },
      } },
      unlock(run),
    ]);
  } catch (e) {
    if (failedAt(e, 0)) fail('NOT_FOUND', 404, 'That run is not active.');
    throw e;
  }
  await note('info', `${run.volunteer} returned bundle #${run.bundleId} to the pool`);
}

// ---------- coordinator actions ----------
async function addBundle({ point, type, qty }) {
  const place = String(point || '').trim().slice(0, 40), n = parseInt(qty, 10);
  if (!place || !TYPES.includes(type) || !(n > 0 && n <= 500)) fail('BAD_INPUT', 400, 'Give a place, a type and a quantity from 1 to 500.');
  const id = await nextId('bundles');
  await db().send(new PutCommand({ TableName: tbl('bundles'), Item: { id, point: place, type, qty: n, status: 'AVAILABLE', createdAt: now() } }));
  await note('info', `New bundle #${id}: ${n} ${type} at ${place}`);
  return { id };
}

async function setNeed(shelterId, type, qty) {
  const n = parseInt(qty, 10), id = asId(shelterId);
  if (!TYPES.includes(type) || !(n >= 0 && n <= 1000)) fail('BAD_INPUT', 400, 'Pick a type and a quantity of 0 or more.');
  const s = id && await get('shelters', { id });
  if (!s) fail('NOT_FOUND', 404, 'No such shelter.');
  await db().send(new UpdateCommand({
    // Every coordinator edit moves the need's version, so runs routed before it can tell at delivery.
    TableName: tbl('shelters'), Key: { id },
    UpdateExpression: 'SET #n.#t.#q = :q, #n.#t.#o = :o, #n.#t.#v = if_not_exists(#n.#t.#v, :zero) + :one',
    ExpressionAttributeNames: { '#n': 'needs', '#t': type, '#q': 'qty', '#o': 'original', '#v': 'v' },
    ExpressionAttributeValues: { ':q': n, ':o': Math.max(s.needs[type].original, n), ':zero': 0, ':one': 1 },
  }));
  await note('info', `Coordinator set ${s.name} ${type} need to ${n}`);
}

async function addShelter({ name, blankets, jackets, urgent }) {
  const label = String(name || '').trim().slice(0, 40);
  if (!label) fail('BAD_INPUT', 400, 'Give the shelter a name.');
  const b = Math.max(0, parseInt(blankets, 10) || 0), j = Math.max(0, parseInt(jackets, 10) || 0);
  const id = await nextId('shelters');
  await db().send(new PutCommand({ TableName: tbl('shelters'), Item: {
    id, name: label, urgent: !!urgent, needs: { blankets: { qty: b, original: b }, jackets: { qty: j, original: j } },
  } }));
  await note('info', `Shelter added: ${label}`);
  return { id };
}

// ---------- demo data ----------
const SEED_SHELTERS = [['Night Shelter', true, 20, 5], ['Rain Basera', false, 10, 12], ["Children's Home", false, 0, 10]];
const SEED_BUNDLES = [['School Gate', 'blankets', 15], ['School Gate', 'jackets', 6], ['Shiv Mandir', 'blankets', 8],
  ['Shiv Mandir', 'jackets', 10], ['Corner Kirana', 'blankets', 12]];

async function seed() {
  const put = (table, Item) => db().send(new PutCommand({ TableName: tbl(table), Item }));
  await Promise.all([
    ...SEED_SHELTERS.map(([name, urgent, b, j], i) => put('shelters', {
      id: i + 1, name, urgent, needs: { blankets: { qty: b, original: b }, jackets: { qty: j, original: j } },
    })),
    ...SEED_BUNDLES.map(([point, type, qty], i) => put('bundles', { id: i + 1, point, type, qty, status: 'AVAILABLE', createdAt: now() })),
    put('meta', { pk: 'counter:shelters', n: SEED_SHELTERS.length }),
    put('meta', { pk: 'counter:bundles', n: SEED_BUNDLES.length }),
  ]);
  await note('info', 'Demo data loaded');
}
async function seedIfEmpty() {
  const r = await db().send(new ScanCommand({ TableName: tbl('shelters'), Limit: 1, ConsistentRead: true }));
  if (!(r.Items || []).length) await seed();
}
// Empties every table, then loads the demo data again.
async function reset() {
  for (const [table, { partitionKey: pk, sortKey: sk }] of Object.entries(TABLES)) {
    const names = { '#p': pk.name, ...(sk ? { '#k': sk.name } : {}) };
    const keys = (await scanAll(table, { ProjectionExpression: sk ? '#p, #k' : '#p', ExpressionAttributeNames: names }))
      .map(it => ({ [pk.name]: it[pk.name], ...(sk ? { [sk.name]: it[sk.name] } : {}) }));
    for (let i = 0; i < keys.length; i += 25) {
      let RequestItems = { [tbl(table)]: keys.slice(i, i + 25).map(Key => ({ DeleteRequest: { Key } })) };
      while (Object.keys(RequestItems).length) {
        const r = await db().send(new BatchWriteCommand({ RequestItems }));
        RequestItems = r.UnprocessedItems || {};
        if (Object.keys(RequestItems).length) await pause(200);
      }
    }
  }
  await seed();
}

module.exports = {
  AppError, TYPES, region, note, rev, getWeather, saveWeather, snapshot, shelters, recheck, seedIfEmpty, reset,
  claim, deliver, reroute, release, addBundle, setNeed, addShelter,
  suggest, remaining, // exported for tests of the routing rule
};
