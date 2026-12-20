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
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { HttpUserPoolAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';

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

    // Sign-in: volunteers create their own account (email, name, password) in the app. A pre-sign-up trigger
    // confirms it straight away so a demo needs no email round trip. Coordinators are the "coordinators" group:
    //   aws cognito-idp admin-add-user-to-group --user-pool-id <UserPoolId> --username <email> --group-name coordinators
    const autoConfirm = new lambda.Function(this, 'AutoConfirm', {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(
        'exports.handler = async e => { e.response.autoConfirmUser = true; e.response.autoVerifyEmail = true; return e; };'),
      logGroup: logGroup('AutoConfirm'),
    });
    const users = new cognito.UserPool(this, 'Users', {
      userPoolName: `${prefix}-users`,
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      standardAttributes: { fullname: { required: true, mutable: true } },
      passwordPolicy: { minLength: 8, requireLowercase: false, requireUppercase: false, requireDigits: false, requireSymbols: false },
      accountRecovery: cognito.AccountRecovery.NONE,
      lambdaTriggers: { preSignUp: autoConfirm },
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const webClient = users.addClient('WebClient', {
      authFlows: { userPassword: true },
      generateSecret: false,
      preventUserExistenceErrors: true,
      idTokenValidity: cdk.Duration.hours(1),
      refreshTokenValidity: cdk.Duration.days(30),
    });
    new cognito.CfnUserPoolGroup(this, 'Coordinators', {
      userPoolId: users.userPoolId, groupName: 'coordinators', description: 'May log donations, change needs and run the demo tools',
    });
    // Admins can do what coordinators do, and choose who is a coordinator. Make someone an admin with:
    //   aws cognito-idp admin-add-user-to-group --user-pool-id <UserPoolId> --username <email> --group-name admins
    new cognito.CfnUserPoolGroup(this, 'Admins', {
      userPoolId: users.userPoolId, groupName: 'admins', description: 'May make people coordinators or remove them',
    });

    const api = new apigw.HttpApi(this, 'Api', {
      description: 'Blanket Run API',
      createDefaultStage: false,
      corsPreflight: {
        allowOrigins: ['*'],
        allowMethods: [apigw.CorsHttpMethod.GET, apigw.CorsHttpMethod.POST, apigw.CorsHttpMethod.PUT],
        allowHeaders: ['content-type', 'authorization'],
      },
    });
    // Cap the request rate so a stray script cannot run up a bill. Open screens poll GET /api/rev every
    // 2 seconds; the conflict demo's 50 claims run inside one request.
    const stage = api.addStage('DefaultStage', {
      stageName: '$default',
      autoDeploy: true,
      throttle: { rateLimit: 50, burstLimit: 200 },
    });

    // The whole app API (core.js), one function. Reading the state is open to everyone; every other route
    // needs a valid Cognito token, and core.js checks the coordinators group for coordinator routes.
    const app = fn('AppApi', 'router', APP);
    // Admins list accounts and move people in and out of the coordinators group (people.js).
    app.addEnvironment('USER_POOL_ID', users.userPoolId);
    app.addToRolePolicy(new iam.PolicyStatement({
      actions: ['cognito-idp:ListUsers', 'cognito-idp:ListUsersInGroup', 'cognito-idp:AdminAddUserToGroup', 'cognito-idp:AdminRemoveUserFromGroup'],
      resources: [users.userPoolArn],
    }));
    const appIntegration = new HttpLambdaIntegration('AppApiIntegration', app);
    const signedIn = new HttpUserPoolAuthorizer('SignedIn', users, { userPoolClients: [webClient] });
    for (const open of ['/api/state', '/api/rev'])
      api.addRoutes({ path: open, methods: [apigw.HttpMethod.GET], integration: appIntegration });
    api.addRoutes({
      path: '/api/{proxy+}',
      methods: [apigw.HttpMethod.GET, apigw.HttpMethod.POST, apigw.HttpMethod.PUT],
      integration: appIntegration,
      authorizer: signedIn,
    });

    // Every 5 minutes: release claims that ran out of time, and read tonight's low from Open-Meteo when the
    // last reading is 30 minutes old. Both are kept in the tables, for every screen.
    const tick = fn('Tick', 'tick', WRITE);
    new events.Rule(this, 'TickSchedule', {
      schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
      targets: [new targets.LambdaFunction(tick)],
    });

    // The front end on Amplify Hosting (https). infra/deploy-frontend.mjs uploads public/ to the main branch,
    // with config.js pointing the page at this API and the sign-in.
    const web = new amplify.CfnApp(this, 'Web', {
      name: `${prefix}-web`,
      platform: 'WEB',
      customRules: [{ source: '/<*>', target: '/index.html', status: '404-200' }],
    });
    const branch = new amplify.CfnBranch(this, 'WebMain', { appId: web.attrAppId, branchName: 'main', stage: 'PRODUCTION' });

    new cdk.CfnOutput(this, 'WebUrl', { value: `https://${branch.branchName}.${web.attrDefaultDomain}`, description: 'The app on Amplify Hosting' });
    new cdk.CfnOutput(this, 'AmplifyAppId', { value: web.attrAppId, description: 'Used by deploy-frontend.mjs' });
    new cdk.CfnOutput(this, 'ApiUrl', { value: stage.url, description: 'Base URL of the API' });
    new cdk.CfnOutput(this, 'UserPoolId', { value: users.userPoolId, description: 'Cognito user pool (add coordinators here)' });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: webClient.userPoolClientId, description: 'Used by the page to sign in' });
    // Deploy on push: GitHub Actions in this repository signs in to AWS with OpenID Connect (no stored keys) and
    // may only use CDK's own deploy roles and publish to this Amplify app. Off unless -c githubRepo=owner/name.
    const repo = this.node.tryGetContext('githubRepo') || process.env.GITHUB_REPO;
    // githubRepoIds: "<owner id>/<repository id>" from api.github.com/repos/<owner>/<name> (owner.id and id).
    const ids = String(this.node.tryGetContext('githubRepoIds') || '*/*').split('/');
    if (repo) {
      const github = new iam.OpenIdConnectProvider(this, 'GitHubOidc', {
        url: 'https://token.actions.githubusercontent.com', clientIds: ['sts.amazonaws.com'],
      });
      const deployer = new iam.Role(this, 'GitHubDeploy', {
        roleName: `${prefix}-github-deploy`,
        maxSessionDuration: cdk.Duration.hours(1),
        assumedBy: new iam.WebIdentityPrincipal(github.openIdConnectProviderArn, {
          StringEquals: { 'token.actions.githubusercontent.com:aud': 'sts.amazonaws.com' },
          // Repositories made after July 2026 put the owner and repository IDs in the subject (owner@id/repo@id).
          StringLike: { 'token.actions.githubusercontent.com:sub': [
            `repo:${repo}:ref:refs/heads/main`,
            `repo:${repo.split('/')[0]}@${ids[0]}/${repo.split('/')[1]}@${ids[1]}:ref:refs/heads/main`,
          ] },
        }),
      });
      deployer.addToPolicy(new iam.PolicyStatement({
        actions: ['sts:AssumeRole'], resources: [`arn:aws:iam::${this.account}:role/cdk-*`],
      }));
      deployer.addToPolicy(new iam.PolicyStatement({
        actions: ['amplify:CreateDeployment', 'amplify:StartDeployment', 'amplify:GetJob'],
        resources: [`${web.attrArn}/*`, web.attrArn],
      }));
      deployer.addToPolicy(new iam.PolicyStatement({ actions: ['cloudformation:DescribeStacks'], resources: [this.stackId] }));
      new cdk.CfnOutput(this, 'GitHubDeployRoleArn', { value: deployer.roleArn, description: 'AWS_DEPLOY_ROLE for .github/workflows/deploy.yml' });
    }
    new cdk.CfnOutput(this, 'TablePrefix', { value: prefix, description: 'TABLE_PREFIX for the local app' });
    new cdk.CfnOutput(this, 'Region', { value: this.region, description: 'AWS_REGION for the local app' });
  }
}
