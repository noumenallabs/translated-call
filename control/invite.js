#!/usr/bin/env node
// Generate the credential locally. An operator applies only the generated SQL with authenticated Wrangler.
import { randomBytes, createHash } from 'node:crypto';
const shop = process.argv[2];
if (!shop || !/^[A-Za-z0-9_-]{1,128}$/.test(shop)) { console.error('Usage: node invite.js SHOP_ID'); process.exit(1); }
const invite = randomBytes(32).toString('hex');
const hash = createHash('sha256').update(invite).digest('hex');
const expires = Math.floor(Date.now() / 1000) + 86400;
console.log(`Invite (share privately once): ${invite}\nExpires at: ${new Date(expires * 1000).toISOString()}\nSQL (contains no invite):\nINSERT INTO invites(hash, shop_id, expires_at) VALUES ('${hash}', '${shop}', ${expires});`);
