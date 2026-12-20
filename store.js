// Blanket Run – data layer on DynamoDB (tables are described in tables.js).
//
// The key line is still one conditional write: a claim flips a bundle from AVAILABLE to CLAIMED with
// ConditionExpression "status = AVAILABLE", so only one caller can win. The claim runs as one transaction
// with two more writes: the volunteer's lock item (at most one active run each) and the run itself.
//
// "Who" is a person: { name, id }. On AWS the id is the volunteer's Cognito user (sub), so a claim belongs to a
// signed-in account; locally (npm start, tests) it is just the typed name, as before.
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, ScanCommand, QueryCommand,
  TransactWriteCommand, BatchWriteCommand } = require('@aws-sdk/lib-dynamodb');
const { unmarshall } = require('@aws-sdk/util-dynamodb');
const { TABLES, tableName } = require('./tables');

const TYPES = ['blankets', 'jackets'];
// A claimed bundle goes back to the pool if it is not delivered within this many minutes.
const CLAIM_MINUTES = () => Number(process.env.CLAIM_MINUTES || 45);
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
// A person from a name (local) or { name, id } (signed in).
const person = who => (who && typeof who === 'object')
  ? { name: cleanName(who.name), id: who.id ? String(who.id) : null }
  : { name: cleanName(who), id: null };
const lockKey = p => `volunteer:${p.id || p.name}`;
const validLatLon = (lat, lon) => Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;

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

// ---------- activity feed and audit trail ----------
// Every change writes one entry. msg is the sentence people read; audit holds who did what to which bundle,
// run or shelter, for the coordinator's history (GET /api/audit). The entry also moves the revision counter
// that screens poll (GET /api/rev) to know when to reload, so no server has to hold open connections.
async function note(kind, msg, audit = {}) {
  const id = await nextId('activity');
  await db().send(new PutCommand({ TableName: tbl('activity'), Item: { feed: 'all', id, ts: now(), kind, msg, ...audit } }));
  await bump();
}
const bump = () => nextId('rev');
async function rev() {
  const item = await get('meta', { pk: 'counter:rev' });
  return item ? item.n : 0;
}
const by = p => ({ actor: p.name, actorId: p.id || undefined });

// The full history, newest first, a page at a time (before: the oldest id already shown).
async function audit({ before, limit = 100 } = {}) {
  const n = Math.min(500, Math.max(1, parseInt(limit, 10) || 100)), b = asId(before);
  const r = await db().send(new QueryCommand({
    TableName: tbl('activity'), ScanIndexForward: false, Limit: n, ConsistentRead: true,
    KeyConditionExpression: b ? '#f = :all AND #id < :b' : '#f = :all',
    ExpressionAttributeNames: { '#f': 'feed', ...(b ? { '#id': 'id' } : {}) },
    ExpressionAttributeValues: { ':all': 'all', ...(b ? { ':b': b } : {}) },
  }));
  const items = (r.Items || []).map(a => ({
    id: a.id, ts: a.ts, kind: a.kind, action: a.action || null, actor: a.actor || null, actorId: a.actorId || null,
    bundleId: a.bundleId ?? null, runId: a.runId ?? null, shelterId: a.shelterId ?? null,
    from: a.from ?? null, to: a.to ?? null, msg: a.msg,
  }));
  return { items, more: !!r.LastEvaluatedKey };
}

// The weather reading lives in the meta table, so every Lambda (and the local server) sees the same one.
async function getWeather() {
  const item = await get('meta', { pk: 'weather' });
  return { lowC: null, checkedAt: null, error: null, simulatedLowC: null, ...(item ? item.w : {}) };
}
async function saveWeather(w) {
  await db().send(new PutCommand({ TableName: tbl('meta'), Item: { pk: 'weather', w } }));
}

