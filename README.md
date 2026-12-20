# Blanket Run

Volunteers turn donated blankets and jackets into deliveries for night shelters. Coordinators log donations and shelter needs. Every open screen updates within two seconds.

**Live app:** https://main.d29m9b8g8l62tp.amplifyapp.com

## What it does

**Volunteers** (sign in with a Cognito account):

- See the stock waiting at each collection point, merged per place and type. They can claim all of a bundle or only part of it.
- The app picks the shelter that needs that item most, after counting what is already on the way. The run ticket shows the pickup, the drop-off, the distance and the claim deadline. It also lists other shelters that still need the same item, nearest first.
- A claim must be delivered within 45 minutes (`CLAIM_MINUTES`). Otherwise it goes back to the pool by itself.
- When a coordinator changes a need mid-route, the volunteer is alerted and can re-route with one tap or deliver anyway.
- Slide to mark the run delivered. Returning a bundle puts it back for someone else.
- The map shows the volunteer's route along real roads, in gold, from the free public [OSRM](https://project-osrm.org) router. If routing is slow or down, the line is drawn straight until the route arrives.

**Coordinators** (members of the Cognito `coordinators` group):

- **Log a donation**: a place, plus blankets, jackets or both. Places used before are offered as chips. Stock logged at the same place is added to what is already waiting there.
- **Add a shelter**: name, needs, urgent flag and location. If the name already exists (any capitalisation), that shelter gets the new needs instead of a duplicate.
- **Shelters**: change any need with − / +, and every volunteer on the road is told at once. A shelter disappears from the lists and the map once it needs nothing and nothing is on the way. Adding it again with a need brings it back.
- **Map**: pickups, shelters, urgent shelters and every run on the road. Places without coordinates can be pinned by tapping the map. Mouse wheel and trackpad zoom the map, not the page.
- **History**: every claim, delivery, return, expiry and change, with who did it. Filter it, load older events, or download it as CSV.
- **Weather**: the night's low for Delhi from [Open-Meteo](https://open-meteo.com). At or below 8 °C, shelters that still need something are tagged "Cold night", and volunteers see a banner.
- **Demo tools**:
  - **Two volunteers, one bundle**: Asha and Ben claim the same bundle at the same moment.
  - **Race test**: 2 to 200 simulated volunteers claim one bundle at once. Exactly one should win, and the test claim is returned afterwards.
  - **Cold-night simulation**: pretend tonight is colder. Every screen says the reading is simulated.
  - **Reset**: puts the demo data back. It asks for confirmation first.

## Architecture (AWS, ap-south-1)

```
browser ── Amplify Hosting (public/index.html)
   │
   ├── Cognito user pool ── sign in / sign up (USER_PASSWORD_AUTH), "coordinators" group
   │
   └── API Gateway HTTP API ── GET /api/state, /api/rev ──────────┐ open to everyone
                           └── ANY /api/{proxy+} (Cognito JWT) ──┤
                                                                  ▼
                                    Lambda "router" (infra/lambda/api.mjs → core.js → store.js)
                                                                  │
   EventBridge, every 5 min ── Lambda "tick" (expire claims, forecast) ──┤
                                                                  ▼
                 DynamoDB: blanket-run-bundles, -runs, -shelters, -activity, -meta
```

| Part | File | Notes |
|---|---|---|
| API | `core.js` | Every route and its role check, the weather and the cold-night flags. The same code runs on Lambda and in `server.js` |
| Data | `store.js` | Every DynamoDB read and write (AWS SDK v3) |
| Tables | `tables.js` | The five tables' names and keys, shared with the CDK app |
| Front end | `public/index.html` | Single page, vanilla JS, Tailwind CDN, Lucide icons, Leaflet with OpenStreetMap tiles |
| AWS stack | `infra/lib/blanket-run-stack.ts` | Tables, Lambdas, HTTP API, Cognito, schedule, Amplify app, GitHub deploy role |
| Lambda entry | `infra/lambda/api.mjs` | Connects `core.js` to API Gateway, the schedule and the one-time seed |
| Local server | `server.js` | Express, for `npm start` against the same tables (no Cognito: a name box instead) |
| Tests | `test.js`, `infra/test/api.test.mjs` | Backend tests on throwaway tables; Lambda handler tests with a fake store |

**No double claims.** A claim is one DynamoDB transaction, and its bundle update only goes through while the bundle is still waiting:

```js
{ Update: { TableName: 'blanket-run-bundles', Key: { id },
            UpdateExpression: 'SET #s = :claimed, claimedBy = :v',
            ConditionExpression: '#s = :available' } }
```

