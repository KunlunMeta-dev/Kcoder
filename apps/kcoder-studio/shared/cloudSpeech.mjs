// Presets are shared by the editor and Gateway. A cloud profile can only
// address the listed vendor endpoints, never a user-provided signing target.
export const cloudSpeechProtocols = Object.freeze(['volcengine', 'tencent', 'minimax']);

export function isCloudSpeech(protocol) {
  return cloudSpeechProtocols.includes(protocol);
}

export function needsPcmSpeech(protocol) {
  return protocol === 'azure' || isCloudSpeech(protocol);
}

export const miniMaxBases = Object.freeze(['https://api.minimax.cn/v1', 'https://api.minimax.io/v1']);

export function cloudSpeechPreset(protocol, kind, model) {
  const asr = kind === 'asr';
  switch (protocol) {
    case 'volcengine':
      return {
        base: 'https://openspeech.bytedance.com/api/v3',
        models: asr ? ['volc.bigasr.auc_turbo'] : ['seed-tts-2.0', 'seed-tts-1.0', 'seed-tts-1.0-concurr'],
        voices: asr
          ? []
          : model?.startsWith('seed-tts-1.0')
            ? ['zh_female_tianmeixiaoyuan_moon_bigtts', 'zh_female_linjianvhai_moon_bigtts']
            : [
                'zh_female_vv_uranus_bigtts',
                'zh_male_ruyaqingnian_uranus_bigtts',
                'zh_female_tianmeitaozi_uranus_bigtts',
                'zh_male_huolixiaoge_uranus_bigtts',
                'zh_female_xiaohe_uranus_bigtts',
                'zh_male_linjiananhai_uranus_bigtts',
              ],
      };
    case 'tencent':
      return {
        base: asr ? 'https://asr.tencentcloudapi.com' : 'https://tts.tencentcloudapi.com',
        models: asr
          ? ['16k_zh', '16k_zh-PY', '16k_en', '16k_yue', '16k_ja', '16k_ko', '16k_zh_medical']
          : ['TextToVoice'],
        voices: asr ? [] : ['101001', '101004', '101008'],
      };
    case 'minimax':
      return {
        base: miniMaxBases[0],
        models: asr
          ? ['asr-1.0']
          : [
              'speech-2.8-turbo',
              'speech-2.8-hd',
              'speech-2.6-turbo',
              'speech-2.6-hd',
              'speech-02-turbo',
              'speech-02-hd',
            ],
        voices: asr ? [] : ['male-qn-qingse', 'female-shaonv', 'female-yujie'],
      };
    default:
      return null;
  }
}