// Where each collection point is, by name, so a later donation at the same place lands on the same spot.
async function placeOf(point) {
  const item = await get('meta', { pk: `point:${point}` });
  return item ? { lat: item.lat, lon: item.lon } : null;
}
const savePlace = (point, lat, lon) => db().send(new PutCommand({ TableName: tbl('meta'), Item: { pk: `point:${point}`, lat, lon } }));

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
// Each need has a version, v, that only a coordinator's edit moves. A run remembers the version it was routed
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
  await expireRuns();              // expired runs are released first, so the read below no longer has them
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
        await note('alert', `${r.volunteer} alerted: ${r.alert.from} no longer needs ${r.type}`,
          { action: 'alert', actor: r.volunteer, actorId: r.volunteerId, runId: r.id, bundleId: r.bundleId, shelterId: r.shelterId });
      }
    } else if (r.alert) {
      await updateRun(r.id, 'REMOVE #al', { '#al': 'alert' });
      r.alert = undefined;
    }
  }
}

// ---------- claims that expire ----------
// A claim not delivered in time is released: the run ends as EXPIRED, the bundle goes back to the pool and the
// volunteer's lock is removed, in one transaction that only goes through while the run is still active.
// Runs on every change (recheck) and every few minutes on a schedule. at: a time in ms, for tests.
async function expireRuns(at = Date.now()) {
  const due = (await scanAll('runs', {
    FilterExpression: '#s = :a AND expiresAt < :t', ExpressionAttributeNames: { '#s': 'status' },
    ExpressionAttributeValues: { ':a': 'ACTIVE', ':t': new Date(at).toISOString() },
  }));
  let n = 0;
  for (const run of due) {
    try {
      await transact([endRun(run, 'EXPIRED'), backToPool(run), unlock(run)]);
    } catch (e) { if (failedAt(e, 0)) continue; throw e; }   // delivered or returned in the meantime
    n++;
    await refold(run.bundleId);
    await note('alert', `${run.volunteer}'s claim on bundle #${run.bundleId} expired after ${run.minutes || CLAIM_MINUTES()} minutes. It is back in the pool.`,
      { action: 'expire', actor: run.volunteer, actorId: run.volunteerId, runId: run.id, bundleId: run.bundleId, shelterId: run.shelterId });
  }
  return n;
}

// The state every screen renders. Field names match what public/index.html has always read.
async function snapshot() {
  const [world, feed] = await Promise.all([loadWorld(), db().send(new QueryCommand({
    TableName: tbl('activity'), KeyConditionExpression: '#f = :all', ExpressionAttributeNames: { '#f': 'feed' },
    ExpressionAttributeValues: { ':all': 'all' }, ScanIndexForward: false, Limit: 25, ConsistentRead: true,
  }))]);
  const delivered = world.bundles.filter(b => b.status === 'DELIVERED');
  const loc = o => (validLatLon(o.lat, o.lon) ? { lat: o.lat, lon: o.lon } : { lat: null, lon: null });
  return {
    bundles: world.bundles.filter(b => b.status === 'AVAILABLE' || b.status === 'CLAIMED').sort((a, b) => a.id - b.id)
      .map(b => ({ id: b.id, point: b.point, type: b.type, qty: b.qty, status: b.status,
        claimed_by: b.claimedBy ?? null, claimedById: b.claimedById ?? null, ...loc(b) })),
    delivered: { q: delivered.reduce((n, b) => n + b.qty, 0), n: delivered.length },
    shelters: world.shelters.map(s => ({
      id: s.id, name: s.name, urgent: !!s.urgent, ...loc(s),
      needs: Object.fromEntries(TYPES.map(t => [t, {
        qty: s.needs[t].qty, original: s.needs[t].original, v: s.needs[t].v ?? 0,
        onTheWay: world.runs.filter(r => r.shelterId === s.id && r.type === t).reduce((n, r) => n + r.qty, 0),
      }])),
    })),
    runs: world.runs.map(r => ({
      id: r.id, bundleId: r.bundleId, volunteer: r.volunteer, volunteerId: r.volunteerId ?? null, shelterId: r.shelterId ?? null,
      shelterName: r.shelterId != null ? shelterName(world, r.shelterId) : null, type: r.type, qty: r.qty, point: r.point,
      createdAt: r.createdAt, expiresAt: r.expiresAt ?? null,
      alert: r.alert ? { ...r.alert, altName: r.alert.alt ? shelterName(world, r.alert.alt) : null } : null,
    })),
    activity: (feed.Items || []).map(a => ({ id: a.id, ts: a.ts.slice(0, 19).replace('T', ' '), kind: a.kind, msg: a.msg })),
    claimMinutes: CLAIM_MINUTES(),
  };
}
const shelters = async () => (await scanAll('shelters')).sort((a, b) => a.id - b.id);

