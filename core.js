// Blanket Run – the HTTP API, written once and served two ways:
//   - by the local Express server (server.js), for `npm start`, and
//   - by one Lambda function behind API Gateway (infra/lambda/api.mjs), on AWS.
// dispatch(method, path, body) answers { status, body }. Nothing is kept in memory between requests:
// the data, the weather reading and the change counter all live in DynamoDB, so any number of Lambdas
// can answer side by side.
const store = require('./store');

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

// ---------- routes ----------
// Each change: do it, re-check active runs (an alert when a shelter no longer needs what is on the way),
// answer. The change counter moves with every activity note, which tells every screen to reload.
const change = fn => async (p, b) => { const out = await fn(p, b); await store.recheck(); return out; };
const ROUTES = [
  ['GET', '/state', () => state()],
  ['GET', '/rev', async () => ({ rev: await store.rev() })],
  // Coordinator: log a donation bundle at a collection point
  ['POST', '/bundles', change((_, b) => store.addBundle(b))],
  // Volunteer: claim a bundle. Only one caller can flip it from AVAILABLE to CLAIMED.
  ['POST', '/bundles/:id/claim', change((p, b) => store.claim(p.id, b.volunteer))],
  // Volunteer: finish, change course, or give back their own run
  ['POST', '/runs/:id/deliver', change((p, b) => store.deliver(p.id, b.volunteer, { confirm: b.confirm === true }))],
  ['POST', '/runs/:id/reroute', change((p, b) => store.reroute(p.id, b.volunteer))],
  ['POST', '/runs/:id/release', change((p, b) => store.release(p.id, b.volunteer))],
  // Coordinator: change what a shelter needs, or add a shelter
  ['PUT', '/shelters/:id/needs', change((p, b) => store.setNeed(p.id, b.type, b.qty))],
  ['POST', '/shelters', change((_, b) => store.addShelter(b))],
  // Coordinator: refresh the forecast now, or simulate a night's low for a demo (lowC: null stops it)
  ['POST', '/weather/check', () => checkWeather()],
  ['POST', '/weather/simulate', (_, b) => simulate(b.lowC)],
  ['POST', '/reset', () => store.reset()],
].map(([method, pattern, fn]) => {
  const names = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, n) => { names.push(n); return '([^/]+)'; }) + '/?$');
  return { method, re, names, fn };
});

// path is everything after /api, for example "/bundles/3/claim".
async function dispatch(method, path, body = {}) {
  const route = ROUTES.find(r => r.method === method && r.re.test(path));
  if (!route) return { status: 404, body: { code: 'NOT_FOUND', error: 'No such endpoint.' } };
  const m = path.match(route.re), params = Object.fromEntries(route.names.map((n, i) => [n, decodeURIComponent(m[i + 1])]));
  try {
    const out = await route.fn(params, body && typeof body === 'object' ? body : {});
    return { status: 200, body: out === undefined ? { ok: true } : out };
  } catch (e) {
    // store.js throws AppError {code, status, message} on purpose. (Checked by shape: bundled code drops class names.)
    if (typeof e?.code === 'string' && Number.isInteger(e?.status))
      return { status: e.status, body: { code: e.code, error: e.message, ...(e.details || {}) } };
    console.error(e);
    return { status: 500, body: { code: 'SERVER', error: 'Something went wrong' } };
  }
}

module.exports = { dispatch, state, checkWeather };
