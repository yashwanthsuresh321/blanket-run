// Run: npm test
// Needs AWS credentials (AWS_PROFILE and AWS_REGION, or the defaults): the tests create their own throwaway
// tables, blanket-run-test-<time>-*, run against them, and delete them at the end.
process.env.TABLE_PREFIX = `blanket-run-test-${Date.now()}`;
const assert = require('assert');
const { DynamoDBClient, CreateTableCommand, DeleteTableCommand, waitUntilTableExists } = require('@aws-sdk/client-dynamodb');
const { TABLES, tableName } = require('./tables');
const store = require('./store');
const app = require('./server');

const ddb = new DynamoDBClient({ region: store.region() });
const createTables = () => Promise.all(Object.entries(TABLES).map(async ([table, { partitionKey: pk, sortKey: sk }]) => {
  const TableName = tableName(table), keys = [pk, sk].filter(Boolean);
  await ddb.send(new CreateTableCommand({
    TableName, BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: keys.map(k => ({ AttributeName: k.name, AttributeType: k.type })),
    KeySchema: keys.map((k, i) => ({ AttributeName: k.name, KeyType: i ? 'RANGE' : 'HASH' })),
  }));
  await waitUntilTableExists({ client: ddb, maxWaitTime: 180 }, { TableName });
}));
const deleteTables = () => Promise.allSettled(Object.keys(TABLES).map(t => ddb.send(new DeleteTableCommand({ TableName: tableName(t) }))));

