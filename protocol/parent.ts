import { ProtocolError, type AccountJoinOffer, type Command, type ErrorCode, type ProtocolVersion, type RuntimeSnapshot } from './types.ts';
import { accountJoinCapability, rtcNegotiationCapability, closeTransfers, confirmationError, exact, validImageUrl, defaultTimeout, duration, errorCode, lease, positive, protocol, record,
  protocolVersion, requireOrigin, scoped, send, uuid, validCapabilities, validCommand, validJoinOffer, validState, type Scope } from './wire.ts';

interface Options {
  frame: HTMLIFrameElement;
  runtimeOrigin: string;
  onState(state: RuntimeSnapshot | null): void;
  onError?(code: ErrorCode): void;
  timeoutMs?: number;
  /** Independently configured exact HTTPS image URLs; missing entries project to null. */
  approvedImageUrls?: readonly string[];
  /** Explicit protocol opt-in. Include 2 and/or 1 to allow older runtimes. */
  versions?: readonly ProtocolVersion[];
  /** Offered in the probe. Omit for the original v1 wire; ['account-join/1'] enables account join if the runtime grants it. */
  capabilities?: readonly string[];
}
const clients = new WeakMap<HTMLIFrameElement, () => void>();
interface RequestOptions { signal?: AbortSignal; timeoutMs?: number }
interface Reply { state: RuntimeSnapshot; join?: AccountJoinOffer }
const isAccount = (command: Command) => command.type === 'prepareAccountJoin' || command.type === 'connectAccount';
export function createHubClient({frame,runtimeOrigin,onState,onError,timeoutMs = defaultTimeout,capabilities = [],versions = [1],approvedImageUrls = []}: Options) {
  const hostWindow = window;
  requireOrigin(runtimeOrigin);
  if (!duration(timeoutMs)) throw new RangeError('Invalid timeout');
  if (!validCapabilities(capabilities) || capabilities.some(c => c !== accountJoinCapability && c !== rtcNegotiationCapability)) throw new RangeError('Unsupported capability');
  if (!Array.isArray(versions) || !versions.length || [...versions].some(v => !protocolVersion(v))) {
    throw new RangeError('Unsupported protocol version');
  }
  const versionOffer = [...new Set(versions)];
  const offer = [...capabilities];
  if (!Array.isArray(approvedImageUrls) || !approvedImageUrls.every(validImageUrl))
    throw new RangeError('Invalid approved image URL');
  const displayUrls = new Set(approvedImageUrls);
  function publicState(state: RuntimeSnapshot): RuntimeSnapshot {
    if (!state.serverImages) return state;
    const {bannerUrl, hostButtonIconUrl} = state.serverImages;
    return {...state, serverImages:{
      bannerUrl:bannerUrl !== null && displayUrls.has(bannerUrl) ? bannerUrl : null,
      hostButtonIconUrl:hostButtonIconUrl !== null && displayUrls.has(hostButtonIconUrl) ? hostButtonIconUrl : null,
    }};
  }
  clients.get(frame)?.();
  const pending = new Map<number, {command: Command; generation: number; resolve(reply: Reply): void; reject(code: ErrorCode): void}>();
  let current: {port: MessagePort; scope: Scope; close(): void} | undefined;
  // Capabilities the runtime granted for the current binding only.
  let agreed: string[] = [];
  let epoch = 0;
  let sequence = 0;
  let generation: number | null = null;
  let disposed = false;
  let challenge: string | null = null;
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;
  function post(payload: Record<string, unknown>, ports: MessagePort[] = []) {
    frame.contentWindow?.postMessage({protocol, ...payload}, runtimeOrigin, ports);
  }
  function stopHandshake() { clearTimeout(handshakeTimer); challenge = null; }
  function retire(code: ErrorCode) {
    stopHandshake();
    const old = current;
    current = undefined;
    generation = null;
    agreed = [];
    old?.close();
    for (const op of pending.values()) op.reject(code);
    onState(null);
  }
  function armDeadline() {
    clearTimeout(handshakeTimer);
    handshakeTimer = setTimeout(() => { retire('timeout'); onError?.('timeout'); }, timeoutMs);
  }
  function probe() {
    if (disposed || !frame.contentWindow) return;
    if (!challenge) { challenge = crypto.randomUUID(); armDeadline(); }
    post({kind:'probe', versions:versionOffer, challenge, ...(offer.length ? {capabilities:offer} : {})});
  }
  function load() { retire('retired'); probe(); }
  function bind(instance: string, version: ProtocolVersion, granted: string[]) {
    const nonce = challenge;
    challenge = null;
    const scope = {version, instance, epoch:++epoch};
    agreed = [...granted];
    const pair = new MessageChannel();
    const port = pair.port1;
    sequence = 0;
    function lost() {
      if (current?.port !== port) return;
      retire('retired');
      onError?.('retired');
      probe();
    }
    const watchdog = lease(() => send(port, scope, {kind:'ping'}), lost);
    current = {port, scope, close() {
      watchdog.stop();
      port.onmessage = null;
      port.onmessageerror = null;
      port.removeEventListener('close', lost);
      try { send(port, scope, {kind:'retire'}); } finally { port.close(); }
    }};
    port.onmessage = event => {
      if (event.ports.length) { closeTransfers(event); return; }
      const m = event.data;
      if (current?.port !== port || !scoped(m, scope)) return;
      if (m.kind === 'ping') { watchdog.heard(); send(port, scope, {kind:'pong'}); return; }
      if (m.kind === 'pong') { watchdog.heard(); return; }
      if (m.kind === 'retire') { lost(); return; }
      if (m.kind === 'state' && (version !== 3 || exact(m, ['v','instance','epoch','kind','state'])) && validState(m.state, version, granted)) {
        if (generation !== null && m.state.sessionGeneration < generation) return;
        clearTimeout(handshakeTimer);
        generation = m.state.sessionGeneration;
        onState(publicState(m.state));
      }
      if (m.kind !== 'reply' || !positive(m.id)) return;
      const op = pending.get(m.id);
      if (!op) return;
      if (version === 3) {
        const keys = ['v','instance','epoch','kind','id','ok', m.ok === true ? 'state' : 'code'];
        if (m.ok === true && op.command.type === 'prepareAccountJoin') keys.push('join');
        if (!exact(m, keys)) { op.reject('operation_failed'); return; }
      }
      if (m.ok === false && errorCode(m.code)) {
        op.reject(generation !== null && op.generation < generation ? 'retired' : m.code);
        return;
      }
      if (m.ok === true && validState(m.state, version, granted)) {
        if (generation !== null && m.state.sessionGeneration < generation) { op.reject('retired'); return; }
        const mismatch = confirmationError(op.command, op.generation, m.state);
        if (mismatch) { op.reject(mismatch); return; }
        // A prepare reply must carry the offer for this exact binding; other replies carry none.
        const join = op.command.type === 'prepareAccountJoin' ? m.join : undefined;
        if (op.command.type === 'prepareAccountJoin' && !validJoinOffer(join, scope)) { op.reject('operation_failed'); return; }
        generation = m.state.sessionGeneration;
        const state = publicState(m.state);
        op.resolve({state, ...(validJoinOffer(join, scope) ? {join:{challengeId:join.challengeId, instance:scope.instance, epoch:scope.epoch}} : {})});
        onState(state);
      }
    };
    port.onmessageerror = lost;
    port.addEventListener('close', lost);
    try { post({kind:'bind',v:version,challenge:nonce,instance,epoch:scope.epoch, ...(offer.length ? {capabilities:[...agreed]} : {})}, [pair.port2]); }
    catch { pair.port2.close(); lost(); }
  }
  function message(event: MessageEvent) {
    const m = event.data;
    if (disposed || event.origin !== runtimeOrigin || event.source !== frame.contentWindow || !record(m) || m.protocol !== protocol) return;
    if (event.ports.length) { closeTransfers(event); return; }
    if (!uuid(m.instance)) return;
    if (m.kind === 'online') {
      // A queued hint from an older document can share the same WindowProxy. Only load or port loss retires a live binding.
      if (current) return;
      probe(); return;
    }
    if (!challenge || m.challenge !== challenge) return;
    if (m.kind === 'reject' && m.code === 'incompatible_version') {
      retire('incompatible_version'); onError?.('incompatible_version'); return;
    }
    if (m.kind !== 'hello') return;
    // A hello without capabilities is an original v1 runtime: no account join and no silent upgrade.
    const granted = m.capabilities === undefined ? [] : validCapabilities(m.capabilities) ? m.capabilities : null;
    if (!protocolVersion(m.v) || !versionOffer.includes(m.v) || !granted || granted.some(c => !offer.includes(c) || (c === rtcNegotiationCapability && m.v !== 3))) {
      post({kind:'reject', instance:m.instance, code:'incompatible_version', challenge});
      retire('incompatible_version'); onError?.('incompatible_version'); return;
    }
    bind(m.instance, m.v, granted);
  }
  function call(command: Command, options: RequestOptions = {}): Promise<Reply> {
    const active = current;
    if (!active || generation === null) return Promise.reject(new ProtocolError('unavailable'));
    if (!validCommand(command, active.scope.version)) return Promise.reject(new ProtocolError('invalid_command'));
    // Mirrors the runtime gate: account commands need the granted capability, which in turn forbids connectFixed.
    const accountMode = agreed.includes(accountJoinCapability);
    if (isAccount(command) ? !accountMode : accountMode && command.type === 'connectFixed') {
      return Promise.reject(new ProtocolError('unavailable'));
    }
    const ttl = options.timeoutMs ?? timeoutMs;
    if (!duration(ttl)) return Promise.reject(new ProtocolError('invalid_command'));
    if (options.signal?.aborted) return Promise.reject(new ProtocolError('cancelled'));
    if (pending.size >= 64 && command.type !== 'disconnect') return Promise.reject(new ProtocolError('busy'));
    const {port, scope} = active;
    const requestGeneration = generation;
    const id = ++sequence;
    return new Promise((resolve,reject) => {
      function finish() {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', aborted);
        return pending.delete(id);
      }
      function cancel(code: ErrorCode) {
        if (!finish()) return;
        try { send(port, scope, {kind:'cancel',id}); }
        finally { reject(new ProtocolError(code)); }
      }
      function aborted() { cancel('cancelled'); }
      const timer = setTimeout(() => cancel('timeout'), ttl);
      options.signal?.addEventListener('abort', aborted, {once:true});
      pending.set(id, {
        command: {...command},
        generation: requestGeneration,
        resolve(reply) { if (finish()) resolve(reply); },
        reject(code) { if (finish()) reject(new ProtocolError(code)); },
      });
      try { send(port, scope, {kind:'request',id,generation:requestGeneration,timeoutMs:ttl,command}); }
      catch { pending.get(id)?.reject('unavailable'); }
    });
  }
  function request(command: Command, options?: RequestOptions): Promise<RuntimeSnapshot> {
    return call(command, options).then(reply => reply.state);
  }
  /** Asks the runtime for a fresh challenge. The offer is the only thing to hand to the account backend. */
  function prepareAccountJoin(options?: RequestOptions): Promise<AccountJoinOffer> {
    return call({type:'prepareAccountJoin'}, options).then(reply => {
      if (!reply.join) throw new ProtocolError('operation_failed');
      return reply.join;
    });
  }
  function connectAccount(challengeId: string, options?: RequestOptions): Promise<RuntimeSnapshot> {
    return request({type:'connectAccount', challengeId}, options);
  }
  function dispose() {
    if (disposed) return;
    disposed = true;
    if (clients.get(frame) === dispose) clients.delete(frame);
    hostWindow.removeEventListener('message', message);
    hostWindow.removeEventListener('pagehide', dispose);
    frame.removeEventListener('load', load);
    retire('retired');
  }
  clients.set(frame, dispose);
  hostWindow.addEventListener('message', message);
  hostWindow.addEventListener('pagehide', dispose);
  frame.addEventListener('load', load);
  onState(null);
  probe();
  return { request, prepareAccountJoin, connectAccount, capabilities: () => [...agreed], version: () => current?.scope.version ?? null, dispose };
}

