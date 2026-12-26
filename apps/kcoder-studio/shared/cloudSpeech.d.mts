export type CloudSpeechProtocol = 'volcengine' | 'tencent' | 'minimax';
export const cloudSpeechProtocols: readonly CloudSpeechProtocol[];
export function isCloudSpeech(protocol: unknown): protocol is CloudSpeechProtocol;
export function needsPcmSpeech(protocol?: string): boolean;
export const miniMaxBases: readonly string[];
export function cloudSpeechPreset(
  protocol: string,
  kind: 'asr' | 'tts',
  model?: string,
): {
  base: string;
  models: string[];
  voices: string[];
} | null;
