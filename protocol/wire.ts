import { errorCodes, type AccountJoinOffer, type Command, type ErrorCode, type MemberReceiveCommand, type NoiseSuppressionState, type ProtocolVersion, type RuntimeSnapshot } from './types.ts';

export const protocol = 'hub-media';
export const defaultTimeout = 15000;
export const maxTimeout = 120000;
export const uuid = (s: unknown): s is string =>
  typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
export const record = (s: unknown): s is Record<string, unknown> =>
  typeof s === 'object' && s !== null && Object.getPrototypeOf(s) === Object.prototype;
export const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
export const natural = (n: unknown): n is number => n === 0 || positive(n);
export const duration = (n: unknown): n is number => positive(n) && n <= maxTimeout;
const id = (s: unknown): s is string => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(s);
const name = (s: unknown): s is string => typeof s === 'string' && s.length <= 512;
export const exact = (s: Record<string, unknown>, keys: string[]) =>
  Object.keys(s).length === keys.length && keys.every(key => Object.hasOwn(s, key));
const oneOf = (s: unknown, values: readonly string[]) => typeof s === 'string' && values.includes(s);
export const errorCode = (s: unknown): s is ErrorCode => oneOf(s, errorCodes);
// Optional v1 extension. A peer that omits `capabilities` has none; unknown names are never granted.
export const accountJoinCapability = 'account-join/1';
export const rtcNegotiationCapability = 'rtc-negotiation/1';
export const availableVersions = [3, 2, 1] as const;
export const protocolVersion = (v: unknown): v is ProtocolVersion => v === 1 || v === 2 || v === 3;
export function selectVersion(versions: unknown): ProtocolVersion | undefined {
  if (!Array.isArray(versions) || versions.length > 8) return undefined;
  return availableVersions.find(v => versions.includes(v));
}
export function validCapabilities(s: unknown): s is string[] {
  return Array.isArray(s) && s.length <= 8 && Object.keys(s).length === s.length && new Set(s).size === s.length
    && s.every(c => typeof c === 'string' && /^[a-z0-9-]{1,32}\/[1-9][0-9]{0,3}$/.test(c));
}
export const validChallengeId = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(s);
// Proof and socket token material: shape-checked only, never logged, echoed or put on the port.
export const opaqueToken = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9._~-]{16,2048}$/.test(s);
export function validJoinOffer(s: unknown, scope: Scope): s is AccountJoinOffer {
  return record(s) && exact(s, ['challengeId', 'instance', 'epoch']) && validChallengeId(s.challengeId)
    && s.instance === scope.instance && s.epoch === scope.epoch;
}
const noiseLevel = (s: unknown) => oneOf(s, ['off', 'standard', 'strong']);
export function validNoiseState(s: unknown): s is NoiseSuppressionState {
  const nullableBoolean = (value: unknown) => value === null || typeof value === 'boolean';
  return s === null || (record(s) && exact(s, ['level', 'browser', 'rnnoise']) && noiseLevel(s.level)
    && nullableBoolean(s.browser) && nullableBoolean(s.rnnoise));
}
const validThreshold = (value: unknown) => positive(value) && value <= 80;
const validGain = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 4;

export function isMemberControl(command: Command): command is MemberReceiveCommand {
  return command.type === 'setMemberReceiveGain' || command.type === 'setMemberReceiveMuted';
}

