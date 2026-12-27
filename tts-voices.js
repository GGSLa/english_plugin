// Seed TTS 3.0 英文音色池
// 设置里音色留空时，从这里随机选一个；同一次朗读的所有分段共用同一个音色。
// 音色 ID 来自官方「音色列表-TTS3.0」中的英文音色。
globalThis.EP_TTS_VOICES = [
  'multi_female_jenny_v3_uranus_bigtts',
  'multi_female_scarlet_p1_v3_uranus_bigtts',
  'multi_female_sarah_v3_uranus_bigtts',
  'multi_male_jamie_v3_uranus_bigtts',
  'multi_male_tim_v3_uranus_bigtts',
  'multi_male_marcus_v3_uranus_bigtts',
];

globalThis.epPickSeedVoice = function epPickSeedVoice() {
  const voices = globalThis.EP_TTS_VOICES;
  if (!Array.isArray(voices) || !voices.length) return '';
  return voices[Math.floor(Math.random() * voices.length)];
};
