// Blanket Run – the HTTP API, written once and served two ways:
//   - by the local Express server (server.js), for `npm start`, and
//   - by one Lambda function behind API Gateway (infra/lambda/api.mjs), on AWS.
// dispatch(method, path, body) answers { status, body }. Nothing is kept in memory between requests:
// the data, the weather reading and the change counter all live in DynamoDB, so any number of Lambdas
// can answer side by side.
const store = require('./store');
const people = require('./people');

// ---------- weather: on a cold night, shelters that still need things are flagged ----------
// Routing is not changed: suggest() ranks by remaining need, and every shelter it could pick
// still needs something, so the flag is for people (tags, list order, alerts), not the ranking.
const WEATHER = {
  place: process.env.WEATHER_PLACE || 'Delhi',
  lat: Number(process.env.WEATHER_LAT || 28.61),
  lon: Number(process.env.WEATHER_LON || 77.21),
  coldC: Number(process.env.COLD_NIGHT_C || 8),       // a low at or below this is a cold night
};
const lowTonight = w => w.simulatedLowC ?? w.lowC;
const isColdNight = w => lowTonight(w) != null && lowTonight(w) <= WEATHER.coldC;
const fmtC = c => `${Math.round(c)}°C`;
const stillNeeds = s => store.TYPES.some(t => s.needs[t].qty > 0);