// ---------- stock at a collection point ----------
// A collection point holds one stock line per type: what is waiting there. A new donation adds to it; a volunteer
// takes part of it (or all of it) as their own bundle; a returned or expired bundle goes back into it.
// consolidate() folds every waiting line of one place and type into the oldest one. Each fold is a transaction
// conditioned on the line still waiting with the quantity we read, so a claim made at the same moment wins and
// the fold is tried again on the next change.
async function consolidate(point, type) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const lines = (await scanAll('bundles', {
      FilterExpression: '#s = :a AND point = :p AND #t = :t',
      ExpressionAttributeNames: { '#s': 'status', '#t': 'type' }, ExpressionAttributeValues: { ':a': 'AVAILABLE', ':p': point, ':t': type },
    })).sort((a, b) => a.id - b.id);
    if (lines.length < 2) return lines[0] || null;
    const [keep, ...rest] = lines.slice(0, 20);
    const add = rest.reduce((n, b) => n + b.qty, 0);
    const cond = b => ({ ConditionExpression: '#s = :a AND qty = :q', ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':a': 'AVAILABLE', ':q': b.qty } });
    try {
      await transact([
        { Update: { TableName: tbl('bundles'), Key: { id: keep.id }, UpdateExpression: 'SET qty = :n', ...cond(keep),
          ExpressionAttributeValues: { ':a': 'AVAILABLE', ':q': keep.qty, ':n': keep.qty + add } } },
        ...rest.map(b => ({ Update: { TableName: tbl('bundles'), Key: { id: b.id }, UpdateExpression: 'SET #s = :m, mergedInto = :k',
          ...cond(b), ExpressionAttributeValues: { ':a': 'AVAILABLE', ':q': b.qty, ':m': 'MERGED', ':k': keep.id } } })),
      ]);
    } catch (e) {
      if (e.name === 'TransactionCanceledException' || isConflict(e)) { await pause(40 + Math.random() * 80); continue; }
      throw e;
    }
  }
  return null;
}
async function consolidateAll() {
  const lines = await scanAll('bundles', { FilterExpression: '#s = :a', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':a': 'AVAILABLE' } });
  const keys = [...new Set(lines.map(b => b.point + '\u0000' + b.type))];
  for (const k of keys) { const [p, t] = k.split('\u0000'); await consolidate(p, t); }
}

