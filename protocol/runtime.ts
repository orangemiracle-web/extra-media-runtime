import { ProtocolError, type Command, type ErrorCode, type ProtocolVersion, type RuntimeAdapter } from './types.ts';
import { accountJoinCapability, rtcNegotiationCapability, closeTransfers, confirmationError, exact, isMemberControl, duration, errorCode, lease, natural, positive, protocol, record,
  requireOrigin, scoped, selectVersion, send, uuid, validCapabilities, validCommand, validJoinOffer, validState, type Scope } from './wire.ts';

export function startRuntimeBridge({ parentOrigin, adapter, accountJoin = false }:
  { parentOrigin: string; adapter: RuntimeAdapter; accountJoin?: boolean }): () => void {
  const hostWindow = window;
  requireOrigin(parentOrigin);
  if (hostWindow.parent === hostWindow) throw new ProtocolError('unavailable');
  const instance = crypto.randomUUID();
  let handshake: { challenge: string; version: ProtocolVersion; granted: string[] } | null = null;
  let active: { port: MessagePort; close(): void } | undefined;
  let disposed = false;
  let hidden = false;
  function post(payload: Record<string, unknown>) {
    hostWindow.parent.postMessage({ protocol, instance, ...payload }, parentOrigin);
  }
  function retire() {
    const old = active;
    active = undefined;
    old?.close();
  }
  function bind(port: MessagePort, scope: Scope, granted: string[]) {
    retire();
    const pending = new Map<number, { abort(code: ErrorCode): void; command: Command }>();
    let highest = 0;
    let stopped = false;
    function emit(payload: Record<string, unknown>) { if (!stopped) send(port, scope, payload); }
    function snapshot() {
      const {noiseSuppression, voiceActivation, serverImages, receiveMix, rtcNegotiating, ...base} = adapter.snapshot(scope.version);
      const state = {
        ...base,
        ...(granted.includes(rtcNegotiationCapability) ? {rtcNegotiating: rtcNegotiating === true} : {}),
        ...(scope.version >= 2 ? {noiseSuppression:noiseSuppression ?? null} : {}),
        ...(scope.version === 3 ? {voiceActivation, serverImages, receiveMix} : {}),
      };
      if (!validState(state, scope.version, granted)) throw new ProtocolError('operation_failed');
      // The adapter may use reactive objects. Build plain structured-cloneable values.
      return {...state, channels:state.channels.map(c => ({id:c.id, name:c.name, parentId:c.parentId})),
        members:state.members.map(m => ({id:m.id, name:m.name, channelId:m.channelId, speaking:m.speaking, muted:m.muted})),
        ...(state.noiseSuppression ? {noiseSuppression:{...state.noiseSuppression}} : {}),
        ...(scope.version === 3 ? {voiceActivation:{...state.voiceActivation!}, serverImages:{...state.serverImages!},
          receiveMix:state.receiveMix!.map(row => ({...row}))} : {})};
    }
    function publish() {
      try { emit({kind:'state', state:snapshot()}); }
      catch { retire(); }
    }
    function replyError(id: number, code: ErrorCode) { emit({kind:'reply', id, ok:false, code}); }
    function handle(data: Record<string, unknown>) {
      const id = data.id;
      if (!positive(id) || id <= highest) return;
      highest = id;
      const cmd = data.command;
      if ((scope.version === 3 && !exact(data, ['v','instance','epoch','kind','id','generation','timeoutMs','command'])) ||
          !validCommand(cmd, scope.version) || !duration(data.timeoutMs) || !natural(data.generation)) {
        replyError(id, 'invalid_command'); return;
      }
      const account = cmd.type === 'prepareAccountJoin' || cmd.type === 'connectAccount';
      // Account commands require account mode and its negotiated capability.
      if (account ? !accountJoin : accountJoin && cmd.type === 'connectFixed') { replyError(id, 'unavailable'); return; }
      if (cmd.type === 'getState' || cmd.type === 'getDirectory') {
        emit({kind:'reply', id, ok:true, state:snapshot()}); return;
      }
      if (cmd.type === 'disconnect') {
        for (const op of pending.values()) if (op.command.type !== 'disconnect') op.abort('cancelled');
      } else {
        const state = snapshot();
        if (data.generation !== state.sessionGeneration) { replyError(id, 'retired'); return; }
        const conflicts = [...pending.values()].some(({command}) => {
          if (command.type === 'disconnect') return true;
          if (isMemberControl(cmd) && isMemberControl(command)) return cmd.memberId === command.memberId;
          return command.type === cmd.type;
        });
        if (conflicts) {
          replyError(id, 'busy'); return;
        }
        if (cmd.type === 'setVoiceActivationThreshold' &&
            (state.connection !== 'connected' || (state.microphone !== 'live' && state.microphone !== 'muted'))) {
          replyError(id, 'invalid_state'); return;
        }
        if (isMemberControl(cmd) && (state.connection !== 'connected' ||
            !state.receiveMix?.some(row => row.memberId === cmd.memberId))) {
          replyError(id, 'invalid_state'); return;
        }
        if (cmd.type === 'setNoiseSuppressionLevel' &&
          (!state.noiseSuppression || (state.microphone !== 'live' && state.microphone !== 'muted'))) {
          replyError(id, 'invalid_state'); return;
        }
      }
      if (pending.size >= 64) { replyError(id, 'busy'); return; }
      const controller = new AbortController();
      const timer = setTimeout(() => abort('timeout'), data.timeoutMs);
      const finish = () => { clearTimeout(timer); return pending.delete(id); };
      const abort = (code: ErrorCode) => {
        if (!finish()) return;
        controller.abort();
        replyError(id, code);
      };
      pending.set(id, {command:cmd, abort});
      const execute = async () => {
        try {
          const result = await adapter.execute(cmd, controller.signal, {instance:scope.instance, epoch:scope.epoch});
          if (!pending.has(id)) return;
          let join: Record<string, unknown> | undefined;
          if (cmd.type === 'prepareAccountJoin') {
            if (!validJoinOffer(result, scope)) throw new ProtocolError('operation_failed');
            // Rebuilt field by field: nothing else from the adapter (never the proof) crosses the port.
            join = {challengeId:result.challengeId, instance:scope.instance, epoch:scope.epoch};
          }
          const state = snapshot();
          const mismatch = confirmationError(cmd, data.generation as number, state);
          if (mismatch) throw new ProtocolError(mismatch);
          if (finish()) emit({kind:'reply', id, ok:true, state, ...(join ? {join} : {})});
        } catch (e) {
          if (finish()) replyError(id, e instanceof ProtocolError && errorCode(e.code) ? e.code : 'operation_failed');
        }
      };
      void execute();
    }
    const watchdog = lease(() => emit({kind:'ping'}), retire);
    let unsubscribe: (() => void) | undefined;
    active = { port, close() {
      stopped = true;
      watchdog.stop();
      unsubscribe?.();
      port.onmessage = null;
      port.onmessageerror = null;
      port.removeEventListener('close', onClose);
      try { send(port, scope, {kind:'retire'}); } finally {
        port.close();
        for (const op of pending.values()) op.abort('retired');
        adapter.reset();
      }
    }};
    function onClose() { if (!stopped) retire(); }
    port.onmessage = event => {
      if (event.ports.length) { closeTransfers(event); return; }
      const data = event.data;
      if (stopped || !scoped(data, scope)) return;
      switch (data.kind) {
        case 'ping': watchdog.heard(); emit({kind:'pong'}); break;
        case 'pong': watchdog.heard(); break;
        case 'retire': retire(); break;
        case 'cancel': if (positive(data.id)) pending.get(data.id)?.abort('cancelled'); break;
        case 'request':
          try { handle(data); }
          catch { if (positive(data.id)) replyError(data.id, 'operation_failed'); }
          break;
      }
    };
    port.onmessageerror = onClose;
    port.addEventListener('close', onClose);
    unsubscribe = adapter.subscribe(publish, scope.version);
    publish();
  }
  function message(event: MessageEvent) {
    const m = event.data;
    if (disposed || hidden || event.origin !== parentOrigin || event.source !== hostWindow.parent || !record(m) || m.protocol !== protocol) {
      // Transfers on unrelated window protocols belong to their own listeners.
      return;
    }
    if (m.kind !== 'bind' && event.ports.length) { closeTransfers(event); return; }
    if (m.kind === 'probe' && uuid(m.challenge)) {
      const challenge = m.challenge;
      const version = selectVersion(m.versions);
      // Account mode requires the parent to offer account-join/1 independently of the protocol version.
      const offered = m.capabilities === undefined ? [] : validCapabilities(m.capabilities) ? m.capabilities : null;
      if (version && offered && (!accountJoin || offered.includes(accountJoinCapability))) {
        const granted = offered.filter(name => name === accountJoinCapability && accountJoin ||
          name === rtcNegotiationCapability && version === 3);
        handshake = {challenge, version, granted};
        post({kind:'hello', v:version, challenge, ...(granted.length ? {capabilities:granted} : {})});
      } else {
        handshake = null;
        post({kind:'reject', code:'incompatible_version', challenge});
      }
      return;
    }
    if (m.kind === 'bind') {
      if (!handshake || m.challenge !== handshake.challenge || m.instance !== instance || !positive(m.epoch) || event.ports.length !== 1) {
        closeTransfers(event); return;
      }
      // The bind must confirm exactly what the hello granted.
      const agreed = m.capabilities === undefined ? [] : validCapabilities(m.capabilities) ? m.capabilities : null;
      const {challenge, version, granted} = handshake;
      const confirmed = agreed && agreed.length === granted.length && agreed.every(name => granted.includes(name));
      handshake = null;
      if (m.v !== version || !confirmed) {
        post({kind:'reject', code:'incompatible_version', challenge}); closeTransfers(event); return;
      }
      bind(event.ports[0]!, {version, instance, epoch:m.epoch}, granted);
    } else if (m.kind === 'reject' && handshake && m.challenge === handshake.challenge && m.instance === instance) {
      handshake = null; retire();
    }
  }
  function hide() { hidden = true; handshake = null; retire(); }
  function online() { hidden = false; if (!disposed) post({kind:'online'}); }
  hostWindow.addEventListener('message', message);
  hostWindow.addEventListener('pagehide', hide);
  hostWindow.addEventListener('pageshow', online);
  online();
  return () => {
    if (disposed) return;
    disposed = true;
    hostWindow.removeEventListener('message', message);
    hostWindow.removeEventListener('pagehide', hide);
    hostWindow.removeEventListener('pageshow', online);
    hide();
  };
}

