import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { handle } from '../worker.js';

const hash = s => createHash('sha256').update(s).digest('hex');
function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0001_init.sql', import.meta.url), 'utf8'));
  const DB = {
    prepare(sql) { return {bind(...args) { return {
      async first() { return db.prepare(sql).get(...args) ?? null; },
      async run() { return this.runSync(); },
      runSync() { return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}}; }
    }; }}; },
    async batch(stmts) { db.exec('BEGIN'); try { const results = stmts.map(stmt => stmt.runSync()); db.exec('COMMIT'); return results; } catch (e) { db.exec('ROLLBACK'); throw e; } }
  };
  return {db, env:{DB, RELEASE_ENABLED:'true', MIN_PROTOCOL:'1'}};
}
async function req(env, path, {body, token, now=1000, method} = {}) {
  const res = await handle(new Request('https://control.test' + path, {method:method || (body ? 'POST' : 'GET'), headers:{'x-protocol':'1', ...(token ? {authorization:`Bearer ${token}`} : {}), ...(body ? {'content-type':'application/json'} : {})}, ...(body ? {body:JSON.stringify(body)} : {})}), env, now);
  return {status:res.status, body:await res.json()};
}
function seed(db, shop, invite, expires=87400) { db.prepare('INSERT INTO invites(hash,shop_id,expires_at) VALUES(?,?,?)').run(hash(invite),shop,expires); }

test('single-use invite, one active device, fencing, revocation and switch', async () => {
  const {db,env} = setup(); const invite = 'a'.repeat(64); seed(db,'shop',invite);
  const activated = await req(env,'/v1/activate',{body:{invite}}); assert.equal(activated.status,200); const {token} = activated.body;
  assert.equal((await req(env,'/v1/activate',{body:{invite}})).status,409);
  seed(db,'shop','b'.repeat(64)); assert.equal((await req(env,'/v1/activate',{body:{invite:'b'.repeat(64)}})).status,409);
  const first = await req(env,'/v1/calls/acquire',{token,body:{callId:'one'}}); assert.deepEqual(first.body,{generation:1,ttl:90});
  assert.deepEqual((await req(env,'/v1/calls/acquire',{token,body:{callId:'one'}})).body,first.body);
  assert.equal((await req(env,'/v1/calls/acquire',{token,body:{callId:'two'}})).status,409);
  const second = await req(env,'/v1/calls/acquire',{token,body:{callId:'two'},now:1090}); assert.equal(second.body.generation,2);
  assert.equal((await req(env,'/v1/calls/renew',{token,body:{callId:'one',generation:1},now:1091})).status,409);
  await req(env,'/v1/calls/release',{token,body:{callId:'one',generation:1},now:1091});
  assert.equal((await req(env,'/v1/calls/acquire',{token,body:{callId:'three'},now:1091})).status,409);
  env.RELEASE_ENABLED='false'; assert.equal((await req(env,'/v1/calls/renew',{token,body:{callId:'two',generation:2}})).status,503);
  assert.equal((await req(env,'/v1/release')).body.enabled,false);
  await req(env,'/v1/device/revoke',{token,body:{}}); assert.equal((await req(env,'/v1/device',{token})).status,401);
  env.RELEASE_ENABLED='true'; assert.equal((await req(env,'/v1/activate',{body:{invite:'b'.repeat(64)}})).status,200);
});

test('racing activations and acquisitions admit only one winner', async () => {
  const {db,env} = setup(); const invite='c'.repeat(64); seed(db,'shop',invite);
  const activations=await Promise.all(Array.from({length:20},()=>req(env,'/v1/activate',{body:{invite}})));
  assert.equal(activations.filter(r=>r.status===200).length,1); const token=activations.find(r=>r.status===200).body.token;
  const acquisitions=await Promise.all(Array.from({length:20},(_,i)=>req(env,'/v1/calls/acquire',{token,body:{callId:`call${i}`}})));
  assert.equal(acquisitions.filter(r=>r.status===200).length,1);
});

