/**
 * 千问 Omni 听音点评
 *
 * 把录音转成 16k 单声道 WAV → base64 → 本地服务 → DashScope（OpenAI 兼容接口）。
 * 模型直接「听」音频，给出发音点评，不需要先转文字。
 */

import { blobToWav16k } from './audio.js';
import { apiUrl } from './config.js';
import { directChat } from './direct.js';
import { buildCoachPrompt } from './coach-prompt.js';

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export async function encodeAudio(blob) {
  const wav = await blobToWav16k(blob);
  const buffer = await wav.arrayBuffer();
  return { base64: arrayBufferToBase64(buffer), format: 'wav', bytes: buffer.byteLength };
}

export function parseReview(text) {
  if (!text) throw new Error('模型没有返回内容');
  let raw = String(text).trim();
  // 去掉 ```json 包裹
  raw = raw.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error('模型返回的不是 JSON，可能被截断了');
  let data;
  try {
    data = JSON.parse(raw.slice(start, end + 1));
  } catch (err) {
    throw new Error('解析点评结果失败');
  }

  const num = (value, fallback = 0) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : fallback;
  };

  return {
    overall: num(data.overall, 0),
    accuracy: num(data.accuracy, 0),
    fluency: num(data.fluency, 0),
    intonation: num(data.intonation, 0),
    heard: String(data.heard || '').trim(),
    problems: Array.isArray(data.problems)
      ? data.problems
          .filter((p) => p && (p.word || p.issue))
          .slice(0, 6)
          .map((p) => ({ word: String(p.word || '').trim(), issue: String(p.issue || '').trim(), fix: String(p.fix || '').trim() }))
      : [],
    tips: Array.isArray(data.tips) ? data.tips.map((t) => String(t)).filter(Boolean).slice(0, 4) : [],
    raw: data,
  };
}

async function postJson(url, body, key, timeoutMs = 120000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-dashscope-key': key },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('请求超时了，检查一下网络');
    throw new Error('请求本地服务失败，确认 start.command 还开着');
  } finally {
    clearTimeout(timer);
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    /* ignore */
  }
  if (!res.ok) {
    const message = (data && (data.error || data.message)) || `HTTP ${res.status}`;
    throw new Error(typeof message === 'string' ? message : JSON.stringify(message));
  }
  return data;
}

/**
 * @param {{blob:Blob, reference:string, key:string, model:string, direct?:boolean}} opts
 * direct=true 时不走任何服务器，浏览器直接调阿里云（在线版用）
 */
export async function reviewPronunciation({ blob, reference, key, model, direct = false }) {
  const { base64, format } = await encodeAudio(blob);

  if (direct) {
    const content = await directChat({
      key,
      model,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'input_audio', input_audio: { data: `data:;base64,${base64}`, format } },
            { type: 'text', text: buildCoachPrompt(reference) },
          ],
        },
      ],
    });
    return parseReview(content);
  }

  const data = await postJson(apiUrl('/api/ai/review'), { reference, audio: base64, format, model }, key);
  return parseReview(data.content);
}

export async function probeKey({ key, model, direct = false }) {
  if (direct) {
    const content = await directChat({
      key,
      model,
      maxTokens: 16,
      messages: [{ role: 'user', content: '只回复两个字：正常' }],
    });
    return { ok: true, model, reply: (content || '').trim() };
  }
  const data = await postJson(apiUrl('/api/ai/probe'), { model }, key, 45000);
  return data;
}
