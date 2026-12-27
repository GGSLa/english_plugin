// Quora 阅读助手 - background service worker
// 网页脚本（content script）不能打开插件设置页，由这里代为打开

if (typeof importScripts === 'function') importScripts('tts-voices.js');

const TTS_DEFAULTS = { ttsApiKey: '', ttsVoice: '' };
const SEED_TTS_MODEL = 'doubao-seed-tts-3.0';
const SEED_TTS_ENDPOINT = 'https://voice.cn-beijing.volces.com/api/v3/text-to-speech';
const SEED_TTS_MAX_CHARS = 10000;
const SEED_TTS_TIMEOUT = 30000;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message === 'open-options') {
    chrome.runtime.openOptionsPage();
    return;
  }
  if (message && message.type === 'ep-seed-tts') {
    fetchSeedTtsAudio(message.text, message.voice)
      .then((result) => sendResponse({ ok: true, dataUrl: result.dataUrl, voice: result.voice }))
      .catch((error) => sendResponse({ ok: false, error: (error && error.message) || '未知错误' }));
    return true; // 异步回复
  }
});

function bytesToDataUrl(buffer, mime) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return `data:${mime};base64,${btoa(binary)}`;
}

// ---------- Seed TTS（火山引擎豆包语音合成 3.0） ----------

function getTtsSettings() {
  return new Promise((resolve) => {
    chrome.storage.sync.get(TTS_DEFAULTS, (saved) => resolve(saved || TTS_DEFAULTS));
  });
}

// 接口返回 JSONL：ready / audio / final / error 事件，audio 事件里是 Base64 音频片段
function parseSeedTtsText(raw) {
  const chunks = [];
  let errorMessage = '';
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch (_) {
      continue;
    }
    if (event.event === 'audio' && typeof event.audio === 'string') {
      const binary = atob(event.audio);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      chunks.push(bytes);
    } else if (event.event === 'error') {
      const detail = event.error || {};
      errorMessage = detail.message || detail.code || 'Seed TTS 返回错误';
    }
  }
  if (errorMessage) throw new Error(errorMessage);
  if (!chunks.length) throw new Error('Seed TTS 没有返回音频');

  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  if (total < 256) throw new Error('Seed TTS 返回的音频为空');
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function parseSeedTtsError(raw, status) {
  let message = '';
  try {
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const event = JSON.parse(trimmed);
      const detail = event.error || event;
      if (detail && typeof detail === 'object' && (detail.message || detail.code)) {
        message = detail.message || detail.code;
        break;
      }
    }
  } catch (_) {
    // 不是 JSON 就退回原始文本
  }
  if (!message) message = raw.trim().slice(0, 200);
  return `HTTP ${status}${message ? `: ${message}` : ''}`;
}

async function fetchSeedTtsAudio(text, requestedVoice) {
  const settings = await getTtsSettings();
  const apiKey = (settings.ttsApiKey || '').trim();
  if (!apiKey) throw new Error('没有填写 Seed TTS API Key');
  if (!text || !text.trim()) throw new Error('没有要朗读的文本');
  if (text.length > SEED_TTS_MAX_CHARS) throw new Error('文本超过 10000 字符');

  const typedVoice = typeof requestedVoice === 'string' ? requestedVoice.trim() : '';
  let voice = typedVoice || (settings.ttsVoice || '').trim();
  if (!voice) {
    voice = typeof globalThis.epPickSeedVoice === 'function' ? globalThis.epPickSeedVoice() : '';
  }
  if (!voice) throw new Error('没有可用的 Seed TTS 英文音色');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEED_TTS_TIMEOUT);
  try {
    const response = await fetch(`${SEED_TTS_ENDPOINT}/${encodeURIComponent(voice)}/streaming`, {
      method: 'POST',
      headers: {
        'X-Api-Key': apiKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text,
        model_id: SEED_TTS_MODEL,
        language_code: 'en',
        output_format: { format: 'mp3', sample_rate: 24000, bit_rate: 64000 },
        voice_settings: { speed: 1.0, volume: 1.0, pitch: 0 },
        enable_subtitle: false,
      }),
      signal: controller.signal,
    });
    const raw = await response.text();
    if (!response.ok) throw new Error(parseSeedTtsError(raw, response.status));
    return { dataUrl: bytesToDataUrl(parseSeedTtsText(raw), 'audio/mpeg'), voice };
  } catch (error) {
    if (error && error.name === 'AbortError') throw new Error('Seed TTS 请求超时');
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