// Lowest temperature over the next 24 hours from Open-Meteo (free, no key, worldwide).
// Run every 30 minutes: by a schedule on AWS, by a timer in the local server.
async function checkWeather() {
  const w = await store.getWeather();
  const before = isColdNight(w);
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${WEATHER.lat}&longitude=${WEATHER.lon}` +
      '&hourly=temperature_2m&timeformat=unixtime&forecast_days=2';
    const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const { hourly } = await r.json();
    const now = Date.now() / 1000;
    const temps = hourly.time.map((t, i) => [t, hourly.temperature_2m[i]])
      .filter(([t, c]) => t >= now - 3600 && t <= now + 24 * 3600 && c != null).map(([, c]) => c);
    if (!temps.length) throw new Error('no hourly temperatures in the forecast');
    w.lowC = Math.round(Math.min(...temps) * 10) / 10;
    w.error = null;
  } catch (e) {
    console.error('weather:', e.message);
    w.error = 'Could not reach the forecast service. Showing the last known forecast.';
  }
  w.checkedAt = new Date().toISOString();
  await store.saveWeather(w);
  await weatherChanged(before, w);
}

async function weatherChanged(wasCold, w) {
  const cold = isColdNight(w);
  if (cold === wasCold) return;
  if (cold) {
    const names = (await store.shelters()).filter(stillNeeds).map(s => s.name);
    await store.note('alert', `Cold night ahead: ${fmtC(lowTonight(w))} in ${WEATHER.place}. ` +
      (names.length ? `${names.join(', ')} still ${names.length === 1 ? 'needs' : 'need'} blankets or jackets` : 'Every shelter is covered'));
  } else {
    await store.note('info', `Cold-night alert over: the low in ${WEATHER.place} is ${fmtC(lowTonight(w))}`);
  }
}

async function simulate(v) {
  const n = Number(v);
  if (v != null && (v === '' || !Number.isFinite(n) || n < -40 || n > 50))
    fail400('Give a temperature from -40 to 50 °C, or null to stop simulating.');
  const w = await store.getWeather();
  const before = isColdNight(w);
  w.simulatedLowC = v == null ? null : n;
  await store.saveWeather(w);
  await store.note('info', v == null ? 'Stopped simulating the weather' : `Simulating a ${fmtC(n)} night for a demo`);
  await weatherChanged(before, w);
}
function fail400(message) { throw new store.AppError('BAD_INPUT', 400, message); }

// The store's snapshot plus the weather and the cold-night flags.
async function state() {
  const [snap, w, rev] = await Promise.all([store.snapshot(), store.getWeather(), store.rev()]);
  const cold = isColdNight(w);
  snap.shelters = snap.shelters
    .map(s => ({ ...s, coldUrgent: cold && stillNeeds(s) }))
    .sort((a, b) => b.urgent - a.urgent || b.coldUrgent - a.coldUrgent || a.id - b.id);
  snap.weather = {
    place: WEATHER.place, coldC: WEATHER.coldC, lowC: lowTonight(w), forecastLowC: w.lowC,
    simulated: w.simulatedLowC != null, cold, checkedAt: w.checkedAt, error: w.error,
  };
  snap.rev = rev;
  return snap;
}

// ---------- conflict demo ----------
// Volunteers all press Claim on the same bundle at the same moment, inside one request so the demo does not
// depend on the browser's connection limit. The conditional write decides; then the tables are checked for
// exactly one winner and one run, and the winner's claim is returned so the bundle is free again.
async function race(bundleId, { count, names } = {}) {
  const list = Array.isArray(names) && names.length >= 2
    ? names.slice(0, 10).map(n => String(n).trim().slice(0, 24)).filter(Boolean)
    : Array.from({ length: Math.min(200, Math.max(2, parseInt(count, 10) || 50)) }, (_, i) => 'Racer ' + String(i + 1).padStart(2, '0'));
  const t0 = Date.now();
  const results = await Promise.all(list.map(async (name, i) => {
    const who = { name, id: `demo:${name}:${t0}:${i}` };
    try { const { runId } = await store.claim(bundleId, who, { all: true }); return { name, outcome: 'won', runId, who }; }
    catch (e) { return { name, outcome: e.code === 'ALREADY_CLAIMED' ? 'lost' : 'error', code: e.code || 'SERVER', error: e.code ? e.message : 'Something went wrong' }; }
  }));
  const ms = Date.now() - t0;
  const holders = (await store.snapshot()).runs.filter(r => r.bundleId === Number(bundleId)).length;
  const winners = results.filter(r => r.outcome === 'won');
  for (const w of winners) await store.release(w.runId, w.who).catch(() => {});
  return { ms, holders, released: winners.length > 0, results: results.map(({ who, runId, ...r }) => r) };
}

// ---------- volunteers, for coordinators ----------
// Everyone who has claimed or delivered tonight, from the history, joined with their account when the user pool
// is available: claims, deliveries, returns, expired claims and when they were last active.
async function volunteers() {
  const rows = new Map(), key = a => a.actorId || 'name:' + a.actor;
  let before, pages = 0;
  do {
    const page = await store.audit({ before, limit: 500 });
    for (const a of page.items) {
      if (!a.actor || !['claim', 'deliver', 'deliver-confirmed', 'release', 'expire'].includes(a.action)) continue;
      if (String(a.actorId || '').startsWith('demo:')) continue;
      const k = key(a);
      const r = rows.get(k) || { id: a.actorId, name: a.actor, email: '', claims: 0, deliveries: 0, returns: 0, expired: 0, lastActive: a.ts };
      if (a.action === 'claim') r.claims++;
      else if (a.action === 'release') r.returns++;
      else if (a.action === 'expire') r.expired++;
      else r.deliveries++;
      if (a.ts > r.lastActive) r.lastActive = a.ts;
      rows.set(k, r);
    }
    before = page.more ? page.items[page.items.length - 1].id : null;
  } while (before && ++pages < 10);
  let accounts = [];
  try { accounts = (await people.people()).people; } catch { /* no user pool here: history only */ }
  for (const p of accounts) {
    const r = rows.get(p.sub);
    if (r) Object.assign(r, { email: p.email, role: p.role, name: p.name || r.name, since: p.since });
    else if (p.role === 'volunteer') rows.set(p.sub, { id: p.sub, name: p.name || p.email, email: p.email, role: p.role, since: p.since, claims: 0, deliveries: 0, returns: 0, expired: 0, lastActive: null });
  }
  return { volunteers: [...rows.values()].sort((a, b) => (b.lastActive || '').localeCompare(a.lastActive || '') || a.name.localeCompare(b.name)) };
}

// ---------- every few minutes (EventBridge on AWS, a timer locally) ----------
// Release claims that ran out of time, and read the forecast when the last reading is 30 minutes old.
async function tick() {
  const expired = await store.expireRuns();
  if (expired) await store.recheck();
  const w = await store.getWeather();
  if (process.env.WEATHER !== 'off' && (!w.checkedAt || Date.now() - Date.parse(w.checkedAt) > 29 * 60000)) await checkWeather();
  return { expired };
}

// ---------- routes ----------
// Who may call a route: 'any' (reading), 'volunteer' (signed in), 'coordinator' (in the coordinators group)
// or 'admin' (in the admins group).
// Each change: do it, re-check active runs (an alert when a shelter no longer needs what is on the way,
// claims that ran out of time), answer. The change counter moves with every activity note, which tells every
// screen to reload.
const change = fn => async (...a) => { const out = await fn(...a); await store.recheck(); return out; };
const ROUTES = [
  ['GET', '/state', 'any', () => state()],
  ['GET', '/rev', 'any', async () => ({ rev: await store.rev() })],
  // Volunteer: claim a bundle. Only one caller can flip it from AVAILABLE to CLAIMED.
  ['POST', '/bundles/:id/claim', 'volunteer', change((p, b, u) => store.claim(p.id, u, { qty: b && b.qty }))],
  // Volunteer: finish, change course, or give back their own run
  ['POST', '/runs/:id/deliver', 'volunteer', change((p, b, u) => store.deliver(p.id, u, { confirm: b.confirm === true }))],
  ['POST', '/runs/:id/reroute', 'volunteer', change((p, b, u) => store.reroute(p.id, u))],
  ['POST', '/runs/:id/release', 'volunteer', change((p, b, u) => store.release(p.id, u))],
  // Coordinator: log a donation, change what a shelter needs, add a shelter
  ['POST', '/bundles', 'coordinator', change((_, b, u) => store.addDonation(b, u))],
  ['PUT', '/places', 'coordinator', change((_, b, u) => store.setPlace(b, u))],
  ['PUT', '/shelters/:id/needs', 'coordinator', change((p, b, u) => store.setNeed(p.id, b.type, b.qty, u))],
  ['POST', '/shelters', 'coordinator', change((_, b, u) => store.addShelter(b, u))],
  // Coordinator: the full history, newest first (?before=<id>&limit=<n> for older pages)
  ['GET', '/audit', 'coordinator', (_, b, u, q) => store.audit(q)],
  // Coordinator: refresh the forecast now, or simulate a night's low for a demo (lowC: null stops it)
  ['POST', '/weather/check', 'coordinator', () => checkWeather()],
  ['POST', '/weather/simulate', 'coordinator', (_, b) => simulate(b.lowC)],
  // Coordinator, demo: many (or two named) volunteers claim one bundle at once
  ['POST', '/demo/race', 'coordinator', change((_, b) => race(b.bundleId, b))],
  ['POST', '/reset', 'coordinator', (_, b, u) => store.reset(u)],
  // Coordinator: each volunteer with their claims and deliveries
  ['GET', '/volunteers', 'coordinator', () => volunteers()],
  // Admin: everyone with an account and their role; make someone a coordinator or take it away
  ['GET', '/admin/people', 'admin', () => people.people()],
  ['POST', '/admin/coordinator', 'admin', (_, b, u) => people.setCoordinator({ username: String(b.username || ''), on: b.on === true }, u,
    (msg, label) => store.note('info', msg, { action: 'set-role', actor: u.name, actorId: u.id || undefined, to: b.on === true ? 'coordinator' : 'volunteer', target: label }))],
].map(([method, pattern, who, fn]) => {
  const names = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, n) => { names.push(n); return '([^/]+)'; }) + '/?$');
  return { method, re, names, who, fn };
});

// path is everything after /api, for example "/bundles/3/claim".
// user: { name, id, coordinator } from the sign-in token, or null when nobody is signed in.
async function dispatch(method, path, body = {}, user = null, query = {}) {
  const route = ROUTES.find(r => r.method === method && r.re.test(path));
  if (!route) return { status: 404, body: { code: 'NOT_FOUND', error: 'No such endpoint.' } };
  if (route.who !== 'any' && !(user && user.name)) return { status: 401, body: { code: 'SIGN_IN', error: 'Sign in first.' } };
  // Admins can do everything coordinators can.
  if (route.who === 'coordinator' && !user.coordinator && !user.admin)
    return { status: 403, body: { code: 'COORDINATORS_ONLY', error: 'Only coordinators can do this.' } };
  if (route.who === 'admin' && !user.admin)
    return { status: 403, body: { code: 'ADMINS_ONLY', error: 'Only admins can do this.' } };
  const m = path.match(route.re), params = Object.fromEntries(route.names.map((n, i) => [n, decodeURIComponent(m[i + 1])]));
  try {
    const out = await route.fn(params, body && typeof body === 'object' ? body : {}, user, query || {});
    return { status: 200, body: out === undefined ? { ok: true } : out };
  } catch (e) {
    // store.js throws AppError {code, status, message} on purpose. (Checked by shape: bundled code drops class names.)
    if (typeof e?.code === 'string' && Number.isInteger(e?.status))
      return { status: e.status, body: { code: e.code, error: e.message, ...(e.details || {}) } };
    console.error(e);
    return { status: 500, body: { code: 'SERVER', error: 'Something went wrong' } };
  }
}

module.exports = { dispatch, state, checkWeather, tick };
