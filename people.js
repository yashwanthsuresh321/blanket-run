// Admins manage who is a coordinator. Accounts live in the Cognito user pool, so this talks to Cognito
// directly; it only works on AWS, where the stack sets USER_POOL_ID and allows these calls.
const {
  CognitoIdentityProviderClient, ListUsersCommand, ListUsersInGroupCommand,
  AdminAddUserToGroupCommand, AdminRemoveUserFromGroupCommand,
} = require('@aws-sdk/client-cognito-identity-provider');

const COORDINATORS = 'coordinators', ADMINS = 'admins';
let client;
const idp = () => (client ??= new CognitoIdentityProviderClient({}));
const pool = () => {
  const id = process.env.USER_POOL_ID;
  if (!id) throw Object.assign(new Error('Managing people needs the AWS sign-in, which this server does not have.'), { code: 'NO_ACCOUNTS', status: 501 });
  return id;
};
const attr = (u, n) => ((u.Attributes || u.UserAttributes || []).find(a => a.Name === n) || {}).Value || '';

// ListUsers pages with PaginationToken, ListUsersInGroup with NextToken.
async function inGroup(UserPoolId, GroupName) {
  const names = new Set();
  let NextToken;
  do {
    const r = await idp().send(new ListUsersInGroupCommand({ UserPoolId, GroupName, NextToken }));
    (r.Users || []).forEach(u => names.add(u.Username));
    NextToken = r.NextToken;
  } while (NextToken);
  return names;
}
async function listUsers(UserPoolId) {
  const out = [];
  let PaginationToken;
  do {
    const r = await idp().send(new ListUsersCommand({ UserPoolId, PaginationToken }));
    out.push(...(r.Users || []));
    PaginationToken = r.PaginationToken;
  } while (PaginationToken);
  return out;
}

// Everyone with an account, with their role: admin, coordinator or volunteer. Admins first, then by name.
async function people() {
  const UserPoolId = pool();
  const [users, coords, admins] = await Promise.all([listUsers(UserPoolId), inGroup(UserPoolId, COORDINATORS), inGroup(UserPoolId, ADMINS)]);
  const rank = { admin: 0, coordinator: 1, volunteer: 2 };
  return {
    people: users.map(u => ({
      username: u.Username, sub: attr(u, 'sub'), name: attr(u, 'name'), email: attr(u, 'email'), since: u.UserCreateDate,
      role: admins.has(u.Username) ? 'admin' : coords.has(u.Username) ? 'coordinator' : 'volunteer',
    })).sort((a, b) => rank[a.role] - rank[b.role] || (a.name || a.email).localeCompare(b.name || b.email)),
  };
}

// Make someone a coordinator, or take it away. Admins keep their role; only the AWS console changes admins.
async function setCoordinator({ username, on }, who, note) {
  const UserPoolId = pool();
  const users = await listUsers(UserPoolId);
  const u = users.find(x => x.Username === username);
  if (!u) throw Object.assign(new Error('No such account.'), { code: 'NOT_FOUND', status: 404 });
  if ((await inGroup(UserPoolId, ADMINS)).has(username))
    throw Object.assign(new Error('Admins are always coordinators.'), { code: 'BAD_INPUT', status: 400 });
  const Cmd = on ? AdminAddUserToGroupCommand : AdminRemoveUserFromGroupCommand;
  await idp().send(new Cmd({ UserPoolId, Username: username, GroupName: COORDINATORS }));
  const label = attr(u, 'name') || attr(u, 'email');
  await note(on ? `${who.name} made ${label} a coordinator` : `${who.name} removed ${label} as a coordinator`, label);
  return { username, role: on ? 'coordinator' : 'volunteer' };
}

module.exports = { people, setCoordinator };
