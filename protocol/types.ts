/** Wire protocol independent of the media and UI frameworks. */
export type ProtocolVersion = 1 | 2 | 3;
export type NoiseSuppressionLevel = 'off' | 'standard' | 'strong';
export type NoiseSuppressionState = {
  level: NoiseSuppressionLevel;
  browser: boolean | null;
  rnnoise: boolean | null;
} | null;

export interface VoiceActivationState {
  thresholdPermille: number;
  effect: 'send_gate' | 'self_indicator' | null;
}
export interface ServerImagesState { bannerUrl: string | null; hostButtonIconUrl: string | null }
export interface MemberReceiveState {
  memberId: string;
  gain: number;
  locallyMuted: boolean;
  appliedGain: number | null;
  status: 'staged' | 'submitted' | 'applied';
}
export type MemberReceiveCommand =
  | { type: 'setMemberReceiveGain'; memberId: string; gain: number }
  | { type: 'setMemberReceiveMuted'; memberId: string; muted: boolean };

export type Command =
  | { type: 'setVoiceActivationThreshold'; thresholdPermille: number }
  | MemberReceiveCommand
  | { type: 'connectFixed' }
  | { type: 'disconnect' }
  | { type: 'getState' }
  | { type: 'getDirectory' }
  | { type: 'switchChannel'; channelId: string }
  | { type: 'setMicrophoneMuted'; muted: boolean }
  | { type: 'setNoiseSuppressionLevel'; level: NoiseSuppressionLevel }
  // Capability "account-join/1" only. Never accepted unless both ends negotiated it.
  | { type: 'prepareAccountJoin' }
  | { type: 'connectAccount'; challengeId: string };

/** Public half of a runtime-local challenge. The proof never leaves the runtime document. */
export interface AccountJoinOffer { challengeId: string; instance: string; epoch: number }
export interface BindingScope { instance: string; epoch: number }

export const errorCodes = [
  'unavailable', 'busy', 'invalid_state', 'unknown_channel', 'cancelled', 'operation_failed',
  'invalid_command', 'timeout', 'retired', 'incompatible_version',
] as const;
export type ErrorCode = typeof errorCodes[number];
export class ProtocolError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) { super(code); this.name = 'ProtocolError'; this.code = code; }
}

export interface RuntimeSnapshot {
  sessionGeneration: number;
  ready: boolean;
  connection: 'idle' | 'connecting' | 'connected' | 'failed' | 'interrupted' | 'disconnecting';
  directory: 'idle' | 'loading' | 'ready' | 'failed';
  channelId: string | null;
  channels: {id: string; name: string; parentId: string | null}[];
  members: {id: string; name: string; channelId: string; speaking: boolean; muted: boolean}[];
  microphone: 'idle' | 'requesting' | 'live' | 'muted' | 'denied' | 'failed';
  playback: 'idle' | 'ready' | 'blocked' | 'failed';
  error: null | 'permission_denied' | 'connection_failed' | 'connection_lost' | 'media_failed' | 'operation_failed';
  cleanup: 'idle' | 'pending' | 'complete' | 'failed';
  transport: 'unknown' | 'webrtc' | 'wss';
  /** v3 wire only when both peers grant rtc-negotiation/1. */
  rtcNegotiating?: boolean;
  /** Present on every v2/v3 snapshot and absent on the v1 wire. */
  noiseSuppression?: NoiseSuppressionState;
  /** Only present on Protocol v3. */
  voiceActivation?: VoiceActivationState;
  serverImages?: ServerImagesState;
  receiveMix?: MemberReceiveState[];
}
export interface RuntimeSnapshotV2 extends RuntimeSnapshot {
  noiseSuppression: NoiseSuppressionState;
}
export interface RuntimeSnapshotV3 extends RuntimeSnapshotV2 {
  voiceActivation: VoiceActivationState;
  serverImages: ServerImagesState;
  receiveMix: MemberReceiveState[];
}
export interface RuntimeAdapter {
  snapshot(version: ProtocolVersion): RuntimeSnapshot;
  subscribe(listener: () => void, version: ProtocolVersion): () => void;
  /** prepareAccountJoin resolves the offer bound to `scope`; every other command resolves nothing. */
  execute(command: Command, signal: AbortSignal, scope: BindingScope): Promise<void | AccountJoinOffer> | void | AccountJoinOffer;
  reset(): void;
}