// ---------- volunteer actions ----------
// qty: how many to take from the stock line (the page offers what the neediest shelter still needs). Left out: all
// of it. A qty larger than what is left fails as "too late". all: true takes the whole line or nothing (conflict demo).
async function claim(bundleId, who, { qty, all = false } = {}) {
  const p = person(who), v = p.name, id = asId(bundleId);
  if (!v) fail('BAD_INPUT', 400, 'Enter your name first.');
  if (!id) fail('NOT_FOUND', 404, 'That bundle no longer exists.');
  const want = qty == null || qty === '' ? null : parseInt(qty, 10);
  if (want !== null && !(want > 0)) fail('BAD_INPUT', 400, 'Take at least one.');
  const runId = await nextId('runs');
  const minutes = CLAIM_MINUTES(), expiresAt = new Date(Date.now() + minutes * 60000).toISOString();
  const tooLate = async old => {
    if (!old || !old.status) fail('NOT_FOUND', 404, 'That bundle no longer exists.');
    await note('reject', `${v} tried to claim #${id} but it was already ${old.status.toLowerCase()}${old.claimedBy ? ' by ' + old.claimedBy : ''}`,
      { action: 'claim-rejected', ...by(p), bundleId: id });
    fail('ALREADY_CLAIMED', 409, `Too late. ${old.claimedBy || 'Someone'} claimed it first.`, { broadcast: true });
  };
  let taken = id;     // the bundle the run carries: the line itself, or a new bundle split off it
  for (let attempt = 1; ; attempt++) {
    const line = await get('bundles', { id });
    if (!line || line.status !== 'AVAILABLE') {
      if (line && line.status === 'MERGED') fail('ALREADY_CLAIMED', 409, 'That stock was just combined with another donation. Try again.', { broadcast: true });
      await tooLate(line);
    }
    let n = all ? line.qty : want;
    if (n === null) n = line.qty;
    if (n > line.qty) {
      if (all || want !== null) {
        await note('reject', `${v} tried to take ${n} ${line.type} at ${line.point} but only ${line.qty} were left`, { action: 'claim-rejected', ...by(p), bundleId: id });
        fail('ALREADY_CLAIMED', 409, `Too late. Only ${line.qty} ${line.type} are left there.`, { broadcast: true });
      }
      n = line.qty;
    }
    const split = n < line.qty;
    if (split) taken = await nextId('bundles');
    const items = [
      // The lock comes first so "finish your current run" wins over "too late", as it always has.
      { Put: {
        TableName: tbl('meta'), Item: { pk: lockKey(p), runId },
        ConditionExpression: 'attribute_not_exists(#pk)', ExpressionAttributeNames: { '#pk': 'pk' },
      } },
      // The stock line, only if it still holds exactly what we read: two claims on one line cannot both count it.
      split
        ? { Update: {
          TableName: tbl('bundles'), Key: { id }, UpdateExpression: 'SET qty = :left',
          ConditionExpression: '#s = :available AND qty = :seen', ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':available': 'AVAILABLE', ':seen': line.qty, ':left': line.qty - n },
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        } }
        : { Update: {
          TableName: tbl('bundles'), Key: { id },
          UpdateExpression: 'SET #s = :claimed, claimedBy = :v, claimedById = :vid', ConditionExpression: '#s = :available AND qty = :seen',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':claimed': 'CLAIMED', ':available': 'AVAILABLE', ':v': v, ':vid': p.id, ':seen': line.qty },
          ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
        } },
      { Put: { TableName: tbl('runs'), Item: {
        id: runId, bundleId: taken, volunteer: v, volunteerId: p.id ?? undefined, status: 'ACTIVE', createdAt: now(), expiresAt, minutes,
      } } },
    ];
    if (split) items.push({ Put: { TableName: tbl('bundles'), Item: {
      id: taken, point: line.point, type: line.type, qty: n, status: 'CLAIMED', claimedBy: v, claimedById: p.id ?? undefined,
      from: id, createdAt: now(), ...(line.lat != null ? { lat: line.lat, lon: line.lon } : {}),
    } } });
    try {
      await transact(items);
      break;
    } catch (e) {
      if (failedAt(e, 0)) fail('HAS_ACTIVE_RUN', 409, 'Finish your current run before taking another.');
      const old = failedAt(e, 1) ? plain(e.CancellationReasons[1].Item) : null;
      if (old && old.status !== 'AVAILABLE') await tooLate(old);
      // Someone took part of this line a moment ago: read it again and take from what is left.
      if ((old || isConflict(e)) && attempt < 6 && !all) { await pause(20 + Math.random() * 60); continue; }
      if (old || isConflict(e)) {
        const current = await get('bundles', { id });
        if (!current || current.status !== 'AVAILABLE') await tooLate(current);
        if (all) { await note('reject', ` tried to claim #${id} but someone took from it first`, { action: 'claim-rejected', ...by(p), bundleId: id }); fail('ALREADY_CLAIMED', 409, 'Too late. Someone took from it first.', { broadcast: true }); }
        fail('BUSY', 503, 'Many people are claiming at once. Try again.');
      }
      throw e;
    }
  }
  // Won. Pick the destination now that the bundle is ours.
  const world = await loadWorld();
  const bundle = world.bundles.find(b => b.id === taken);
  const dest = suggest(world, bundle.type, 0, runId);
  if (dest) await updateRun(runId, 'SET #sh = :sh, needV = :nv', { '#sh': 'shelterId' }, { ':sh': dest.id, ':nv': ver(dest, bundle.type) });
  await note('ok', `${v} claimed #${id} (${bundle.qty} ${bundle.type}) → ${dest ? dest.name : 'no shelter needs this yet'}`,
    { action: 'claim', ...by(p), bundleId: taken, runId, shelterId: dest ? dest.id : undefined });
  return { runId, expiresAt };
}