test('accelerated 25-shop 24-hour lease simulation', async () => {
  const {db,env}=setup(); const tokens=[];
  for(let i=0;i<25;i++) { const invite=i.toString(16).padStart(64,'0'); seed(db,`s${i}`,invite,100000); tokens.push((await req(env,'/v1/activate',{body:{invite}})).body.token); }
  for(let hour=0;hour<24;hour++) for(let i=0;i<25;i++) {
    const token=tokens[i], now=1000+hour*3600, callId=`h${hour}`;
    const acquired=await req(env,'/v1/calls/acquire',{token,body:{callId},now}); assert.equal(acquired.status,200);
    for(let offset=30;offset<3600;offset+=30) assert.equal((await req(env,'/v1/calls/renew',{token,body:{callId,generation:acquired.body.generation},now:now+offset})).status,200);
    assert.equal((await req(env,'/v1/calls/release',{token,body:{callId,generation:acquired.body.generation},now:now+3599})).status,200);
  }
});

test('expired invites and protocol minimum are enforced', async () => {
  const {db,env}=setup(); const expired='d'.repeat(64); seed(db,'expired',expired,1000);
  assert.equal((await req(env,'/v1/activate',{body:{invite:expired},now:1000})).status,409);
  const invite='e'.repeat(64); seed(db,'valid',invite); const token=(await req(env,'/v1/activate',{body:{invite}})).body.token;
  env.MIN_PROTOCOL='2';
  assert.equal((await req(env,'/v1/calls/acquire',{token,body:{callId:'x'}})).status,426);
  assert.equal((await req(env,'/v1/release')).body.minProtocol,2);
});

test('Access admin JWT authentication, invite and shop revoke', async () => {
  const {generateKeyPair, SignJWT} = await import('jose');
  const {publicKey, privateKey} = await generateKeyPair('RS256');
  const other = await generateKeyPair('RS256');
  const {db,env} = setup();
  Object.assign(env, {ACCESS_TEAM_DOMAIN:'https://test-team.cloudflareaccess.com', ACCESS_AUD:'audience', ACCESS_EMAIL_ALLOWLIST:'admin@example.com'});
  const issue = async ({issuer=env.ACCESS_TEAM_DOMAIN, audience='audience', email='admin@example.com', expiration='5m', key=privateKey}={}) => new SignJWT({email}).setProtectedHeader({alg:'RS256'}).setIssuer(issuer).setAudience(audience).setIssuedAt().setExpirationTime(expiration).sign(key);
  const admin = async (path, token, body={shopId:'shop'}) => {
    const request = new Request('https://control.test'+path, {method:'POST',headers:{'content-type':'application/json',...(token ? {'cf-access-jwt-assertion':token} : {})},body:JSON.stringify(body)});
    const response = await handle(request,env,1000,async () => publicKey);
    return {status:response.status,body:await response.json()};
  };
  const token=await issue();
  assert.equal((await admin('/admin/invites',null)).status,401);
  for (const invalid of [await issue({audience:'wrong'}), await issue({issuer:'https://wrong.cloudflareaccess.com'}), await issue({email:'other@example.com'}), await issue({expiration:'-1s'}), await issue({key:other.privateKey})]) assert.equal((await admin('/admin/invites',invalid)).status,401);
  const saved=env.ACCESS_AUD; delete env.ACCESS_AUD; assert.equal((await admin('/admin/invites',token)).status,401); env.ACCESS_AUD=saved;
  const invite=(await admin('/admin/invites',token)).body; assert.equal(invite.expiresAt,87400);
  assert.equal(db.prepare('SELECT count(*) AS n FROM invites WHERE hash=?').get(hash(invite.invite)).n,1);
  const activation=await req(env,'/v1/activate',{body:{invite:invite.invite}}); assert.equal(activation.status,200);
  const spare = (await admin('/admin/invites',token)).body.invite;
  assert.equal((await admin('/admin/revoke',token)).status,200);
  assert.equal((await req(env,'/v1/activate',{body:{invite:spare}})).status,409);
  assert.equal((await req(env,'/v1/device',{token:activation.body.token})).status,401);
});