export function validCommand(s: unknown, version: ProtocolVersion = 1): s is Command {
  if (!record(s)) return false;
  if (s.type === 'setVoiceActivationThreshold')
    return version === 3 && exact(s, ['type','thresholdPermille']) && validThreshold(s.thresholdPermille);
  if (s.type === 'setMemberReceiveGain')
    return version === 3 && exact(s, ['type','memberId','gain']) && id(s.memberId) && validGain(s.gain);
  if (s.type === 'setMemberReceiveMuted')
    return version === 3 && exact(s, ['type','memberId','muted']) && id(s.memberId) && typeof s.muted === 'boolean';
  if (s.type === 'switchChannel') return exact(s, ['type', 'channelId']) && id(s.channelId);
  if (s.type === 'setNoiseSuppressionLevel') return version >= 2 && exact(s, ['type', 'level']) && noiseLevel(s.level);
  if (s.type === 'setMicrophoneMuted') return exact(s, ['type', 'muted']) && typeof s.muted === 'boolean';
  if (s.type === 'connectAccount') return exact(s, ['type', 'challengeId']) && validChallengeId(s.challengeId);
  return exact(s, ['type']) && oneOf(s.type, ['connectFixed', 'disconnect', 'getState', 'getDirectory', 'prepareAccountJoin']);
}

const snapshotKeys = ['sessionGeneration', 'ready', 'connection', 'directory', 'channelId', 'channels',
  'members', 'microphone', 'playback', 'error', 'cleanup', 'transport'];
const v2SnapshotKeys = [...snapshotKeys, 'noiseSuppression'];
const v3SnapshotKeys = [...v2SnapshotKeys, 'voiceActivation', 'serverImages', 'receiveMix'];
const negotiatingSnapshotKeys = [...v3SnapshotKeys, 'rtcNegotiating'];
const keysByVersion = {1:snapshotKeys, 2:v2SnapshotKeys, 3:v3SnapshotKeys};
// Validate both ends. Reject unexpected properties even on outgoing typed records.
function directoryArray(s: unknown): s is unknown[] {
  return Array.isArray(s) && s.length <= 4096 && Object.keys(s).length === s.length
    && Object.keys(s).every((key, i) => key === String(i));
}
/** Wire syntax only. Both deployments apply their own exact display-URL allowlist. */
export function validImageUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.href === value && url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}

function validV3Fields(s: Record<string, unknown>): boolean {
  const activation = s.voiceActivation, images = s.serverImages, mix = s.receiveMix;
  const effect = s.transport === 'wss' ? 'send_gate' : s.transport === 'webrtc' ? 'self_indicator' : null;
  if (!record(activation) || !exact(activation, ['thresholdPermille','effect']) ||
      !validThreshold(activation.thresholdPermille) || activation.effect !== effect) return false;
  if (!record(images) || !exact(images, ['bannerUrl','hostButtonIconUrl']) ||
      ![images.bannerUrl, images.hostButtonIconUrl].every(url => url === null || (s.connection === 'connected' && validImageUrl(url)))) return false;
  if (!directoryArray(mix) || !directoryArray(s.members)) return false;
  // The session derives channelId from the visible self row; all other visible members are adjustable.
  const expectedRows = s.connection === 'connected' && s.directory === 'ready'
    ? s.members.length - (s.channelId === null ? 0 : 1) : 0;
  if (mix.length !== expectedRows) return false;
  const memberIds = new Set(s.members.map(member => record(member) ? member.id : undefined));
  if (memberIds.size !== s.members.length) return false;
  const seen = new Set<string>();
  for (const row of mix) {
    if (!record(row) || !exact(row, ['memberId','gain','locallyMuted','appliedGain','status']) ||
        !id(row.memberId) || !memberIds.has(row.memberId) || seen.has(row.memberId) ||
        !validGain(row.gain) || typeof row.locallyMuted !== 'boolean') return false;
    seen.add(row.memberId);
    switch (row.status) {
      case 'applied':
        if (s.transport !== 'wss' || row.appliedGain !== (row.locallyMuted ? 0 : row.gain)) return false;
        break;
      case 'submitted':
        if (s.transport !== 'webrtc' || row.appliedGain !== null) return false;
        break;
      case 'staged':
        if (row.appliedGain !== null) return false;
        break;
      default: return false;
    }
  }
  return true;
}