async function ownRun(runId, who) {
  const p = person(who), id = asId(runId);
  const run = id && await get('runs', { id });
  if (!run || run.status !== 'ACTIVE') fail('NOT_FOUND', 404, 'That run is not active.');
  const mine = run.volunteerId ? run.volunteerId === p.id : run.volunteer === p.name;
  if (!mine) fail('FORBIDDEN', 403, 'This run belongs to another volunteer.');
  return run;
}
const endRun = (run, status) => ({ Update: {
  TableName: tbl('runs'), Key: { id: run.id },
  UpdateExpression: 'SET #s = :to, endedAt = :at REMOVE #al', ConditionExpression: '#s = :active',
  ExpressionAttributeNames: { '#s': 'status', '#al': 'alert' }, ExpressionAttributeValues: { ':to': status, ':active': 'ACTIVE', ':at': now() },
} });
const backToPool = run => ({ Update: {
  TableName: tbl('bundles'), Key: { id: run.bundleId }, UpdateExpression: 'SET #s = :a REMOVE claimedBy, claimedById',
  ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':a': 'AVAILABLE' },
} });
// A returned bundle goes back into its collection point's stock line.
async function refold(bundleId) { const b = await get('bundles', { id: bundleId }); if (b) await consolidate(b.point, b.type); }
const unlock = run => ({ Delete: { TableName: tbl('meta'), Key: { pk: lockKey({ id: run.volunteerId, name: run.volunteer }) } } });

// confirm: the volunteer has seen that the need shrank and is delivering anyway (they are already there).
async function deliver(runId, who, { confirm = false } = {}) {
  const run = await ownRun(runId, who);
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
      await note('ok', `${run.volunteer} delivered ${bundle.qty} ${bundle.type} to ${shelter.name}${extra}`,
        { action: confirm ? 'deliver-confirmed' : 'deliver', actor: run.volunteer, actorId: run.volunteerId, bundleId: bundle.id, runId: run.id, shelterId: shelter.id, from: had, to: Math.max(0, had - bundle.qty) });
      return;
    } catch (e) {
      if (failedAt(e, 2)) fail('NOT_FOUND', 404, 'That run is not active.');
      if (failedAt(e, 0) && attempt < 5) continue;
      throw e;
    }
  }
}

async function reroute(runId, who) {
  const run = await ownRun(runId, who);
  const world = await loadWorld();
  const type = (world.bundles.find(b => b.id === run.bundleId) || {}).type;
  const alt = suggest(world, type, run.shelterId ?? 0, run.id);
  if (!alt) fail('NO_ALT', 409, 'No other shelter needs this right now.');
  await updateRun(run.id, 'SET #sh = :sh, needV = :nv REMOVE #al', { '#sh': 'shelterId', '#al': 'alert' }, { ':sh': alt.id, ':nv': ver(alt, type) });
  await note('info', `${run.volunteer} re-routed to ${alt.name}`,
    { action: 'reroute', actor: run.volunteer, actorId: run.volunteerId, bundleId: run.bundleId, runId: run.id, shelterId: alt.id, from: run.shelterId ?? undefined, to: alt.id });
}

async function release(runId, who) {
  const run = await ownRun(runId, who);
  try {
    await transact([endRun(run, 'CANCELLED'), backToPool(run), unlock(run)]);
  } catch (e) {
    if (failedAt(e, 0)) fail('NOT_FOUND', 404, 'That run is not active.');
    throw e;
  }
  await refold(run.bundleId);
  await note('info', `${run.volunteer} returned bundle #${run.bundleId} to the pool`,
    { action: 'release', actor: run.volunteer, actorId: run.volunteerId, bundleId: run.bundleId, runId: run.id });
}

