export const tokenPlanBase: string;
export const tokenPlanModel: Readonly<Record<'asr' | 'tts', string>>;
export const tokenPlanVoices: readonly string[];
export function isTokenPlanBase(value: string): boolean;
