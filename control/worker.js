import { createRemoteJWKSet, jwtVerify } from 'jose';
const TTL = 90;
const json = (data, status = 200) => new Response(JSON.stringify(data), {status, headers: {'content-type': 'application/json', 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type, x-protocol', 'access-control-allow-methods': 'GET, POST, OPTIONS'}});
const digest = async value => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), b => b.toString(16).padStart(2, '0')).join('');
const random = () => Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
const validId = x => typeof x === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(x);
const enabled = env => env.RELEASE_ENABLED === 'true';
const jwksByTeam = new Map();
async function isAdmin(request, env, testKeyResolver) {
  const issuer = env.ACCESS_TEAM_DOMAIN;
  const audience = env.ACCESS_AUD;
  const emails = typeof env.ACCESS_EMAIL_ALLOWLIST === 'string' ? env.ACCESS_EMAIL_ALLOWLIST.split(',').map(s => s.trim().toLowerCase()).filter(Boolean) : [];
  if (typeof issuer !== 'string' || !/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(issuer) || typeof audience !== 'string' || !audience.trim() || !emails.length) return false;
  const token = request.headers.get('cf-access-jwt-assertion');
  if (!token || token.length > 8192) return false;
  try {
    let resolver = testKeyResolver;
    if (!resolver) {
      resolver = jwksByTeam.get(issuer);
      if (!resolver) { resolver = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`)); jwksByTeam.set(issuer, resolver); }
    }
    const {payload} = await jwtVerify(token, resolver, {issuer, audience, algorithms:['RS256'], requiredClaims:['exp','iat','email']});
    return typeof payload.email === 'string' && emails.includes(payload.email.toLowerCase());
  } catch { return false; }
}

export async function handle(request, env, now = Math.floor(Date.now() / 1000), testKeyResolver) {
  const url = new URL(request.url), path = url.pathname;
  if (request.method === 'POST' && Number(request.headers.get('content-length')) > 2048) return json({error:'too_large'}, 413);
  if (path.startsWith('/admin/')) {
    const origin = request.headers.get('origin');
    if ((origin && origin !== url.origin) || request.headers.get('content-type')?.split(';')[0] !== 'application/json')
      return json({error:'forbidden'}, 403);
    if (!await isAdmin(request, env, testKeyResolver)) return json({error:'unauthorized'}, 401);
    if (request.method !== 'POST' || !['/admin/invites','/admin/revoke'].includes(path)) return json({error:'not_found'}, 404);
    let body;
    try { body = await request.json(); } catch { return json({error:'invalid_json'}, 400); }
    if (!body || !validId(body.shopId)) return json({error:'invalid_shop_id'}, 400);
    if (path === '/admin/invites') {
      const invite = random(), expiresAt = now + 86400;
      await env.DB.prepare('INSERT INTO invites(hash, shop_id, expires_at) VALUES (?, ?, ?)').bind(await digest(invite), body.shopId, expiresAt).run();
      return json({invite, expiresAt});
    }
    await env.DB.batch([
      env.DB.prepare('UPDATE devices SET revoked_at = ? WHERE shop_id = ? AND revoked_at IS NULL').bind(now, body.shopId),
      env.DB.prepare('UPDATE invites SET used_at = ? WHERE shop_id = ? AND used_at IS NULL').bind(now, body.shopId),
      env.DB.prepare('UPDATE leases SET expires_at = 0 WHERE shop_id = ?').bind(body.shopId)
    ]);
    return json({ok:true});
  }
  if (request.method === 'OPTIONS') return json({});
  if (path === '/healthz' && request.method === 'GET') return json({ok: true});
  if (path === '/v1/release' && request.method === 'GET') return json({enabled: enabled(env), minProtocol: Number(env.MIN_PROTOCOL || 1)});
  let body = {};
  if (request.method === 'POST') {
    try { body = await request.json(); if (!body || typeof body !== 'object' || Array.isArray(body)) throw 0; } catch { return json({error: 'invalid_json'}, 400); }
  }
  if (path === '/v1/activate' && request.method === 'POST') {
    if (!enabled(env)) return json({error:'disabled'}, 503);
    if (typeof body.invite !== 'string' || !/^[a-f0-9]{64}$/.test(body.invite)) return json({error:'invalid_invite'}, 400);
    const inviteHash = await digest(body.invite), token = random(), tokenHash = await digest(token);
    // The conditional insert and invite consumption execute together as a D1 transaction.
    const results = await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO devices(token_hash, shop_id, created_at)
        SELECT ?, shop_id, ? FROM invites WHERE hash = ? AND used_at IS NULL AND expires_at > ?`).bind(tokenHash, now, inviteHash, now),
      env.DB.prepare(`UPDATE invites SET used_at = ? WHERE hash = ? AND used_at IS NULL AND EXISTS (SELECT 1 FROM devices WHERE token_hash = ?)`).bind(now, inviteHash, tokenHash)
    ]);
    if (!results[0].meta.changes) return json({error:'invalid_invite'}, 409);
    return json({token});
  }
  const match = /^Bearer ([a-f0-9]{64})$/.exec(request.headers.get('authorization') || '');
  if (!match) return json({error:'unauthorized'}, 401);
  const tokenHash = await digest(match[1]);
  const device = await env.DB.prepare('SELECT shop_id FROM devices WHERE token_hash = ? AND revoked_at IS NULL').bind(tokenHash).first();
  if (!device) return json({error:'unauthorized'}, 401);
  if (path === '/v1/device' && request.method === 'GET') return json({shopId:device.shop_id});
  if (path === '/v1/device/revoke' && request.method === 'POST') {
    await env.DB.batch([
      env.DB.prepare('UPDATE devices SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').bind(now, tokenHash),
      env.DB.prepare('UPDATE leases SET expires_at = 0 WHERE token_hash = ?').bind(tokenHash)
    ]);
    return json({ok:true});
  }
  if (request.method === 'POST' && ['/v1/calls/acquire','/v1/calls/renew','/v1/calls/release'].includes(path)) {
    const protocol = request.headers.get('x-protocol');
    if (!protocol || !/^\d+$/.test(protocol) || Number(protocol) < Number(env.MIN_PROTOCOL || 1)) return json({error:'protocol_unsupported'}, 426);
    if (!validId(body.callId)) return json({error:'invalid_call_id'}, 400);
    if (path !== '/v1/calls/release' && !enabled(env)) return json({error:'disabled'}, 503);
    if (path === '/v1/calls/acquire') {
      const row = await env.DB.prepare(`INSERT INTO leases(shop_id, token_hash, call_id, generation, expires_at)
        SELECT ?, ?, ?, 1, ? WHERE EXISTS (SELECT 1 FROM devices WHERE token_hash = ? AND revoked_at IS NULL)
        ON CONFLICT(shop_id) DO UPDATE SET token_hash = excluded.token_hash, call_id = excluded.call_id,
          generation = CASE WHEN leases.expires_at > ? AND leases.token_hash = excluded.token_hash AND leases.call_id = excluded.call_id THEN leases.generation ELSE leases.generation + 1 END,
          expires_at = CASE WHEN leases.expires_at > ? AND leases.token_hash = excluded.token_hash AND leases.call_id = excluded.call_id THEN leases.expires_at ELSE excluded.expires_at END
        WHERE leases.expires_at <= ? OR (leases.token_hash = excluded.token_hash AND leases.call_id = excluded.call_id)
        RETURNING generation, expires_at`).bind(device.shop_id, tokenHash, body.callId, now + TTL, tokenHash, now, now, now).first();
      if (!row) return json({error:'lease_busy'}, 409);
      return json({generation:row.generation, ttl:Math.max(0, row.expires_at - now)});
    }
    if (!Number.isSafeInteger(body.generation) || body.generation < 1) return json({error:'invalid_generation'}, 400);
    if (path === '/v1/calls/renew') {
      const row = await env.DB.prepare(`UPDATE leases SET expires_at = ? WHERE shop_id = ? AND token_hash = ? AND call_id = ? AND generation = ? AND expires_at > ? AND EXISTS (SELECT 1 FROM devices WHERE token_hash = ? AND revoked_at IS NULL) RETURNING generation`).bind(now + TTL, device.shop_id, tokenHash, body.callId, body.generation, now, tokenHash).first();
      return row ? json({generation:row.generation, ttl:TTL}) : json({error:'lease_lost'}, 409);
    }
    // A repeated release is successful, but cannot touch a newer fenced lease.
    await env.DB.prepare('UPDATE leases SET expires_at = 0 WHERE shop_id = ? AND token_hash = ? AND call_id = ? AND generation = ?').bind(device.shop_id, tokenHash, body.callId, body.generation).run();
    return json({ok:true});
  }
  return json({error:'not_found'}, 404);
}
export default {fetch(request, env) { return handle(request, env).catch(() => json({error:'internal_error'}, 500)); }};
