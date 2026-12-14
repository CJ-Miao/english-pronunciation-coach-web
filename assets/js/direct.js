/**
 * 浏览器直连 DashScope
 *
 * 阿里云允许跨域，所以纯静态页面可以直接调：
 *   - 朗读：qwen3-tts-flash → 返回一个音频地址 → 再取音频（OSS 也允许跨域）
 *   - 点评：compatible-mode 多模态接口，音频用 base64
 *
 * Key 只存在访问者自己的浏览器里，直接发给阿里云，不经过任何第三方服务器。
 */

export const QWEN_VOICES = [
  { id: 'qwen:Cherry', name: 'Cherry', gender: 'Female', locale: 'en-US', preferred: true },
  { id: 'qwen:Serena', name: 'Serena', gender: 'Female', locale: 'en-US', preferred: true },
  { id: 'qwen:Ethan', name: 'Ethan', gender: 'Male', locale: 'en-US', preferred: true },
  { id: 'qwen:Chelsie', name: 'Chelsie', gender: 'Female', locale: 'en-US', preferred: false },
  { id: 'qwen:Dylan', name: 'Dylan', gender: 'Male', locale: 'en-US', preferred: false },
];

const TTS_URL = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';
const CHAT_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';
const TTS_MODEL = 'qwen3-tts-flash';

export function voiceExists(id) {
  return QWEN_VOICES.some((v) => v.id === id);
}

function readError(data, status) {
  if (!data) return `HTTP ${status}`;
  if (typeof data.error === 'string') return data.error;
  if (data.error && data.error.message) return data.error.message;
  if (data.message) return data.message;
  return `HTTP ${status}`;
}

/** 合成朗读，返回 blob 对象 URL（可直接放进 <audio>） */
export async function directTTS({ text, voice, key }) {
  const raw = String(voice || '').replace(/^qwen:/, '');
  const name = voiceExists(`qwen:${raw}`) ? raw : 'Cherry';

  const res = await fetch(TTS_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: TTS_MODEL, input: { text, voice: name } }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(readError(data, res.status));

  const url = data && data.output && data.output.audio && data.output.audio.url;
  if (!url) throw new Error('朗读服务没有返回音频');

  // 千问返回的是 http:// 的 OSS 地址，https 页面里会被拦截，统一升级成 https
  const audio = await fetch(String(url).replace(/^http:/i, 'https:'));
  if (!audio.ok) throw new Error(`下载音频失败（${audio.status}）`);
  const blob = await audio.blob();
  return URL.createObjectURL(blob);
}

/** 直接调多模态接口，返回 message.content（字符串） */
export async function directChat({ messages, model, key, maxTokens = 1200 }) {
  const res = await fetch(CHAT_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: model || 'qwen3.5-omni-plus',
      messages,
      modalities: ['text'],
      enable_thinking: false,
      max_tokens: maxTokens,
    }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(readError(data, res.status));
  const choice = data && data.choices && data.choices[0];
  return (choice && choice.message && choice.message.content) || '';
}
