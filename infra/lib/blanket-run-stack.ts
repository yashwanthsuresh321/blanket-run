import * as path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as apigw from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as amplify from 'aws-cdk-lib/aws-amplify';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, '..', '..');

// The app's tables are defined once, in ../../tables.js, and shared by the Express app, its tests and this stack.
type KeyDef = { name: string; type: 'S' | 'N' };
type TableDefs = Record<string, { partitionKey: KeyDef; sortKey?: KeyDef }>;
const { TABLES, DEFAULT_PREFIX, tableName } = createRequire(import.meta.url)(path.join(repoRoot, 'tables.js')) as {
  TABLES: TableDefs; DEFAULT_PREFIX: string; tableName: (table: string, prefix?: string) => string;
};
const attr = (k: KeyDef): dynamodb.Attribute =>
  ({ name: k.name, type: k.type === 'N' ? dynamodb.AttributeType.NUMBER : dynamodb.AttributeType.STRING });

const READ = ['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:Scan'];
// What store.js calls. TransactWriteItems has no IAM action of its own: each Put/Update/Delete in it
// is checked as that action.
const WRITE = [...READ, 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'];
// The app router also runs the coordinator's Reset demo data, which empties tables in batches.
const APP = [...WRITE, 'dynamodb:BatchWriteItem'];

export class BlanketRunStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // `cdk deploy -c tablePrefix=demo` or TABLE_PREFIX=demo gives a second, separate set of tables.
    const prefix = String(this.node.tryGetContext('tablePrefix') || process.env.TABLE_PREFIX || DEFAULT_PREFIX);
    if (!/^[A-Za-z0-9_.-]{1,200}$/.test(prefix)) throw new Error(`Bad table prefix "${prefix}"`);

    // Fixed names, so the local Express app finds the same tables with nothing but TABLE_PREFIX.
    // DESTROY so `cdk destroy` removes them (the default would keep them).
    const tables = Object.entries(TABLES).map(([name, def]) => new dynamodb.Table(this, `Table-${name}`, {
      tableName: tableName(name, prefix),
      partitionKey: attr(def.partitionKey),
      sortKey: def.sortKey && attr(def.sortKey),
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    }));
    const tableArns = tables.map(t => t.tableArn);

    // Each function is a small handler around the app's own store.js, bundled by esbuild on this machine
    // (no Docker). The AWS SDK is bundled too, so the Lambda runs the same SDK version as the tests.
    const logGroup = (name: string) => new logs.LogGroup(this, `${name}Logs`, {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const fn = (name: string, handler: string, actions: string[]) => {
      const f = new NodejsFunction(this, name, {
        entry: path.join(here, '..', 'lambda', 'api.mjs'),
        handler,
        // esbuild lives in infra/; it follows the import up to ../store.js and the SDK in the root node_modules.
        projectRoot: path.join(here, '..'),
        depsLockFilePath: path.join(here, '..', 'package-lock.json'),
        runtime: lambda.Runtime.NODEJS_24_X,
        architecture: lambda.Architecture.ARM_64,
        memorySize: 512,
        timeout: cdk.Duration.seconds(15),
        environment: { TABLE_PREFIX: prefix, NODE_OPTIONS: '--enable-source-maps' },
        bundling: { externalModules: [], minify: true, sourceMap: true },
        logGroup: logGroup(name),
      });
      f.addToRolePolicy(new iam.PolicyStatement({ actions, resources: tableArns }));
      return f;
    };

    // Load the demo data once, right after the tables exist, with the app's own seedIfEmpty(): it also sets
    // the id counters, and does nothing when the tables already hold data (so the local app and this agree).
    const seedFn = fn('SeedDemoData', 'seed', WRITE);
    const seeder = new cr.Provider(this, 'SeedProvider', { onEventHandler: seedFn, logGroup: logGroup('SeedProvider') });
    const seed = new cdk.CustomResource(this, 'DemoData', { serviceToken: seeder.serviceToken });
    tables.forEach(t => seed.node.addDependency(t));

    const api = new apigw.HttpApi(this, 'Api', {
      description: 'Blanket Run API',
      createDefaultStage: false,
      corsPreflight: {
        allowOrigins: ['*'],
        allowMethods: [apigw.CorsHttpMethod.GET, apigw.CorsHttpMethod.POST, apigw.CorsHttpMethod.PUT],
        allowHeaders: ['content-type'],
      },
    });
    // A public demo endpoint with no sign-in: cap the request rate so a stray script cannot run up a bill.
    // Open screens poll GET /api/rev every 2 seconds; the burst of 200 still lets the 50-claim race through at once.
    const stage = api.addStage('DefaultStage', {
      stageName: '$default',
      autoDeploy: true,
      throttle: { rateLimit: 50, burstLimit: 200 },
    });

    const routes: [string, apigw.HttpMethod, string, string, string[]][] = [
      ['ListBundles', apigw.HttpMethod.GET, '/bundles', 'list', READ],
      ['GetState', apigw.HttpMethod.GET, '/state', 'state', READ],
      ['ClaimBundle', apigw.HttpMethod.POST, '/bundles/{id}/claim', 'claim', WRITE],
      ['ReleaseRun', apigw.HttpMethod.POST, '/runs/{id}/release', 'release', WRITE],
    ];
    for (const [name, method, routePath, handler, actions] of routes) {
      api.addRoutes({
        path: routePath,
        methods: [method],
        integration: new HttpLambdaIntegration(`${name}Integration`, fn(name, handler, actions)),
      });
    }

    // The whole app API (core.js): every route the front end uses, coordinator actions included.
    const app = fn('AppApi', 'router', APP);
    api.addRoutes({
      path: '/api/{proxy+}',
      methods: [apigw.HttpMethod.GET, apigw.HttpMethod.POST, apigw.HttpMethod.PUT],
      integration: new HttpLambdaIntegration('AppApiIntegration', app),
    });

    // Tonight's low from Open-Meteo every 30 minutes, kept in the meta table for every screen.
    const tick = fn('WeatherCheck', 'tick', WRITE);
    new events.Rule(this, 'WeatherSchedule', {
      schedule: events.Schedule.rate(cdk.Duration.minutes(30)),
      targets: [new targets.LambdaFunction(tick)],
    });

    // The front end on Amplify Hosting (https). infra/deploy-frontend.mjs uploads public/ to the main branch,
    // with config.js pointing the page at this API.
    const web = new amplify.CfnApp(this, 'Web', {
      name: `${prefix}-web`,
      platform: 'WEB',
      customRules: [{ source: '/<*>', target: '/index.html', status: '404-200' }],
    });
    const branch = new amplify.CfnBranch(this, 'WebMain', { appId: web.attrAppId, branchName: 'main', stage: 'PRODUCTION' });

    new cdk.CfnOutput(this, 'WebUrl', { value: `https://${branch.branchName}.${web.attrDefaultDomain}`, description: 'The app on Amplify Hosting' });
    new cdk.CfnOutput(this, 'AmplifyAppId', { value: web.attrAppId, description: 'Used by deploy-frontend.mjs' });
    new cdk.CfnOutput(this, 'ApiUrl', { value: stage.url, description: 'Base URL of the API' });
    new cdk.CfnOutput(this, 'TablePrefix', { value: prefix, description: 'TABLE_PREFIX for the local app' });
    new cdk.CfnOutput(this, 'Region', { value: this.region, description: 'AWS_REGION for the local app' });
  }
}
