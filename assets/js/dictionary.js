/**
 * 查词：音标 + 真人发音（dictionaryapi.dev，免费、无需 key、支持 CORS）
 * 结果缓存在 localStorage，断网时可用已查过的词。
 */

const CACHE_KEY = 'pc.dict.v1';
const MAX_ENTRIES = 600;
const ENDPOINT = 'https://api.dictionaryapi.dev/api/v2/entries/en/';

let cache = loadCache();

function loadCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

let saveTimer = 0;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      const keys = Object.keys(cache);
      if (keys.length > MAX_ENTRIES) {
        keys
          .sort((a, b) => (cache[a].t || 0) - (cache[b].t || 0))
          .slice(0, keys.length - MAX_ENTRIES)
          .forEach((k) => delete cache[k]);
      }
      localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
    } catch {
      /* 存储满了就算了 */
    }
  }, 400);
}

export function peek(word) {
  const key = String(word || '').toLowerCase().trim();
  return cache[key] || null;
}

async function fetchJson(url, timeout = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(url, { signal: controller.signal, mode: 'cors' });
    if (!res.ok) throw new Error(res.status === 404 ? '词典里没找到这个词' : `查询失败（${res.status}）`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {string} word
 * @returns {Promise<{word:string, ipa:string, audio:string, meanings:{pos:string, defs:string[]}[], cached:boolean}>}
 */
export async function lookup(word) {
  const key = String(word || '').toLowerCase().trim().replace(/[^a-z'\-]/g, '');
  if (!key) throw new Error('无效的单词');

  const hit = cache[key];
  if (hit) return { ...hit, cached: true };

  let data;
  try {
    data = await fetchJson(ENDPOINT + encodeURIComponent(key));
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('查词超时，请检查网络');
    throw err;
  }

  const entry = Array.isArray(data) ? data[0] : null;
  if (!entry) throw new Error('词典里没找到这个词');

  const phonetics = Array.isArray(entry.phonetics) ? entry.phonetics : [];
  const ipa = entry.phonetic || (phonetics.find((p) => p && p.text) || {}).text || '';
  const audio = (phonetics.find((p) => p && p.audio) || {}).audio || '';

  const meanings = (entry.meanings || []).slice(0, 3).map((m) => ({
    pos: m.partOfSpeech || '',
    defs: (m.definitions || []).slice(0, 2).map((d) => d.definition).filter(Boolean),
  }));

  const result = { word: entry.word || key, ipa, audio, meanings, t: Date.now() };
  cache[key] = result;
  persist();
  return { ...result, cached: false };
}

export function clearCache() {
  cache = {};
  try {
    localStorage.removeItem(CACHE_KEY);
  } catch {
    /* ignore */
  }
}
