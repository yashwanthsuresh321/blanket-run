# Blanket Run

Volunteers turn donated blankets and jackets into deliveries. Coordinators log donations and shelter requests. Everything updates live across browsers.

## Run it

The app keeps its data in Amazon DynamoDB, so it needs an AWS account even on a laptop:

1. Sign in to AWS: `aws login` (or `aws sso login --profile <name>` and `export AWS_PROFILE=<name>`), region `ap-south-1`.
2. Create the five `blanket-run-*` tables by deploying the CDK app in `infra/` (see [Running on AWS](#running-on-aws)).
3. Start the app. It loads the demo data on its first start.

```bash
npm install
npm start          # http://localhost:3000
npm test           # backend tests on throwaway tables, including 20 simultaneous claims
```

`npm test` creates its own `blanket-run-test-<time>-*` tables and deletes them when it finishes, so it needs permission to create and delete DynamoDB tables; it never touches the app's tables. Needs Node 18+ (tested on 26) and an internet connection in the browser (Tailwind, the Anek font and Lucide load from CDNs).

Open the app in two browser windows, enter a different name in each (Volunteer tab), and try:

1. Both press **Claim** on the same bundle: one wins, the other gets "Too late".
2. In a third window, open **Coordinator** and set a shelter's need to 0 while a volunteer is on the road. The volunteer gets an alert and a one-tap re-route.
3. Log a new donation and watch it appear on every volunteer screen.
4. In **Coordinator**, open **Demo tools** → **Race test**: 50 simulated volunteers claim the same bundle at once. Exactly one gets it, and the test claim is returned afterwards.
5. In **Demo tools**, press **Simulate a 3°C night**. Shelters that still need something get a "Cold night" tag and volunteers see a cold-night banner.

The 3-minute demo video script, with a shot list and a setup checklist, is in [docs/demo-video.md](docs/demo-video.md).

## How it works

| Part | File | Notes |
|---|---|---|
| API | `core.js` | Every route, the weather and the cold-night flags; served by Lambda on AWS and by `server.js` locally |
| Local server | `server.js` | Express: serves `public/` and `core.js` for `npm start` |
| Data | `store.js` | Every DynamoDB read and write (AWS SDK v3) |
| Tables | `tables.js` | The five tables' names and keys, shared with the CDK app in `infra/` |
| Front end | `public/index.html` | Single page, vanilla JS, Tailwind CDN, Lucide icons |
| Tests | `test.js` | Concurrency, ownership, alerts, re-route, validation, cold nights |

**The key line** (no double claiming): a claim is one DynamoDB transaction, and its bundle update only goes through while the bundle is still waiting:

```js
{ Update: { TableName: 'blanket-run-bundles', Key: { id },
            UpdateExpression: 'SET #s = :claimed, claimedBy = :v',
            ConditionExpression: '#s = :available' } }
```

The same transaction writes the volunteer's lock item (`attribute_not_exists`, so each volunteer has at most one active run) and the run itself; all three happen or none do. If the bundle's condition fails, someone else got there first and the API answers `409 ALREADY_CLAIMED`. Claims that collide on the same bundle at the same instant are retried and then answered the same way.

**Where the data lives**: five on-demand DynamoDB tables, named `<TABLE_PREFIX>-<table>`:

| Table | Key | Holds |
|---|---|---|
| `blanket-run-bundles` | `id` | donations: place, type, quantity, AVAILABLE / CLAIMED / DELIVERED, who claimed it |
| `blanket-run-runs` | `id` | every claim: volunteer, bundle, destination shelter, ACTIVE / DONE / CANCELLED, alert |
| `blanket-run-shelters` | `id` | name, urgent flag, blankets and jackets needed |
| `blanket-run-activity` | `feed` + `id` | the activity log; one query returns the newest 25 |
| `blanket-run-meta` | `pk` | id counters, and one lock item per volunteer with an active run |

The weather reading and a change counter (`counter:rev`) are kept in the meta table too, so nothing lives in a server's memory: each open screen asks `GET /api/rev` every 2 seconds and reloads only when it moved. Each browser keeps the volunteer's name and last view in localStorage.

**Shelter changes**: after every change the server re-checks each active run. If a shelter no longer needs what a volunteer is carrying, the run gets an alert with the best alternative shelter. Volunteers are sent to the shelter with the most remaining need, after subtracting what is already on the way; a shelter marked urgent wins only when two shelters need the same amount.

**Cold nights**: every 30 minutes the server reads the lowest temperature for the next 24 hours from [Open-Meteo](https://open-meteo.com) (free, no key, worldwide). At or below the cold-night threshold, every shelter that still needs something is flagged "Cold night": it is listed first after urgent shelters, volunteers see a banner with what is still short, and the activity feed records the change. Routing does not change, because every shelter a bundle could go to already needs something. Coordinators can simulate a night's low for a demo; the panel always says when the reading is simulated.

| Setting | Default | Meaning |
|---|---|---|
| `AWS_REGION` | `ap-south-1` | Region of the DynamoDB tables |
| `AWS_PROFILE` | AWS default | Which signed-in AWS profile to use |
| `TABLE_PREFIX` | `blanket-run` | Table names are `<prefix>-bundles`, `<prefix>-runs`, and so on |
| `WEATHER_PLACE` | `Delhi` | Name shown in the app |
| `WEATHER_LAT`, `WEATHER_LON` | `28.61`, `77.21` | Where the forecast is read |
| `COLD_NIGHT_C` | `8` | A low at or below this, in °C, is a cold night |
| `WEATHER` | on | Set to `off` to skip the forecast (no network calls) |

## API

| Method | Path | Who |
|---|---|---|
| GET | `/api/state` | everyone |
| GET | `/api/rev` (polled every 2 s) | everyone |
| POST | `/api/bundles/:id/claim` `{volunteer}` | volunteer |
| POST | `/api/runs/:id/deliver` / `reroute` / `release` `{volunteer}` | volunteer (own run only) |
| POST | `/api/bundles` `{point,type,qty}` | coordinator |
| PUT | `/api/shelters/:id/needs` `{type,qty}` | coordinator |
| POST | `/api/shelters` `{name,blankets,jackets,urgent}` | coordinator |
| POST | `/api/weather/check` | coordinator |
| POST | `/api/weather/simulate` `{lowC}` (`null` stops) | coordinator, demo |
| POST | `/api/reset` | demo only |

## Moving to AWS (for the hackathon story)

| Here | On AWS |
|---|---|
| `public/index.html` | Done: Amplify Hosting (https) |
| Express routes | Done: API Gateway + one Lambda (`core.js`) |
| Data | Done: DynamoDB, five tables (see Where the data lives) |
| No double claims | Done: `TransactWriteItems` with `ConditionExpression: #s = :available` |
| Live updates | Done without a server: screens poll a change counter. Next: API Gateway WebSockets or AppSync for push |
| Alert on shelter change | DynamoDB Streams → Lambda → SNS |
| 30-minute forecast check | EventBridge Scheduler → Lambda → Open-Meteo → DynamoDB |
| Cold-night banner | AppSync subscription; texts via AWS End User Messaging (Amazon Pinpoint support ended 30 Oct 2026) |
| Name box | Cognito sign-in |

## Running on AWS

The CDK app in `infra/` creates the app's DynamoDB tables, puts the whole API on API Gateway and Lambda, checks the weather every 30 minutes with an EventBridge schedule, and hosts the front end on Amplify Hosting. The local Express app and the Lambdas share the same tables and the same data layer (`store.js`), so a claim made on either side shows up on both.

```
                     API Gateway (HTTP API, 25 req/s, bursts of 100)
client ──HTTPS──▶    ├─ GET  /bundles             ▶ Lambda list    ┐
                     ├─ GET  /state               ▶ Lambda state   │   store.js   ┌─▶ blanket-run-bundles
                     ├─ POST /bundles/{id}/claim  ▶ Lambda claim   ├─────────────▶├─▶ blanket-run-runs
                     └─ POST /runs/{id}/release   ▶ Lambda release ┘              ├─▶ blanket-run-shelters
local app (npm start) ──────────────────────────────────────────────────────────▶├─▶ blanket-run-activity
                                                                                  └─▶ blanket-run-meta
```

- **Tables**: five on-demand tables, defined once in `tables.js` and named `<TABLE_PREFIX>-<table>` (prefix `blanket-run` by default). The stack creates them with those exact names and loads the demo data once with the app's own `seedIfEmpty()`.
- **The claim** is one DynamoDB transaction ([`store.js`](store.js)). It contains three writes:
  - the bundle update, with `ConditionExpression: #s = :available`, which replaces the SQL `UPDATE ... WHERE status='AVAILABLE'`;
  - the volunteer's one-active-run lock;
  - the new run.

  A failed bundle condition becomes `409 {code: "ALREADY_CLAIMED"}`, the same reply as the local API.
- **The Lambdas** ([`infra/lambda/api.mjs`](infra/lambda/api.mjs)) do what the matching Express routes do, including re-checking active runs after every claim or release. They are bundled with esbuild on your machine, so no Docker is needed.
- **Live updates** need no server: every change writes an activity note, which also moves a change counter in the meta table. Open screens poll `GET /api/rev` (one small read) every 2 seconds, every 15 while the tab is hidden, and load the full state only when it moved.
- **A need changed mid-route**: each shelter need has a version, `v`, that every coordinator edit moves, and a run remembers the version it was routed with. If the version moved and the shelter now needs less than the volunteer carries, delivery answers `409 NEED_CHANGED` with what the shelter needs now and the shelter that needs it most instead; the volunteer can re-route or deliver anyway (`confirm: true`). The delivery itself is a conditional write on that version, so an edit made at the same instant is caught too.
- **The front end** is `public/` on Amplify Hosting. `npm run deploy` uploads it after the stack, with a `config.js` that points the page at the API Gateway URL (`npm run deploy:web` uploads only the front end).
- **Permissions**: the GET functions may only read. Claim and release may read, put, update and delete items, only in these five tables.

**Deploy** (Node 18+, AWS CLI 2.32+):

```bash
brew install awscli
aws login                 # opens the browser; pick region ap-south-1 (Mumbai) when asked
npm install               # repo root: store.js and the AWS SDK it uses
cd infra && npm install
npx cdk bootstrap         # once per account and region
npm run deploy            # the stack, then the front end; prints WebUrl (https, Amplify) and ApiUrl
```

Deploy before the first `npm start`: the stack creates the tables, and the app only reads and writes them. For a second, separate copy, use `npm run deploy -- -c tablePrefix=demo2` and run the local app with `TABLE_PREFIX=demo2`.

**Race test**: 50 volunteers claim the same bundle at once against the live API. The script then checks the tables for exactly one winner and one run, and the winner returns the bundle:

```bash
npm run race              # or: node race.mjs --url <ApiUrl> --bundle 1 --count 50
```

New AWS accounts often run only 10 Lambda functions at once. Claims refused by that limit, or answered `503 BUSY`, never changed anything. The script sends them again and reports how many it re-sent.

**Remove everything**: `npm run destroy` (in `infra/`) deletes the API, the functions, all five tables with their data, and the logs. `cdk bootstrap` leaves a small `CDKToolkit` stack (an S3 bucket and IAM roles). If no other CDK app uses it, delete it in the CloudFormation console after emptying its bucket.

**Cost**: a few cents for a hackathon's worth of traffic. HTTP API is about $1 per million requests. Lambda and on-demand DynamoDB are charged per request, and demo traffic stays within Lambda's free tier. Logs are kept for one week.

**Tests**: `cd infra && npm test` checks the Lambda handlers' replies with a fake store. `npx cdk synth` builds the stack and bundles the functions.

## Known limits of this prototype

- No real sign-in: a volunteer is just a name. Anyone typing the same name acts as that person.
- The coordinator tab is open to everyone.
- Needs AWS to run: there is no offline mode.
- Screens learn about changes by polling every 2 seconds, not by push.
- Each request reads the tables whole with strongly consistent scans: fine for one city's drive, not for thousands of bundles.
- One forecast point for the whole drive; shelters have no coordinates of their own.
- The race test runs from one browser, which sends at most about six requests at a time; the guarantee comes from the conditional write, not from the timing.
