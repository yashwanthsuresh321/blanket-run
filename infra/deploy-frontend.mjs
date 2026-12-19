// Uploads the front end (../public) to Amplify Hosting, the "main" branch of the app the stack created.
// Run after `npm run deploy`, which writes cdk-outputs.json: `npm run deploy:web`.
// config.js in the upload points the page at the API Gateway URL; locally it stays empty (same origin).
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync, strToU8 } from 'fflate';
import { AmplifyClient, CreateDeploymentCommand, StartDeploymentCommand, GetJobCommand } from '@aws-sdk/client-amplify';

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, '..', 'public');
const outputs = JSON.parse(readFileSync(path.join(here, 'cdk-outputs.json'), 'utf8')).BlanketRun;
const { AmplifyAppId: appId, ApiUrl: apiUrl, WebUrl: webUrl, Region: region } = outputs;
if (!appId || !apiUrl) throw new Error('cdk-outputs.json has no AmplifyAppId or ApiUrl. Run `npm run deploy` first.');

const files = {};
const walk = dir => readdirSync(dir).forEach(name => {
  const full = path.join(dir, name);
  if (statSync(full).isDirectory()) return walk(full);
  files[path.relative(publicDir, full).split(path.sep).join('/')] = readFileSync(full);
});
walk(publicDir);
const auth = outputs.UserPoolId ? { region, userPoolId: outputs.UserPoolId, clientId: outputs.UserPoolClientId } : null;
files['config.js'] = strToU8(`window.BLANKET_API = ${JSON.stringify(apiUrl.replace(/\/$/, ''))};\n` +
  `window.BLANKET_AUTH = ${JSON.stringify(auth)};\n`);
const zip = zipSync(files);

const amplify = new AmplifyClient({ region });
const { jobId, zipUploadUrl } = await amplify.send(new CreateDeploymentCommand({ appId, branchName: 'main' }));
const put = await fetch(zipUploadUrl, { method: 'PUT', body: zip, headers: { 'Content-Type': 'application/zip' } });
if (!put.ok) throw new Error(`Upload failed: HTTP ${put.status}`);
await amplify.send(new StartDeploymentCommand({ appId, branchName: 'main', jobId }));
process.stdout.write(`Deploying ${Object.keys(files).length} files to Amplify`);
for (;;) {
  await new Promise(r => setTimeout(r, 3000));
  const { job } = await amplify.send(new GetJobCommand({ appId, branchName: 'main', jobId }));
  const status = job.summary.status;
  if (status === 'SUCCEED') { console.log(`\nLive at ${webUrl}`); break; }
  if (['FAILED', 'CANCELLED'].includes(status)) throw new Error(`\nAmplify deployment ${status}`);
  process.stdout.write('.');
}