/** Validate a response against the original request on both port endpoints. */
export function confirmationError(command: Command, generation: number, state: RuntimeSnapshot): ErrorCode | undefined {
  if (command.type !== 'setNoiseSuppressionLevel' && command.type !== 'setVoiceActivationThreshold' &&
      command.type !== 'prepareAccountJoin' && !isMemberControl(command)) return;
  if (state.sessionGeneration !== generation) return 'retired';
  if (command.type === 'prepareAccountJoin') return;
  if (isMemberControl(command)) {
    const row = state.receiveMix?.find(member => member.memberId === command.memberId);
    if (!row || state.connection !== 'connected') return 'invalid_state';
    if (command.type === 'setMemberReceiveGain' ? row.gain !== command.gain : row.locallyMuted !== command.muted)
      return 'operation_failed';
    return;
  }
  if (state.microphone !== 'live' && state.microphone !== 'muted') return 'operation_failed';
  if (command.type === 'setVoiceActivationThreshold') {
    if (state.connection !== 'connected' || state.voiceActivation?.thresholdPermille !== command.thresholdPermille)
      return 'operation_failed';
  } else if (state.noiseSuppression?.level !== command.level) return 'operation_failed';
}

export function validState(s: unknown, version: ProtocolVersion = 1, capabilities: readonly string[] = []): s is RuntimeSnapshot {
  const extended = version === 3 && capabilities.includes(rtcNegotiationCapability);
  return record(s) && exact(s, extended ? negotiatingSnapshotKeys : keysByVersion[version])
    && (!extended || (typeof s.rtcNegotiating === 'boolean' && (!s.rtcNegotiating ||
      (s.connection === 'connected' && s.transport === 'unknown'))))
    && (version === 1 || validNoiseState(s.noiseSuppression))
    && natural(s.sessionGeneration) && typeof s.ready === 'boolean'
    && oneOf(s.connection, ['idle','connecting','connected','failed','interrupted','disconnecting'])
    && oneOf(s.directory, ['idle','loading','ready','failed'])
    && (s.channelId === null || id(s.channelId))
    && directoryArray(s.channels)
    && s.channels.every(c => record(c) && exact(c, ['id','name','parentId'])
      && id(c.id) && name(c.name) && (c.parentId === null || id(c.parentId)))
    && directoryArray(s.members)
    && s.members.every(m => record(m) && exact(m, ['id','name','channelId','speaking','muted'])
      && id(m.id) && name(m.name) && id(m.channelId) && typeof m.speaking === 'boolean' && typeof m.muted === 'boolean')
    && oneOf(s.microphone, ['idle','requesting','live','muted','denied','failed'])
    && oneOf(s.playback, ['idle','ready','blocked','failed'])
    && (s.error === null || oneOf(s.error, ['permission_denied','connection_failed','connection_lost','media_failed','operation_failed']))
    && oneOf(s.cleanup, ['idle','pending','complete','failed'])
    && oneOf(s.transport, ['unknown','webrtc','wss']) && (version !== 3 || validV3Fields(s));
}
export function requireOrigin(origin: string): void {
  const url = new URL(origin);
  if (url.protocol !== 'https:' || origin !== url.origin) throw new TypeError('Expected canonical HTTPS origin');
}
export interface Scope { version: ProtocolVersion; instance: string; epoch: number }
export function scoped(data: unknown, scope: Scope): data is Record<string, unknown> {
  return record(data) && data.v === scope.version && data.instance === scope.instance && data.epoch === scope.epoch;
}
export function closeTransfers(event: MessageEvent) {
  for (const port of event.ports) port.close();
}
export function send(port: MessagePort, scope: Scope, payload: Record<string, unknown>) {
  port.postMessage({v: scope.version, instance: scope.instance, epoch: scope.epoch, ...payload});
}
// Each executed interval counts at most once. A suspended tab does not accumulate missed ticks.
export function lease(ping: () => void, expire: () => void) {
  let missed = 0;
  const timer = setInterval(() => {
    if (missed >= 3) { expire(); return; }
    missed++;
    ping();
  }, 15000);
  return { heard() { missed = 0; }, stop() { clearInterval(timer); } };
}

