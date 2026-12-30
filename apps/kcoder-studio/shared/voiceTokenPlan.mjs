// Token Plan lists these models via OpenAI compatibility, but serves audio via DashScope.
export const tokenPlanBase = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
export const tokenPlanModel = Object.freeze({
  asr: 'qwen-audio-3.0-asr-flash',
  tts: 'qwen-audio-3.0-tts-plus',
});
export const tokenPlanVoices = Object.freeze(['longanhuan_v3.6', 'longanlingxin', 'longanlufeng']);

export function isTokenPlanBase(value) {
  try {
    return new URL(value).href.replace(/\/+$/, '') === tokenPlanBase;
  } catch {
    return false;
  }
}
