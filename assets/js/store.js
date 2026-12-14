/**
 * 本地存储（localStorage）
 */

const KEY = 'pc.state.v1';

const DEFAULTS = {
  version: 1,
  settings: {
    engine: 'ai', // 'ai' | 'system'
    aiVoice: '',
    voiceURI: '',
    rate: 1,
    noiseSuppression: true,
    useASR: true,
    qwen: { enabled: false, key: '', model: 'qwen3.5-omni-plus' },
    azure: { enabled: false, key: '', region: '', proxy: '' },
  },
  progress: {}, // hash -> { attempts, best, last, mastered, missed, updatedAt }
  wordbook: [], // [{ word, ipa, addedAt }]
  lastInput: '',
  lastEditedAt: 0,
};

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function merge(base, saved) {
  const out = clone(base);
  if (!saved || typeof saved !== 'object') return out;

  out.lastInput = typeof saved.lastInput === 'string' ? saved.lastInput : out.lastInput;
  out.progress = saved.progress && typeof saved.progress === 'object' ? saved.progress : {};
  out.wordbook = Array.isArray(saved.wordbook) ? saved.wordbook.filter((w) => w && w.word) : [];

  if (saved.settings && typeof saved.settings === 'object') {
    const s = saved.settings;
    if (typeof s.voiceURI === 'string') out.settings.voiceURI = s.voiceURI;
    if (typeof s.aiVoice === 'string') out.settings.aiVoice = s.aiVoice;
    if (s.engine === 'ai' || s.engine === 'system') out.settings.engine = s.engine;
    if (Number.isFinite(s.rate)) out.settings.rate = clamp(s.rate, 0.6, 1.3);
    if (typeof s.noiseSuppression === 'boolean') out.settings.noiseSuppression = s.noiseSuppression;
    if (typeof s.useASR === 'boolean') out.settings.useASR = s.useASR;
    if (s.qwen && typeof s.qwen === 'object') {
      out.settings.qwen = {
        enabled: Boolean(s.qwen.enabled),
        key: typeof s.qwen.key === 'string' ? s.qwen.key : '',
        model: typeof s.qwen.model === 'string' && s.qwen.model ? s.qwen.model : 'qwen3.5-omni-plus',
      };
    }
    if (s.azure && typeof s.azure === 'object') {
      out.settings.azure = { ...out.settings.azure, ...s.azure, enabled: Boolean(s.azure.enabled) };
    }
  }
  return out;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function read() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export const state = merge(DEFAULTS, read());

let timer = 0;
export function save() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(state));
    } catch (err) {
      console.warn('保存失败（可能是存储空间不足）', err);
    }
  }, 180);
}

export function saveNow() {
  clearTimeout(timer);
  try {
    localStorage.setItem(KEY, JSON.stringify(state));
  } catch (err) {
    console.warn('保存失败', err);
  }
}

export function progressOf(hash) {
  return state.progress[hash] || null;
}

export function setProgress(hash, patch) {
  const prev = state.progress[hash] || { attempts: 0, best: 0, last: 0, mastered: false, missed: [] };
  state.progress[hash] = { ...prev, ...patch, updatedAt: Date.now() };
  save();
  return state.progress[hash];
}

export function clearProgress() {
  state.progress = {};
  saveNow();
}

export function resetAll() {
  state.settings = clone(DEFAULTS.settings);
  state.progress = {};
  state.wordbook = [];
  state.lastInput = '';
  saveNow();
}