// ---------- coordinator actions ----------
// who: the coordinator, for the audit trail.
async function addBundle({ point, type, qty, lat, lon }, who) {
  const place = String(point || '').trim().slice(0, 40), n = parseInt(qty, 10);
  if (!place || !TYPES.includes(type) || !(n > 0 && n <= 500)) fail('BAD_INPUT', 400, 'Give a place, a type and a quantity from 1 to 500.');
  // A location given with the donation (the coordinator's own position) marks the place; otherwise a known place keeps its spot.
  let at = validLatLon(Number(lat), Number(lon)) && lat !== null && lat !== '' ? { lat: Number(lat), lon: Number(lon) } : null;
  if (at) await savePlace(place, at.lat, at.lon); else at = await placeOf(place);
  const id = await nextId('bundles');
  await db().send(new PutCommand({ TableName: tbl('bundles'), Item: { id, point: place, type, qty: n, status: 'AVAILABLE', createdAt: now(), ...(at || {}) } }));
  const line = await consolidate(place, type);
  await note('info', `Donation: ${n} ${type} at ${place}${line && line.id !== id ? ` (now ${line.qty + n} waiting there)` : ''}`,
    { action: 'add-bundle', ...by(person(who)), bundleId: line ? line.id : id, to: n });
  return { id: line ? line.id : id };
}

// One donation can bring both types: { point, blankets, jackets } (either may be 0), or the older { type, qty }.
async function addDonation(body, who) {
  if (body.type) return { ids: [(await addBundle(body, who)).id] };
  const counts = TYPES.map(t => [t, parseInt(body[t], 10) || 0]).filter(([, n]) => n);
  if (!counts.length) fail('BAD_INPUT', 400, 'Enter how many blankets or jackets came in.');
  if (counts.some(([, n]) => !(n > 0 && n <= 500))) fail('BAD_INPUT', 400, 'Each quantity must be from 1 to 500.');
  const ids = [];
  for (const [type, qty] of counts) ids.push((await addBundle({ ...body, type, qty }, who)).id);
  return { ids };
}

// Put a collection point or a shelter on the map (or move it). kind: 'point' (by name) or 'shelter' (by id).
async function setPlace({ kind, id, name, lat, lon }, who) {
  const la = Number(lat), lo = Number(lon);
  if (lat == null || lat === '' || !validLatLon(la, lo)) fail('BAD_INPUT', 400, 'Pick a spot on the map.');
  if (kind === 'shelter') {
    const sid = asId(id), s = sid && await get('shelters', { id: sid });
    if (!s) fail('NOT_FOUND', 404, 'No such shelter.');
    await db().send(new UpdateCommand({ TableName: tbl('shelters'), Key: { id: sid }, UpdateExpression: 'SET lat = :a, lon = :o',
      ExpressionAttributeValues: { ':a': la, ':o': lo } }));
    await note('info', `${s.name} placed on the map`, { action: 'place', ...by(person(who)), shelterId: sid });
    return;
  }
  const place = String(name || '').trim().slice(0, 40);
  const lines = place && await scanAll('bundles', { FilterExpression: 'point = :p', ExpressionAttributeValues: { ':p': place } });
  if (!place || !lines.length) fail('NOT_FOUND', 404, 'No collection point by that name.');
  await savePlace(place, la, lo);
  for (const b of lines) await db().send(new UpdateCommand({ TableName: tbl('bundles'), Key: { id: b.id }, UpdateExpression: 'SET lat = :a, lon = :o',
    ExpressionAttributeValues: { ':a': la, ':o': lo } }));
  await note('info', `${place} placed on the map`, { action: 'place', ...by(person(who)) });
}

async function setNeed(shelterId, type, qty, who) {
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
  await note('info', `Coordinator set ${s.name} ${type} need to ${n}`,
    { action: 'set-need', ...by(person(who)), shelterId: id, from: s.needs[type].qty, to: n });
}

