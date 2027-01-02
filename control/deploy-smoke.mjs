// Only anonymous, non-billable control endpoints. Never send a real activation or audio.
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
const { CONTROL_ORIGIN: origin, RELEASE_ENABLED: enabled } = process.env;
assert.ok(/^https:\/\/[a-z0-9.-]+$/.test(origin));
assert.ok(['true', 'false'].includes(enabled));
async function get(path) {
  const res = await fetch(origin + path, {redirect:'error',signal:AbortSignal.timeout(6000)});
  if (!res.ok) throw Error('Unexpected HTTP status ' + res.status);
  return res;
}
for (let i = 0; i < 6; i++) {
  try {
    assert.equal((await (await get('/healthz')).json()).ok,true);
    const release = await (await get('/v1/release')).json();
    assert.equal(release.enabled, enabled === 'true');
    assert.equal(release.minProtocol,1);
    assert.match(await (await get('/privacy')).text(), /Call translation/);
    break;
  } catch (error) {
    if (i === 5) throw error;
    await wait(5000);
  }
}