The same transaction writes two more items: the volunteer's lock item (`attribute_not_exists`, so each volunteer has at most one active run) and the run itself. All three happen or none do. If the condition fails, the API answers `409 ALREADY_CLAIMED` ("Too late").

**Where the data lives**: five on-demand DynamoDB tables.

| Table | Key | Holds |
|---|---|---|
| `blanket-run-bundles` | `id` | stock: place, type, quantity, coordinates, AVAILABLE / CLAIMED / DELIVERED / MERGED |
| `blanket-run-runs` | `id` | every claim: volunteer, bundle, shelter, deadline, ACTIVE / DONE / CANCELLED, alert |
| `blanket-run-shelters` | `id` | name, urgent flag, coordinates, blankets and jackets needed (with a version per need) |
| `blanket-run-activity` | `feed` + `id` | the activity feed and the full history |
| `blanket-run-meta` | `pk` | id counters, volunteer locks, the weather reading and the change counter |

**Live updates without a server**: every change moves a counter in the meta table. Open screens poll `GET /api/rev` every 2 seconds (every 15 while the tab is hidden) and load the full state only when it moved.

**A need changed mid-route**: each shelter need has a version that every coordinator edit moves, and a run remembers the version it was routed with. If the version moved and the shelter now needs less, delivery answers `409 NEED_CHANGED` with the best alternative. The volunteer can re-route or deliver anyway.

## API

| Method | Path | Who |
|---|---|---|
| GET | `/api/state`, `/api/rev` | everyone |
| POST | `/api/bundles/:id/claim` `{qty?}` | volunteer |
| POST | `/api/runs/:id/deliver` `{confirm?}` / `reroute` / `release` | volunteer (own run only) |
| POST | `/api/bundles` `{point, blankets, jackets, lat?, lon?}` | coordinator |
| PUT | `/api/places` `{kind, id, name, lat, lon}` | coordinator |
| PUT | `/api/shelters/:id/needs` `{type, qty}` | coordinator |
| POST | `/api/shelters` `{name, blankets, jackets, urgent, lat?, lon?}` | coordinator |
| GET | `/api/audit?limit&before` | coordinator |
| POST | `/api/weather/check`, `/api/weather/simulate` `{lowC}` (`null` stops) | coordinator |
| POST | `/api/demo/race` `{bundleId, count \| names}`, `/api/reset` | coordinator (demo) |

## Deploy

**Automatic**: every push to `main` runs [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml). It runs the tests, deploys the CDK stack, then publishes `public/` to Amplify Hosting. It signs in to AWS through GitHub's OpenID Connect, so no AWS keys are stored in GitHub. The stack creates that role itself.

**By hand** (Node 18+, AWS CLI 2.32+):

```bash
aws login                 # pick region ap-south-1
npm install               # repo root: store.js and the AWS SDK it uses
cd infra && npm install
npx cdk bootstrap         # once per account and region
npm run deploy            # the stack, then the front end; prints WebUrl and ApiUrl
npm run deploy:web        # only the front end
```

**Make someone a coordinator**: they create an account in the app, then run

```bash
aws cognito-idp admin-add-user-to-group --user-pool-id <UserPoolId> --username <email> --group-name coordinators
```

**Remove everything**: `npm run destroy` in `infra/`.

**Cost**: a few cents for a hackathon's traffic. HTTP API, Lambda and on-demand DynamoDB are charged per request; Cognito, Amplify and the routing and weather services cost nothing at this size.

## Run and test locally

The local server uses the same DynamoDB tables, so deploy the stack first and sign in to AWS.

```bash
npm install
npm start                 # http://localhost:3000
npm test                  # backend tests on throwaway blanket-run-test-* tables, including 20 simultaneous claims
cd infra && npm test      # Lambda handler tests with a fake store (no AWS needed)
cd infra && npm run race  # 50 claims on one bundle against the live API: exactly one wins
```

| Setting | Default | Meaning |
|---|---|---|
| `AWS_REGION` | `ap-south-1` | Region of the tables |
| `TABLE_PREFIX` | `blanket-run` | Table names are `<prefix>-bundles` and so on |
| `CLAIM_MINUTES` | `45` | Time to deliver before a claim goes back to the pool |
| `WEATHER_PLACE`, `WEATHER_LAT`, `WEATHER_LON` | `Delhi`, `28.61`, `77.21` | Where the forecast is read |
| `COLD_NIGHT_C` | `8` | A low at or below this, in °C, is a cold night |
| `WEATHER` | on | `off` skips the forecast |

## Known limits

- Screens learn about changes by polling every 2 seconds, not by push.
- Each request scans the tables whole: fine for one city's drive, not for thousands of bundles.
- One forecast point for the whole drive.
- Road routes use the public OSRM demo server, which has no uptime guarantee. That is why the map keeps the straight-line fallback.