(async () => {
  // 0. The routing rule, no AWS needed: most remaining need wins; an urgent shelter wins only a tie.
  const need = (j) => ({ blankets: { qty: 0 }, jackets: { qty: j } });
  const world = { runs: [], shelters: [{ id: 1, urgent: true, needs: need(5) }, { id: 2, urgent: false, needs: need(12) }, { id: 3, urgent: false, needs: need(5) }] };
  assert.strictEqual(store.suggest(world, 'jackets').id, 2);
  world.shelters[1].needs.jackets.qty = 5;
  assert.strictEqual(store.suggest(world, 'jackets').id, 1, 'a tie goes to the urgent shelter');
  world.runs.push({ id: 9, shelterId: 1, type: 'jackets', qty: 3 });
  assert.strictEqual(store.suggest(world, 'jackets').id, 2, 'jackets already on the way count against a shelter');
  console.log('ok  routing: most remaining need first, urgency breaks ties');

  console.log(`..  creating throwaway tables ${process.env.TABLE_PREFIX}-* in ${store.region()}`);
  try { await createTables(); }
  catch (e) {
    await deleteTables();
    console.error(`\nCould not create DynamoDB test tables (${e.name}: ${e.message}).\nSign in to AWS, set AWS_PROFILE and AWS_REGION, and run npm test again.`);
    process.exit(1);
  }
  let srv;
  try {
    await store.seedIfEmpty();
    srv = app.listen(0);
    const base = `http://localhost:${srv.address().port}/api`;
    const call = async (method, url, body) => {
      const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, body: await r.json() };
    };
    const state = async () => (await call('GET', '/state')).body;

    // 1. Twenty volunteers hit Claim on bundle 1 at once: exactly one wins.
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => call('POST', '/bundles/1/claim', { volunteer: 'V' + i })));
    const wins = results.filter(r => r.status === 200), losses = results.filter(r => r.status === 409);
    assert.strictEqual(wins.length, 1, 'exactly one claim should win');
    assert.strictEqual(losses.length, 19);
    assert(losses.every(r => r.body.code === 'ALREADY_CLAIMED'));
    console.log('ok  20 simultaneous claims -> 1 winner, 19 rejected');

    // 2. Winner got a destination (Night Shelter needs blankets).
    let s = await state();
    const run = s.runs[0];
    assert.strictEqual(run.shelterName, 'Night Shelter');
    console.log('ok  winner routed to', run.shelterName);

    // 3. Someone else cannot deliver the winner's run.
    const bad = await call('POST', `/runs/${run.id}/deliver`, { volunteer: 'intruder' });
    assert.strictEqual(bad.status, 403);
    console.log('ok  other volunteers cannot touch the run');

    // 4. A volunteer with an active run cannot claim a second bundle.
    const second = await call('POST', '/bundles/2/claim', { volunteer: run.volunteer });
    assert.strictEqual(second.status, 409);
    assert.strictEqual(second.body.code, 'HAS_ACTIVE_RUN');
    console.log('ok  one active run per volunteer');

    // 5. Shelter no longer needs blankets -> volunteer is alerted with an alternative.
    await call('PUT', '/shelters/1/needs', { type: 'blankets', qty: 0 });
    s = await state();
    assert(s.runs[0].alert, 'run should be alerted');
    assert.strictEqual(s.runs[0].alert.altName, 'Rain Basera');
    console.log('ok  need dropped to 0 -> alert, suggests', s.runs[0].alert.altName);

    // 6. Re-route, then deliver; need goes down and alert clears.
    assert.strictEqual((await call('POST', `/runs/${run.id}/reroute`, { volunteer: run.volunteer })).status, 200);
    assert.strictEqual((await call('POST', `/runs/${run.id}/deliver`, { volunteer: run.volunteer })).status, 200);
    s = await state();
    const rain = s.shelters.find(x => x.name === 'Rain Basera');
    assert.strictEqual(rain.needs.blankets.qty, 0); // needed 10, delivered 15
    assert.strictEqual(s.delivered.q, 15);
    console.log('ok  re-route + deliver updates shelter need and totals');

    // 7. Release puts a bundle back in the pool for others.
    await call('POST', '/bundles/3/claim', { volunteer: 'Zed' });
    s = await state();
    await call('POST', `/runs/${s.runs[0].id}/release`, { volunteer: 'Zed' });
    s = await state();
    assert.strictEqual(s.bundles.find(b => b.id === 3).status, 'AVAILABLE');
    console.log('ok  released bundle is claimable again');

    // 7b. A need lowered mid-route: delivery is stopped with NEED_CHANGED and another shelter is offered.
    //     10 jackets from Shiv Mandir go to Rain Basera (needs 12); the coordinator lowers it to 4 on the way.
    assert.strictEqual((await call('POST', '/bundles/4/claim', { volunteer: 'Mira' })).status, 200);
    s = await state();
    const mira = s.runs.find(r => r.volunteer === 'Mira');
    assert.strictEqual(mira.shelterName, 'Rain Basera');
    await call('PUT', '/shelters/2/needs', { type: 'jackets', qty: 4 });
    const stopped = await call('POST', `/runs/${mira.id}/deliver`, { volunteer: 'Mira' });
    assert.strictEqual(stopped.status, 409);
    assert.strictEqual(stopped.body.code, 'NEED_CHANGED');
    assert.strictEqual(stopped.body.needNow, 4);
    assert.strictEqual(stopped.body.altName, "Children's Home");
    assert.strictEqual((await state()).shelters.find(x => x.id === 2).needs.jackets.qty, 4, 'a stopped delivery changes nothing');
    //     Re-routed runs carry the new shelter's version, so the next delivery goes straight through.
    assert.strictEqual((await call('POST', `/runs/${mira.id}/reroute`, { volunteer: 'Mira' })).status, 200);
    assert.strictEqual((await call('POST', `/runs/${mira.id}/deliver`, { volunteer: 'Mira' })).status, 200);
    s = await state();
    assert.strictEqual(s.shelters.find(x => x.id === 3).needs.jackets.qty, 0);
    //     "Deliver anyway" (confirm) after a change: bundle 5 (12 blankets) to Night Shelter, need lowered to 3.
    await call('PUT', '/shelters/2/needs', { type: 'jackets', qty: 12 });
    await call('PUT', '/shelters/1/needs', { type: 'blankets', qty: 12 });
    assert.strictEqual((await call('POST', '/bundles/5/claim', { volunteer: 'Ravi' })).status, 200);
    const ravi = (await state()).runs.find(r => r.volunteer === 'Ravi');
    assert.strictEqual(ravi.shelterId, 1);
    await call('PUT', '/shelters/1/needs', { type: 'blankets', qty: 3 });
    assert.strictEqual((await call('POST', `/runs/${ravi.id}/deliver`, { volunteer: 'Ravi' })).body.code, 'NEED_CHANGED');
    assert.strictEqual((await call('POST', `/runs/${ravi.id}/deliver`, { volunteer: 'Ravi', confirm: true })).status, 200);
    assert.strictEqual((await state()).shelters.find(x => x.id === 1).needs.blankets.qty, 0);
    await call('PUT', '/shelters/3/needs', { type: 'jackets', qty: 10 });   // back as the later tests expect
    console.log('ok  need lowered mid-route -> delivery stopped, alternative offered; confirm delivers anyway');

    // 8. Input validation.
    assert.strictEqual((await call('POST', '/bundles', { point: '', type: 'blankets', qty: 5 })).status, 400);
    assert.strictEqual((await call('PUT', '/shelters/1/needs', { type: 'socks', qty: 5 })).status, 400);
    console.log('ok  bad input rejected');

    // 9. A cold night flags shelters that still need things; a fully covered shelter stays unflagged.
    await call('POST', '/shelters', { name: 'Covered Home', blankets: 0, jackets: 0 });
    assert.strictEqual((await call('POST', '/weather/simulate', { lowC: 2 })).status, 200);
    s = await state();
    assert.strictEqual(s.weather.cold, true);
    assert.strictEqual(s.weather.simulated, true);
    assert.strictEqual(s.shelters.find(x => x.name === 'Covered Home').coldUrgent, false);
    assert(s.shelters.filter(x => x.name !== 'Covered Home').every(x => x.coldUrgent));
    assert(s.activity.some(a => a.msg.startsWith('Cold night ahead')));
    // Adding a shelter with a name that already exists gives it new needs instead of a duplicate.
    const nShelters = s.shelters.length;
    await call('POST', '/shelters', { name: 'covered home', blankets: 7, jackets: 0 });
    s = await state();
    assert.strictEqual(s.shelters.length, nShelters);
    assert.strictEqual(s.shelters.find(x => x.name === 'Covered Home').needs.blankets.qty, 7);
    await call('POST', '/shelters', { name: 'Covered Home', blankets: 0, jackets: 0 });
    console.log('ok  re-adding a shelter updates it');
    console.log('ok  cold night flags shelters that still need things');

    // 10. Routing stays need-first on a cold night: 6 jackets go to Rain Basera (needs 12),
    //     not to urgent Night Shelter (needs 5).
    assert.strictEqual((await call('POST', '/bundles/2/claim', { volunteer: 'Frost' })).status, 200);
    s = await state();
    const frost = s.runs.find(r => r.volunteer === 'Frost');
    assert.strictEqual(frost.shelterName, 'Rain Basera');
    await call('POST', `/runs/${frost.id}/release`, { volunteer: 'Frost' });
    console.log('ok  routing stays need-first on a cold night');

    // 11. Stopping the simulation clears the flags; bad temperatures are rejected.
    await call('POST', '/weather/simulate', { lowC: null });
    s = await state();
    assert.strictEqual(s.weather.cold, false);
    assert(s.shelters.every(x => !x.coldUrgent));
    assert.strictEqual((await call('POST', '/weather/simulate', { lowC: 'cold' })).status, 400);
    assert.strictEqual((await call('POST', '/weather/simulate', { lowC: '' })).status, 400);
    console.log('ok  stopping the simulation clears cold-night flags');

    // 12. Claims expire: a claim not delivered in time goes back to the pool, and the volunteer may claim again.
    assert.strictEqual((await call('POST', '/bundles/3/claim', { volunteer: 'Slow' })).status, 200);
    s = await state();
    const slow = s.runs.find(r => r.volunteer === 'Slow');
    assert(slow.expiresAt && Date.parse(slow.expiresAt) > Date.now(), 'a claim carries its deadline');
    assert.strictEqual(await store.expireRuns(Date.now()), 0, 'nothing expires early');
    assert.strictEqual(await store.expireRuns(Date.now() + 2 * 3600e3), 1);
    s = await state();
    assert(!s.runs.some(r => r.volunteer === 'Slow'));
    assert.strictEqual(s.bundles.find(b => b.id === 3).status, 'AVAILABLE');
    assert.strictEqual((await call('POST', `/runs/${slow.id}/deliver`, { volunteer: 'Slow' })).status, 404, 'an expired run cannot be delivered');
    assert.strictEqual((await call('POST', '/bundles/3/claim', { volunteer: 'Slow' })).status, 200, 'the lock went with it');
    await call('POST', `/runs/${(await state()).runs.find(r => r.volunteer === 'Slow').id}/release`, { volunteer: 'Slow' });
    console.log('ok  an expired claim goes back to the pool and frees the volunteer');

    // 13. Audit trail: who did what, newest first, with the bundle, run and shelter; paged.
    const hist = (await call('GET', '/audit?limit=200')).body.items;
    const expiry = hist.find(a => a.action === 'expire');
    assert(expiry && expiry.actor === 'Slow' && expiry.bundleId === 3 && expiry.runId === slow.id);
    const edit = hist.find(a => a.action === 'set-need' && a.shelterId === 2 && a.to === 4);
    assert(edit && edit.from === 12, 'a need change records before and after');
    assert(hist.some(a => a.action === 'deliver-confirmed' && a.actor === 'Ravi'));
    assert(hist.every((a, i) => !i || hist[i - 1].id > a.id), 'newest first');
    const page2 = (await call('GET', `/audit?before=${hist[1].id}&limit=1`)).body.items;
    assert.strictEqual(page2[0].id, hist[2].id);
    console.log('ok  audit trail records actor, action and items, newest first');

    // 14. Conflict demo: two named volunteers claim one bundle at once; one wins, the claim is returned after.
    const duel = (await call('POST', '/demo/race', { bundleId: 3, names: ['Asha', 'Ben'] })).body;
    assert.strictEqual(duel.results.filter(r => r.outcome === 'won').length, 1);
    assert.strictEqual(duel.results.filter(r => r.outcome === 'lost').length, 1);
    assert.strictEqual(duel.holders, 1);
    assert.strictEqual((await state()).bundles.find(b => b.id === 3).status, 'AVAILABLE', 'the winner returned it');
    console.log('ok  conflict demo: one of two simultaneous claims wins');

    // 15. Roles: reading is open, volunteer routes need a signed-in user, coordinator routes need the group.
    const core = require('./core');
    const vol = { name: 'Vee', id: 'sub-vee', coordinator: false };
    assert.strictEqual((await core.dispatch('GET', '/rev', {}, null)).status, 200);
    assert.strictEqual((await core.dispatch('POST', '/bundles/1/claim', {}, null)).status, 401);
    assert.strictEqual((await core.dispatch('PUT', '/shelters/1/needs', { type: 'jackets', qty: 1 }, vol)).status, 403);
    assert.strictEqual((await core.dispatch('GET', '/audit', {}, vol)).status, 403);
    const own = await core.dispatch('POST', '/bundles/3/claim', { volunteer: 'Someone Else' }, vol);
    assert.strictEqual(own.status, 200);
    s = await state();
    const vee = s.runs.find(r => r.volunteerId === 'sub-vee');
    assert.strictEqual(vee.volunteer, 'Vee', 'the claim is the signed-in user, not the name in the body');
    assert.strictEqual((await core.dispatch('POST', `/runs/${vee.id}/release`, {}, { name: 'Vee', id: 'sub-other' })).status, 403,
      'same name, different account: not yours');
    assert.strictEqual((await core.dispatch('POST', `/runs/${vee.id}/release`, {}, vol)).status, 200);
    console.log('ok  roles: open reads, signed-in volunteers, coordinator-only actions; runs belong to accounts');

    // 16. Stock per collection point: donations of one type add up; one donation can bring both types;
    // volunteers take part of the stock; a returned part goes back in.
    const at = p => (await_s => await_s.bundles.filter(b => b.point === p));
    assert.strictEqual((await call('POST', '/bundles', { point: 'Depot', jackets: 10 })).status, 200);
    assert.strictEqual((await call('POST', '/bundles', { point: 'Depot', blankets: 4, jackets: 10 })).status, 200);
    assert.strictEqual((await call('POST', '/bundles', { point: 'Depot', blankets: 0, jackets: 0 })).status, 400);
    let depot = at('Depot')(await state());
    const jl = depot.filter(b => b.type === 'jackets' && b.status === 'AVAILABLE');
    assert.strictEqual(jl.length, 1, 'one jackets line at the place');
    assert.strictEqual(jl[0].qty, 20, '10 + 10 jackets shown as 20');
    assert.strictEqual(depot.find(b => b.type === 'blankets').qty, 4);
    assert.strictEqual((await call('POST', `/bundles/${jl[0].id}/claim`, { volunteer: 'Part', qty: 6 })).status, 200);
    depot = at('Depot')(await state());
    assert.strictEqual(depot.find(b => b.type === 'jackets' && b.status === 'AVAILABLE').qty, 14, 'taking 6 leaves 14 waiting');
    const part = (await state()).runs.find(r => r.volunteer === 'Part');
    assert.strictEqual(part.qty, 6);
    assert.strictEqual((await call('POST', `/bundles/${jl[0].id}/claim`, { volunteer: 'Greedy', qty: 15 })).status, 409, 'cannot take more than is left');
    await call('POST', `/runs/${part.id}/release`, { volunteer: 'Part' });
    depot = at('Depot')(await state());
    assert.deepStrictEqual(depot.filter(b => b.type === 'jackets').map(b => [b.qty, b.status]), [[20, 'AVAILABLE']], 'returned jackets go back into the line');
    // Two volunteers take 12 each from 20 at the same moment: only one can.
    const pair = await Promise.all(['P1', 'P2'].map(n => call('POST', `/bundles/${jl[0].id}/claim`, { volunteer: n, qty: 12 })));
    assert.deepStrictEqual(pair.map(r => r.status).sort(), [200, 409]);
    depot = at('Depot')(await state());
    assert.strictEqual(depot.find(b => b.type === 'jackets' && b.status === 'AVAILABLE').qty, 8, 'stock never counted twice');
    console.log('ok  stock per place: donations add up, both types at once, partial claims, returns fold back');

    console.log('\nAll backend tests passed');
  } finally {
    if (srv) srv.close();
    await deleteTables();
    console.log('..  deleted the test tables');
  }
  process.exit(0);
})().catch(e => { console.error('FAILED:', e.message); process.exit(1); });
