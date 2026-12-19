// Blanket Run – local server for `npm start`: the front end in public/ plus the same API that runs on Lambda.
// Every route lives in core.js; this file only connects it to Express. Data lives in DynamoDB (store.js,
// tables in tables.js). On AWS, Amplify Hosting serves public/ and one Lambda serves core.js instead.
const express = require('express');
const path = require('path');
const store = require('./store');
const core = require('./core');
const { tableName } = require('./tables');

const PORT = process.env.PORT || 3000;

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
// Locally there is no sign-in: the name typed in the page is the volunteer, and everyone may coordinate.
// On AWS the user comes from the Cognito token instead (infra/lambda/api.mjs).
app.use('/api', async (req, res) => {
  const name = req.body && req.body.volunteer;
  const user = { name: name || 'Coordinator', id: null, coordinator: true };
  const { status, body } = await core.dispatch(req.method, req.path, req.body, user, req.query);
  res.status(status).json(body);
});

// Plain-language reasons the app cannot reach its tables, for the startup message.
function explain(e) {
  if (e.name === 'ResourceNotFoundException')
    return `DynamoDB table ${tableName('shelters')} was not found in ${store.region()}. Deploy the tables (see infra/) or set TABLE_PREFIX and AWS_REGION.`;
  if (e.name === 'CredentialsProviderError' || /credential/i.test(e.message))
    return 'No AWS credentials found. Sign in (for example `aws login`) and set AWS_PROFILE if you use a named profile.';
  if (e.name === 'UnrecognizedClientException' || e.name === 'ExpiredTokenException')
    return 'The AWS credentials were rejected or have expired. Sign in again.';
  return e.message;
}

async function start() {
  await store.seedIfEmpty();
  app.listen(PORT, () => console.log(`Blanket Run on http://localhost:${PORT} (DynamoDB ${tableName('*')} in ${store.region()})`));
  // Every minute: release claims that ran out of time; read the forecast when it is 30 minutes old.
  const tick = () => core.tick().catch(e => console.error('tick:', e.message));
  tick(); setInterval(tick, 60 * 1000);
}
if (require.main === module) start().catch(e => { console.error('Blanket Run could not start:', explain(e)); process.exit(1); });
module.exports = app;
