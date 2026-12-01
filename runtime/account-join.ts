import { ProtocolError, type AccountJoinOffer, type BindingScope } from '../protocol/types.ts';
import { opaqueToken, record, validChallengeId } from '../protocol/wire.ts';

/** Local cap on an unconfirmed challenge. The server-side expiry stays authoritative. */
export const challengeTtlMs = 120_000;
type Post = (path: string, init: RequestInit) => Promise<{ ok: boolean; json(): Promise<unknown> }>;
interface Challenge extends AccountJoinOffer { proof: string; used: boolean; timer?: ReturnType<typeof setTimeout> }

// Runtime-local half of account join. Holds the proof of at most one challenge, bound to one port
// instance/epoch. Proof and socket token are only ever sent to this origin's /p2/* endpoints.
export function createAccountJoin({ request = (path, init) => fetch(path, init), ttlMs = challengeTtlMs }:
  { request?: Post; ttlMs?: number } = {}) {
  let current: Challenge | null = null;
  // Bumped by every retire; a response that arrives under an older turn is late and discarded.
  let turn = 0;
  function post(path: '/p2/challenge' | '/p2/redeem' | '/p2/retire', body: Record<string, unknown>, signal?: AbortSignal) {
    return request(path, {
      method: 'POST', mode: 'same-origin', redirect: 'error', cache: 'no-store', credentials: 'omit',
      keepalive: path === '/p2/retire', headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body), ...(signal ? { signal } : {}),
    });
  }
  async function exchange(path: '/p2/challenge' | '/p2/redeem', body: Record<string, unknown>, signal: AbortSignal) {
    try {
      const response = await post(path, body, signal);
      if (!response.ok) return null;
      const data: unknown = await response.json();
      return record(data) ? data : null;
    } catch { return null; }
  }
  function release({ challengeId, instance, epoch, proof }: AccountJoinOffer & { proof: string }) {
    // Best effort: page teardown may drop it, and the server-side expiry still applies.
    try { void post('/p2/retire', { challengeId, instance, epoch, proof }).catch(() => undefined); } catch { /* ignored */ }
  }
  /** Manual disconnect, binding retire, expiry, supersession and session end all land here. */
  function retire() {
    turn++;
    const old = current;
    current = null;
    if (!old) return;
    clearTimeout(old.timer);
    release(old);
  }
  async function prepare(scope: BindingScope, signal: AbortSignal): Promise<AccountJoinOffer> {
    // A new prepare, for example after an account switch, supersedes any earlier challenge.
    retire();
    const mine = turn;
    const { instance, epoch } = scope;
    const data = await exchange('/p2/challenge', { instance, epoch }, signal);
    const challengeId = data?.challengeId, proof = data?.proof;
    const issued = validChallengeId(challengeId) && opaqueToken(proof);
    if (mine !== turn || signal.aborted) {
      if (issued) release({ challengeId, instance, epoch, proof });
      throw new ProtocolError('cancelled');
    }
    if (!issued) throw new ProtocolError('operation_failed');
    const entry: Challenge = { challengeId, instance, epoch, proof, used: false };
    entry.timer = setTimeout(() => { if (current === entry) retire(); }, ttlMs);
    current = entry;
    return { challengeId, instance, epoch };
  }
  /** Takes the proof synchronously. A stale, expired, foreign or reused challenge id fails closed. */
  function claim(challengeId: string, scope: BindingScope): (signal: AbortSignal) => Promise<string> {
    const entry = current;
    if (!entry || entry.used || entry.challengeId !== challengeId || entry.instance !== scope.instance || entry.epoch !== scope.epoch) {
      retire();
      throw new ProtocolError('invalid_state');
    }
    let proof: string | null = entry.proof;
    entry.used = true;
    clearTimeout(entry.timer);
    const mine = turn;
    return async signal => {
      const once = proof;
      proof = null;
      if (!once) throw new ProtocolError('invalid_state');
      const data = await exchange('/p2/redeem', { challengeId, proof: once, instance: entry.instance, epoch: entry.epoch }, signal);
      if (mine !== turn || signal.aborted) throw new ProtocolError('cancelled');
      const socketToken = data?.socketToken;
      if (!opaqueToken(socketToken)) throw new ProtocolError('operation_failed');
      return socketToken;
    };
  }
  return { prepare, claim, retire };
}
