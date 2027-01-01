// Generate a transient, environment-specific config; never interpolate credentials.
import { readFileSync, writeFileSync } from 'node:fs';
const target = process.argv[2];
const id = process.env.D1_DATABASE_ID;
const enabled = process.env.RELEASE_ENABLED;
if (!['staging','production'].includes(target)) throw Error('Expected staging or production');
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id || '')) throw Error('D1_DATABASE_ID must be a UUID');
if (!['true','false'].includes(enabled)) throw Error('RELEASE_ENABLED must be true or false');
let config = readFileSync('control/wrangler.toml','utf8');
const marker = `REPLACE_WITH_${target.toUpperCase()}_DATABASE_ID`;
if (config.split(marker).length !== 2) throw Error('Expected exactly one database placeholder');
config = config.replace(marker, id);
const section = new RegExp(`(\\[env\\.${target}\\]\\n[\\s\\S]*?RELEASE_ENABLED = ")false(")`);
if (!section.test(config)) throw Error('Expected disabled release variable in environment');
config = config.replace(section, `$1${enabled}$2`);
const accessNames = ['ACCESS_TEAM_DOMAIN','ACCESS_AUD','ACCESS_EMAIL_ALLOWLIST'];
const accessValues = accessNames.map(name => process.env[name] || '');
if (accessValues.some(Boolean)) {
  const [team, audience, emails] = accessValues;
  if (!/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.cloudflareaccess\.com$/.test(team) || !/^[A-Za-z0-9_-]{1,256}$/.test(audience) || !emails.split(',').every(email => /^[^\s,@]+@[^\s,@]+\.[^\s,@]+$/.test(email.trim()))) throw Error('Invalid or incomplete Access configuration');
  const sectionVars = new RegExp(`(\\[env\\.${target}\\][\\s\\S]*?vars = \\{[^}]*)(\\})`);
  if (!sectionVars.test(config)) throw Error('Expected environment variables');
  config = config.replace(sectionVars, (_, prefix, suffix) => prefix.trimEnd() + ', ' + accessNames.map((name, i) => `${name} = ${JSON.stringify(accessValues[i])}`).join(', ') + ' ' + suffix);
}
writeFileSync('control/wrangler.deploy.toml', config, {mode:0o600});