async function addShelter({ name, blankets, jackets, urgent, lat, lon }, who) {
  const label = String(name || '').trim().slice(0, 40);
  if (!label) fail('BAD_INPUT', 400, 'Give the shelter a name.');
  const b = Math.max(0, parseInt(blankets, 10) || 0), j = Math.max(0, parseInt(jackets, 10) || 0);
  const at = lat !== null && lat !== '' && validLatLon(Number(lat), Number(lon)) ? { lat: Number(lat), lon: Number(lon) } : {};
  // Adding a shelter that already exists (same name, any case) gives it the new needs instead of a duplicate.
  // That is how a shelter whose needs were all covered, and so dropped off the lists, comes back.
  const same = (await scanAll('shelters')).find(s => s.name.trim().toLowerCase() === label.toLowerCase());
  if (same) {
    const sets = ['#n.blankets.qty = :b', '#n.blankets.original = :b', '#n.jackets.qty = :j', '#n.jackets.original = :j',
      '#n.blankets.v = if_not_exists(#n.blankets.v, :zero) + :one', '#n.jackets.v = if_not_exists(#n.jackets.v, :zero) + :one', 'urgent = :u'];
    const vals = { ':b': b, ':j': j, ':u': !!urgent, ':zero': 0, ':one': 1 };
    if (at.lat != null) { sets.push('lat = :lat', 'lon = :lon'); vals[':lat'] = at.lat; vals[':lon'] = at.lon; }
    await db().send(new UpdateCommand({ TableName: tbl('shelters'), Key: { id: same.id },
      UpdateExpression: 'SET ' + sets.join(', '), ExpressionAttributeNames: { '#n': 'needs' }, ExpressionAttributeValues: vals }));
    await note('info', `Shelter needs updated: ${same.name} (${b} blankets, ${j} jackets)`,
      { action: 'add-shelter', ...by(person(who)), shelterId: same.id });
    return { id: same.id, updated: true, name: same.name };
  }
  const id = await nextId('shelters');
  await db().send(new PutCommand({ TableName: tbl('shelters'), Item: {
    id, name: label, urgent: !!urgent, needs: { blankets: { qty: b, original: b }, jackets: { qty: j, original: j } }, ...at,
  } }));
  await note('info', `Shelter added: ${label}`, { action: 'add-shelter', ...by(person(who)), shelterId: id });
  return { id };
}

// ---------- demo data ----------
// Places around central Delhi, so the map has something to show.
const SEED_SHELTERS = [['Night Shelter', true, 20, 5, 28.6562, 77.2410], ['Rain Basera', false, 10, 12, 28.6304, 77.2177],
  ["Children's Home", false, 0, 10, 28.5921, 77.2290]];
const SEED_POINTS = { 'School Gate': [28.6448, 77.2167], 'Shiv Mandir': [28.6219, 77.2386], 'Corner Kirana': [28.6129, 77.2095] };
const SEED_BUNDLES = [['School Gate', 'blankets', 15], ['School Gate', 'jackets', 6], ['Shiv Mandir', 'blankets', 8],
  ['Shiv Mandir', 'jackets', 10], ['Corner Kirana', 'blankets', 12]];

async function seed() {
  const put = (table, Item) => db().send(new PutCommand({ TableName: tbl(table), Item }));
  await Promise.all([
    ...SEED_SHELTERS.map(([name, urgent, b, j, lat, lon], i) => put('shelters', {
      id: i + 1, name, urgent, lat, lon, needs: { blankets: { qty: b, original: b }, jackets: { qty: j, original: j } },
    })),
    ...SEED_BUNDLES.map(([point, type, qty], i) => put('bundles', {
      id: i + 1, point, type, qty, status: 'AVAILABLE', createdAt: now(), lat: SEED_POINTS[point][0], lon: SEED_POINTS[point][1],
    })),
    ...Object.entries(SEED_POINTS).map(([p, [lat, lon]]) => savePlace(p, lat, lon)),
    put('meta', { pk: 'counter:shelters', n: SEED_SHELTERS.length }),
    put('meta', { pk: 'counter:bundles', n: SEED_BUNDLES.length }),
  ]);
  await note('info', 'Demo data loaded', { action: 'seed' });
}
async function seedIfEmpty() {
  const r = await db().send(new ScanCommand({ TableName: tbl('shelters'), Limit: 1, ConsistentRead: true }));
  if (!(r.Items || []).length) await seed();
}
// Empties every table, then loads the demo data again. The weather reading is kept.
async function reset(who) {
  const weather = await get('meta', { pk: 'weather' });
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
  if (weather) await db().send(new PutCommand({ TableName: tbl('meta'), Item: weather }));
  await seed();
  if (who) await note('info', 'Demo data reset', { action: 'reset', ...by(person(who)) });
}

module.exports = {
  AppError, TYPES, region, note, rev, audit, getWeather, saveWeather, snapshot, shelters, recheck, expireRuns, seedIfEmpty, reset,
  claim, deliver, reroute, release, addBundle, addDonation, setPlace, setNeed, addShelter, consolidate, consolidateAll,
  suggest, remaining, // exported for tests of the routing rule
};
