/**
 * Azure 语音服务 · 发音评估（可选，需自备 Key）
 * 文档：Pronunciation Assessment REST API（16kHz / 16bit / 单声道 WAV）
 */

import { blobToWav16k } from './audio.js';

function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function isConfigured(cfg) {
  return Boolean(cfg && cfg.enabled && cfg.key && cfg.region);
}

/**
 * @param {{blob:Blob, referenceText:string, key:string, region:string,
 *          proxy?:string, language?:string}} opts
 */
export async function assess({ blob, referenceText, key, region, proxy = '', language = 'en-US' }) {
  if (!key || !region) throw new Error('还没填 Azure Key 或区域');

  const wav = await blobToWav16k(blob);
  const config = {
    ReferenceText: referenceText,
    GradingSystem: 'HundredMark',
    Granularity: 'Phoneme',
    EnableMiscue: true,
    PhonemeAlphabet: 'IPA',
    Dimension: 'Comprehensive',
  };

  const base = proxy
    ? `${proxy}${proxy.includes('?') ? '&' : '?'}region=${encodeURIComponent(region)}&language=${encodeURIComponent(language)}`
    : `https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${encodeURIComponent(language)}&format=detailed`;

  let res;
  try {
    res = await fetch(base, {
      method: 'POST',
      headers: {
        'Ocp-Apim-Subscription-Key': key,
        'Content-Type': 'audio/wav; codecs=audio/pcm; samplerate=16000',
        'Pronunciation-Assessment': toBase64Utf8(JSON.stringify(config)),
        Accept: 'application/json',
        ...(proxy ? { 'x-azure-region': region, 'x-azure-key': key } : {}),
      },
      body: wav,
    });
  } catch (err) {
    throw new Error('请求 Azure 失败：可能是跨域被拦截或网络不通。可以改用本地代理（server/azure_proxy.py）。');
  }

  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`Azure 返回了无法解析的内容（${res.status}）`);
  }

  if (!res.ok) {
    throw new Error(data?.error?.message || `Azure 返回 ${res.status}`);
  }
  if (data.RecognitionStatus && data.RecognitionStatus !== 'Success') {
    throw new Error(`识别未成功：${data.RecognitionStatus}`);
  }

  const best = (data.NBest || [])[0];
  if (!best) throw new Error('Azure 没有返回评分结果');

  return {
    overall: Math.round(best.PronScore ?? best.PronunciationAssessment?.PronScore ?? 0),
    accuracy: Math.round(best.AccuracyScore ?? 0),
    fluency: Math.round(best.FluencyScore ?? 0),
    completeness: Math.round(best.CompletenessScore ?? 0),
    prosody: best.ProsodyScore != null ? Math.round(best.ProsodyScore) : null,
    words: (best.Words || []).map((w) => ({
      word: w.Word,
      errorType: w.ErrorType || 'None',
      accuracy: Math.round(w.AccuracyScore ?? 0),
      phonemes: (w.Phonemes || []).map((p) => ({
        phoneme: p.Phoneme,
        score: Math.round(p.AccuracyScore ?? 0),
      })),
    })),
    raw: data,
  };
}
