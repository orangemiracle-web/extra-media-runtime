import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useVoiceWebSocket } from '@webspeak/composables/useVoiceWebSocket';
import { ProtocolError, type BindingScope, type Command, type RuntimeAdapter, type RuntimeSnapshot,
  type RuntimeSnapshotV3, type MemberReceiveState } from '../protocol/types';
import { createAccountJoin } from './account-join';
import { serverImagesFor } from './server-images';

type Connection = RuntimeSnapshot['connection'];
type Cleanup = RuntimeSnapshot['cleanup'];
type Transport = RuntimeSnapshot['transport'];

function displayName(value: string) {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu, '').slice(0, 128);
}

async function checkGateway(signal: AbortSignal) {
  const response = await fetch('/api/public-config', {
    signal, mode: 'same-origin', redirect: 'error', cache: 'no-store', credentials: 'omit',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new ProtocolError('unavailable');
  const policy: unknown = await response.json();
  if (!policy || typeof policy !== 'object' ||
      !('version' in policy) || policy.version !== '0.3.3' ||
      !('initialized' in policy) || policy.initialized !== true ||
      !('accessMode' in policy) || policy.accessMode !== 'fixed') {
    throw new ProtocolError('unavailable');
  }
}

function socketClosed(socket: WebSocket | null): Promise<void> {
  if (!socket || socket.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise(resolve => socket.addEventListener('close', () => resolve(), { once: true }));
}

export function useRuntimeSession({ accountJoin = false, serverImageMap = new Map<string, string>() }:
  { accountJoin?: boolean; serverImageMap?: ReadonlyMap<string, string> } = {}) {
  const voice = useVoiceWebSocket(true);
  // Holds the proof of at most one challenge; it never enters the snapshot or a reply.
  const account = createAccountJoin();
  const generation = ref(0);
  const connection = ref<Connection>('idle');
  const cleanup = ref<Cleanup>('idle');
  const mediaVersion = ref(0);
  const rtcConfirmed = ref(false);
  const playbackFailure = ref(false);
  let owner: AbortController | null = null;
  let disposing: Promise<void> = Promise.resolve();
  let switching = false;
  let timer: number | undefined;
  let lastPeer: RTCPeerConnection | null = null;
  let previousRtp = 0;
  let sampling = false;
  let mediaFingerprint = '';
  let mixBound = false;

  function mixTransport(): Transport {
    if (connection.value !== 'connected') return 'unknown';
    const peer = voice.runtimeMedia().peer;
    if (!peer) return voice.socketAudioObserved.value ? 'wss' : 'unknown';
    return peer === lastPeer && peer.connectionState === 'connected' && rtcConfirmed.value ? 'webrtc' : 'unknown';
  }

  // Browser tracks, media elements and RTCStatsReport do not participate in Vue reactivity.
  async function sampleMedia() {
    if (!owner || sampling) return;
    // Reconcile actual RTC peer identity even when the public enum is unchanged between polls.
    if (mixBound) voice.setRuntimeMixTransport(mixTransport());
    const media = voice.runtimeMedia();
    const noise = voice.runtimeNoiseSuppression();
    const fingerprint = [media.track, media.pending, media.context, media.output?.paused,
      media.peer?.connectionState, media.peer?.signalingState, media.peer?.iceConnectionState, noise.level, noise.browser, noise.rnnoise].join('/');
    if (fingerprint !== mediaFingerprint) {
      mediaFingerprint = fingerprint;
      mediaVersion.value++;
    }
    const turn = owner;
    const peer = media.peer;
    if (peer !== lastPeer || peer?.connectionState !== 'connected') {
      lastPeer = peer;
      previousRtp = 0;
      rtcConfirmed.value = false;
    }
    if (!peer || peer.connectionState !== 'connected' || rtcConfirmed.value) return;
    sampling = true;
    try {
      const report = await peer.getStats();
      if (turn !== owner || peer !== voice.runtimeMedia().peer || peer.connectionState !== 'connected') return;
      let selected = false;
      let packets = 0;
      report.forEach(stat => {
        if (stat.type === 'transport' && stat.selectedCandidatePairId) {
          selected ||= report.get(stat.selectedCandidatePairId)?.state === 'succeeded';
        }
        if (stat.type === 'candidate-pair' && stat.nominated && stat.state === 'succeeded') selected = true;
        if (stat.kind !== 'audio') return;
        if (stat.type === 'inbound-rtp') packets += Number(stat.packetsReceived) || 0;
        if (stat.type === 'outbound-rtp') packets += Number(stat.packetsSent) || 0;
      });
      rtcConfirmed.value = selected && packets > previousRtp;
      previousRtp = packets;
    } catch { /* unavailable browser counters leave transport unknown */ }
    finally { sampling = false; }
  }

  function finish(next: 'idle' | 'failed' | 'interrupted') {
    // Manual disconnect, reset/retire, failure and interruption all invalidate the account challenge.
    account.retire();
    if (!owner) {
      if (next === 'idle') connection.value = 'idle';
      return disposing;
    }
    const ending = owner;
    owner = null;
    const closingGeneration = ++generation.value;
    ending.abort(next);
    window.clearInterval(timer);
    timer = undefined;
    lastPeer = null;
    mediaFingerprint = '';
    previousRtp = 0;
    rtcConfirmed.value = false;
    playbackFailure.value = false;
    switching = false;
    connection.value = next === 'idle' ? 'disconnecting' : next;
    cleanup.value = 'pending';
    const closed = socketClosed(voice.ws.value);
    voice.disconnect();
    disposing = Promise.all([closed, voice.runtimeCleanup()]).then(() => {
      if (generation.value === closingGeneration) cleanup.value = 'complete';
    }, () => {
      if (generation.value === closingGeneration) cleanup.value = 'failed';
    }).finally(() => {
      if (generation.value === closingGeneration && connection.value === 'disconnecting') connection.value = 'idle';
    });
    return disposing;
  }

  watch(() => [voice.state.connected, voice.state.reconnecting, voice.state.reconnectFailed,
    voice.state.connecting, voice.state.errorCode] as const, () => {
    if (!owner) return;
    if (voice.state.reconnecting || voice.state.reconnectFailed ||
        (connection.value === 'connected' && !voice.state.connected)) {
      void finish('interrupted');
    } else if (voice.state.connected) {
      connection.value = 'connected';
    } else if (voice.state.errorCode && !voice.state.connecting) {
      void finish('failed');
    }
  }, { flush: 'pre' });

  // A clean WebSocket close during the pre-TS handshake has no upstream error code.
  watch(voice.ws, (now, before) => {
    if (owner && before && !now) void finish(connection.value === 'connected' ? 'interrupted' : 'failed');
  });

  const snapshot = computed<RuntimeSnapshot>(() => {
    void mediaVersion.value;
    const connected = connection.value === 'connected';
    const media = voice.runtimeMedia();
    const channels: RuntimeSnapshot['channels'] = [];
    const members: RuntimeSnapshot['members'] = [];
    let channelId: string | null = null;
    if (connected) {
      for (const channel of voice.channels) {
        channels.push({ id: channel.id, name: displayName(channel.name), parentId: channel.parentID === '0' ? null : channel.parentID });
        for (const member of channel.members ?? []) {
          const self = member.id === voice.state.tsClientId;
          if (self) channelId = channel.id;
          members.push({ id: String(member.id), name: displayName(member.nickname), channelId: channel.id,
            speaking: voice.speakingIds.has(member.id), muted: self ? voice.microphoneMuted.value : member.inputMuted === true });
        }
      }
    }
    const micError = voice.state.microphoneErrorCode;
    const denied = /NOTALLOWED|SECURITYERROR|PERMISSION/.test(micError);
    let microphone: RuntimeSnapshot['microphone'] = 'idle';
    let playback: RuntimeSnapshot['playback'] = 'idle';
    if (connected) {
      if (denied) microphone = 'denied';
      else if (micError || media.track === 'ended') microphone = 'failed';
      else if (media.track === 'live') microphone = voice.microphoneMuted.value ? 'muted' : 'live';
      else if (media.pending) microphone = 'requesting';

      if (media.context === 'suspended' || voice.state.audioNoticeCode === 'PLAYBACK_BLOCKED') playback = 'blocked';
      else if (playbackFailure.value) playback = 'failed';
      else if (media.output ? !media.output.paused : !media.peer && media.context === 'running') playback = 'ready';
    }
    const noise = voice.runtimeNoiseSuppression();
    return {
      noiseSuppression: connected ? noise : {level: noise.level, browser: null, rnnoise: null},
      sessionGeneration: generation.value, ready: true, connection: connection.value, cleanup: cleanup.value,
      directory: connected ? voice.directoryReceived.value ? 'ready' : 'loading' : 'idle',
      channelId, channels, members, microphone, playback, transport:mixTransport(),
      error: connection.value === 'failed' ? 'connection_failed' : connection.value === 'interrupted' ? 'connection_lost'
        : denied && connected ? 'permission_denied' : microphone === 'failed' || playback === 'failed' ? 'media_failed' : null,
    };
  });

  const v3Snapshot = computed<RuntimeSnapshotV3>(() => {
    const base = snapshot.value;
    const transport = base.transport;
    const peer = voice.runtimeMedia().peer;
    const rtcNegotiating = base.connection === 'connected' && transport === 'unknown' &&
      // The native controller creates this peer for its media offer after a live microphone is available.
      !!peer && (peer.connectionState === 'new' || peer.connectionState === 'connecting');
    const members: RuntimeSnapshot['members'] = [];
    const receiveMix: MemberReceiveState[] = [];
    const seen = new Set<number>();
    for (const member of base.members) {
      const clientId = Number(member.id);
      if (seen.has(clientId)) continue;
      seen.add(clientId);
      members.push({ ...member, id: voice.runtimeMemberId(clientId) });
      if (base.directory === 'ready' && clientId !== voice.state.tsClientId) {
        receiveMix.push(voice.runtimeReceiveMix(clientId, transport));
      }
    }
    const effect = transport === 'webrtc' ? 'self_indicator' : transport === 'wss' ? 'send_gate' : null;
    const source = base.connection === 'connected' ? voice.serverInfo.value?.bannerUrl : null;
    return {
      ...base, rtcNegotiating, noiseSuppression: base.noiseSuppression ?? null, members, receiveMix,
      voiceActivation: { thresholdPermille: Math.round(voice.voxThreshold.value * 1000), effect },
      serverImages: serverImagesFor(source, serverImageMap),
    };
  });

  function admit() {
    if (owner || cleanup.value === 'pending') throw new ProtocolError('busy');
    if (cleanup.value === 'failed' || voice.checkSupport()) throw new ProtocolError('unavailable');
  }

  // `authorize` runs under the session turn; `join` starts the socket only while that turn still owns the session.
  async function connect<T>(signal: AbortSignal, authorize: (signal: AbortSignal) => Promise<T>, join: (grant: T) => void) {
    admit();
    const turn = new AbortController();
    owner = turn;
    generation.value++;
    cleanup.value = 'idle';
    connection.value = 'connecting';
    const abort = () => { if (owner === turn) void finish('idle'); };
    signal.addEventListener('abort', abort, { once: true });
    try {
      const grant = await authorize(turn.signal);
      if (owner !== turn) throw new ProtocolError('cancelled');
      join(grant);
      timer = window.setInterval(() => { void sampleMedia(); }, 400);
      await new Promise<void>((resolve, reject) => {
        const stopped = () => {
          stopWatching();
          reject(new ProtocolError(turn.signal.reason === 'idle' ? 'cancelled' : 'operation_failed'));
        };
        const stopWatching = watch(connection, value => {
          if (value !== 'connected') return;
          turn.signal.removeEventListener('abort', stopped);
          stopWatching();
          resolve();
        });
        turn.signal.addEventListener('abort', stopped, { once: true });
      });
    } catch (error) {
      const cancelled = signal.aborted || turn.signal.reason === 'idle';
      if (owner === turn) void finish(cancelled ? 'idle' : 'failed');
      if (cancelled) throw new ProtocolError('cancelled');
      throw error instanceof ProtocolError && error.code !== 'cancelled' ? error : new ProtocolError('operation_failed');
    } finally { signal.removeEventListener('abort', abort); }
  }

  async function execute(command: Command, signal: AbortSignal, scope: BindingScope) {
    if (signal.aborted) throw new ProtocolError('cancelled');
    if (command.type === 'connectFixed') {
      // Account mode never downgrades to the anonymous fixed path. The fixed policy check is unchanged.
      if (accountJoin) throw new ProtocolError('unavailable');
      // The gateway chooses the server from its fixed policy and creates an ephemeral identity.
      return connect(signal, checkGateway, () => voice.connect('', '', 'Hub-' + crypto.randomUUID().slice(0, 12)));
    }
    if (command.type === 'prepareAccountJoin' || command.type === 'connectAccount') {
      if (!accountJoin) throw new ProtocolError('unavailable');
      admit();
      if (command.type === 'prepareAccountJoin') return account.prepare(scope, signal);
      // Takes the proof before any await; a stale, expired or superseded challenge fails closed.
      const redeem = account.claim(command.challengeId, scope);
      // Authorised by the redeemed challenge, so the anonymous /api/public-config probe is not used here.
      return connect(signal, redeem, socketToken => voice.connectRuntimeAccount(socketToken));
    }
    if (command.type === 'disconnect') {
      // The command confirms cancellation immediately. Cleanup may wait for a browser permission prompt.
      void finish('idle');
      return;
    }
    if (command.type === 'getState' || command.type === 'getDirectory') return;
    if (!owner || !voice.state.connected) throw new ProtocolError('invalid_state');
    if (command.type === 'setMicrophoneMuted') {
      voice.setMicrophoneMuted(command.muted);
      return;
    }
    if (command.type === 'setVoiceActivationThreshold') {
      const mic = snapshot.value.microphone;
      if (connection.value !== 'connected' || (mic !== 'live' && mic !== 'muted')) throw new ProtocolError('invalid_state');
      voice.setVoxThreshold(command.thresholdPermille / 1000);
      if (v3Snapshot.value.voiceActivation.thresholdPermille !== command.thresholdPermille) throw new ProtocolError('operation_failed');
      return;
    }
    if (command.type === 'setMemberReceiveGain' || command.type === 'setMemberReceiveMuted') {
      const state = v3Snapshot.value;
      if (state.directory !== 'ready' || !state.receiveMix.some(member => member.memberId === command.memberId)) {
        throw new ProtocolError('invalid_state');
      }
      const turn = owner;
      const change = command.type === 'setMemberReceiveGain' ? { gain: command.gain } : { muted: command.muted };
      try {
        await voice.setRuntimeMemberReceive(command.memberId, change, signal, state.transport);
      } catch (error) {
        if (turn !== owner || signal.aborted) throw new ProtocolError('cancelled');
        const code = (error as { code?: unknown } | null)?.code;
        if (code === 'invalid_state' || code === 'busy' || code === 'cancelled' || code === 'retired' || code === 'timeout') {
          throw new ProtocolError(code);
        }
        throw new ProtocolError('operation_failed');
      }
      if (turn !== owner || signal.aborted) throw new ProtocolError('cancelled');
      return;
    }
    if (command.type === 'setNoiseSuppressionLevel') {
      const mic = snapshot.value.microphone;
      if (connection.value !== 'connected' || (mic !== 'live' && mic !== 'muted')) throw new ProtocolError('invalid_state');
      const turn = owner;
      try {
        await voice.setRuntimeNoiseSuppressionLevel(command.level, signal);
        if (turn !== owner || signal.aborted) throw new ProtocolError('cancelled');
        if (voice.runtimeNoiseSuppression().level !== command.level) throw new ProtocolError('operation_failed');
      } catch (error) {
        const code = (error as {code?: unknown} | null)?.code;
        if (turn !== owner || signal.aborted || code === 'cancelled') throw new ProtocolError('cancelled');
        if (code === 'busy' || code === 'invalid_state') throw new ProtocolError(code);
        throw new ProtocolError('operation_failed');
      } finally {
        // Browser track settings and the committed graph are not Vue dependencies.
        if (turn === owner) mediaVersion.value++;
      }
      return;
    }
    if (!voice.channels.some(channel => channel.id === command.channelId)) throw new ProtocolError('unknown_channel');
    if (switching) throw new ProtocolError('busy');
    const turn = owner;
    switching = true;
    try { await voice.switchRuntimeChannel(command.channelId); }
    catch { throw new ProtocolError(turn !== owner || signal.aborted ? 'cancelled' : 'operation_failed'); }
    finally { if (turn === owner) switching = false; }
  }

  const adapter: RuntimeAdapter = {
    snapshot: version => version === 3 ? v3Snapshot.value : snapshot.value,
    subscribe(listener, version) {
      if (version !== 3) return watch(snapshot, () => listener());
      mixBound = true;
      const stopTransport = watch(() => v3Snapshot.value.transport,
        transport => voice.setRuntimeMixTransport(transport), { immediate: true });
      const stopState = watch(v3Snapshot, () => listener());
      return () => { mixBound = false; stopState(); stopTransport(); };
    },
    execute, reset: () => {
      void finish('idle');
      // The Hub retires this binding on account change. Manual disconnect keeps the user's threshold.
      voice.setVoxThreshold(0.008);
    },
  };

  async function retryMicrophone() {
    if (!owner || !voice.state.connected) return;
    try { await voice.retryRuntimeMicrophone(); } catch { /* upstream records the microphone failure */ }
    mediaVersion.value++;
  }
  async function unlockPlayback() {
    if (!owner || !voice.state.connected) return;
    const turn = owner;
    try { await voice.unlockRuntimePlayback(); if (owner === turn) playbackFailure.value = false; }
    catch { if (owner === turn) playbackFailure.value = true; }
    mediaVersion.value++;
  }
  onBeforeUnmount(adapter.reset);
  return { adapter, snapshot, retryMicrophone, unlockPlayback };
}
