const DEFAULTS = {
  apiKey: '',
  model: 'deepseek-chat',
  ttsApiKey: '',
  ttsVoice: '',
};

const keyInput = document.getElementById('apiKey');
const modelInput = document.getElementById('model');
const ttsKeyInput = document.getElementById('ttsApiKey');
const ttsVoiceInput = document.getElementById('ttsVoice');
const testBtn = document.getElementById('testTts');
const statusEl = document.getElementById('status');

function showStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle('err', isError);
}

chrome.storage.sync.get(DEFAULTS, (settings) => {
  keyInput.value = settings.apiKey;
  modelInput.value = settings.model;
  ttsKeyInput.value = settings.ttsApiKey;
  ttsVoiceInput.value = settings.ttsVoice;
});

function saveSettings() {
  const settings = {
    apiKey: keyInput.value.trim(),
    model: modelInput.value.trim() || DEFAULTS.model,
    ttsApiKey: ttsKeyInput.value.trim(),
    ttsVoice: ttsVoiceInput.value.trim(),
  };
  return new Promise((resolve) => {
    chrome.storage.sync.set(settings, () => resolve(settings));
  });
}

document.getElementById('save').addEventListener('click', async () => {
  const settings = await saveSettings();
  ttsVoiceInput.value = settings.ttsVoice;
  showStatus(settings.apiKey ? '已保存' : '已保存（DeepSeek Key 还没填）');
  setTimeout(() => showStatus(''), 2000);
});

testBtn.addEventListener('click', async () => {
  const settings = await saveSettings();
  ttsVoiceInput.value = settings.ttsVoice;
  if (!settings.ttsApiKey) {
    showStatus('请先填写 Seed TTS API Key', true);
    return;
  }
  testBtn.disabled = true;
  showStatus('正在测试…');
  const result = await new Promise((resolve) => {
    chrome.runtime.sendMessage(
      { type: 'ep-seed-tts', text: 'Hello! This is a Seed TTS test from your reading assistant.' },
      (response) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response || { ok: false, error: '没有收到后台响应' });
      },
    );
  });
  testBtn.disabled = false;
  if (!result.ok || !result.dataUrl) {
    showStatus(`测试失败：${result.error || '未知错误'}`, true);
    return;
  }
  try {
    await new Audio(result.dataUrl).play();
    showStatus(result.voice ? `测试成功，已播放（音色：${result.voice}）` : '测试成功，已播放');
  } catch (_) {
    showStatus('音频已生成，但浏览器拦截了播放，请再点一次测试', true);
  }
  setTimeout(() => showStatus(''), 6000);
});
