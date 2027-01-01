// One call at a time for each shop. The access service gives a lease for 90 seconds, renewed every 30. A renewal that
// merely fails is tried again while the lease lasts; one that is refused ends translation at once. A connection that
// is replaced in the middle of a call keeps the lease it had.
import { request, AccessError } from './access.js';

const RENEW_EVERY = 30_000;
const RETRY_EVERY = 5_000;
const MARGIN = 2_000; // stop this long before the service would give the shop away
const KEEP = 3_000; // after the last connection leaves, in case another follows

/** The words background.js knows for why a hosted translator turns a connection away. */
export function refusal(status) {
  if (status === 409) return 'in_use';
  if (status === 426) return 'update';
  if ([400, 401, 403, 404, 410, 503].includes(status)) return 'access_ended';
  return null; // the service or the internet is in trouble: try again
}

/** `id` names this computer's lease: the same again after Chrome restarts the worker, so it isn't "in use" by itself. */
export function createLease({ send = request, now = () => Date.now(), id = async () => crypto.randomUUID() } = {}) {
  let held = null; // { token, callId, generation, expires, members, timer, release }
  let getting = null;
  let releasing = Promise.resolve();

  function end(lease) {
    clearTimeout(lease.timer);
    clearTimeout(lease.release);
    if (held === lease) held = null;
  }

  function release(lease) {
    end(lease);
    releasing = send('calls/release', lease.token, { callId: lease.callId, generation: lease.generation }).then(() => {}, () => {}); // else it expires
  }

  function schedule(lease, wait) {
    lease.timer = setTimeout(() => renew(lease), Math.max(0, Math.min(wait, lease.expires - now())));
  }

  async function renew(lease) {
    if (held !== lease) return;
    const tell = (what, ...args) => {
      const members = [...lease.members];
      end(lease);
      for (const member of members) member[what](...args);
    };
    if (now() >= lease.expires) return tell('lost');
    const sent = now();
    try {
      const reply = await send('calls/renew', lease.token, { callId: lease.callId, generation: lease.generation });
      if (held !== lease) return;
      if (reply.generation !== lease.generation || !(reply.ttl > 0)) return tell('lost');
      lease.expires = sent + reply.ttl * 1000 - MARGIN;
      schedule(lease, RENEW_EVERY);
    } catch (error) {
      if (held !== lease) return;
      const reason = error instanceof AccessError ? refusal(error.status) : null;
      // 409 here: this lease ran out, as while the computer slept. A new one may be free.
      if (error.status === 409) tell('lost');
      else if (reason) tell('refused', reason);
      else schedule(lease, RETRY_EVERY);
    }
  }

  async function acquire(token) {
    await releasing; // a release that arrived late would take the new lease with it
    const callId = await id(); // nothing of WhatsApp's is sent
    const sent = now();
    const reply = await send('calls/acquire', token, { callId });
    if (!Number.isSafeInteger(reply.generation) || !(reply.ttl > 0)) throw Error('bad_reply');
    const lease = { token, callId, generation: reply.generation, expires: sent + reply.ttl * 1000 - MARGIN, members: new Set() };
    held = lease;
    // A lease taken again has only what was left of it.
    schedule(lease, Math.min(RENEW_EVERY, (lease.expires - sent) / 2));
    return lease;
  }

  return {
    /**
     * Resolves with a function that gives the lease back, or with why the shop was turned away. Rejects when the
     * service can't be asked. `member.refused(reason)` or `member.lost()` is called if it ends while held.
     */
    async join(token, member) {
      if (held && (held.token !== token || now() >= held.expires)) release(held);
      let lease = held;
      if (!lease) {
        try {
          getting ??= acquire(token).finally(() => { getting = null; });
          lease = await getting;
        } catch (error) {
          const reason = error instanceof AccessError ? refusal(error.status) : null;
          if (reason) return reason;
          throw error;
        }
      }
      clearTimeout(lease.release);
      lease.members.add(member);
      return () => {
        if (!lease.members.delete(member) || lease.members.size || held !== lease) return;
        lease.release = setTimeout(() => release(lease), KEEP);
      };
    },
  };
}
