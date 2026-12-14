/**
 * AI 语音（本地服务 /api/tts，底层是 Edge 神经网络语音）
 *
 * 相比系统语音：句重音、连读、弱读都是模型生成的，听起来像真人在读稿。
 * 需要 `start.command` 起本地服务；不可用时自动退回系统语音。
 */

import { apiBase } from './config.js';
import { directTTS, QWEN_VOICES } from './direct.js';

const MAX_CACHE = 160;

export class AITTS {
  constructor(base = apiBase()) {
    this.base = base;
    this.available = false;
    this.voices = [];
    this.cache = new Map(); // key -> blob url
    this.audio = null;
    this._resolver = null;
    this.dashscopeKey = '';
    this.direct = false; // true = 浏览器直连阿里云（在线版）
  }

  async probe() {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const res = await fetch(`${this.base}/api/health`, { cache: 'no-store', signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) return false;
      const data = await res.json();
      // 本地版返回 edge，在线版（Worker + 千问 TTS）返回 qwen
      this.available = Boolean(data && (data.edge || data.qwen));
      return this.available;
    } catch {
      this.available = false;
      return false;
    }
  }

  async loadVoices() {
    if (!this.available) return [];
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      const res = await fetch(`${this.base}/api/voices`, { cache: 'no-store', signal: controller.signal });
      clearTimeout(timer);
      if (!res.ok) return [];
      const data = await res.json();
      this.voices = Array.isArray(data.voices) ? data.voices : [];
      return this.voices;
    } catch {
      return [];
    }
  }

  has(text, { voice = '', rate = 1 } = {}) {
    return this.cache.has(this.cacheKey(text, voice, rate));
  }

  cacheKey(text, voice, rate) {
    return `${voice}|${Number(rate).toFixed(2)}|${text}`;
  }

  /** 切到「浏览器直连」模式（在线版没有本地服务时用） */
  enableDirect() {
    this.direct = true;
    this.available = true;
    this.voices = QWEN_VOICES.map((v) => ({ ...v }));
  }

  /** 合成（带缓存），返回 blob url */
  async synth(text, { voice = '', rate = 1 } = {}) {
    const key = this.cacheKey(text, voice, rate);
    const hit = this.cache.get(key);
    if (hit) return hit;

    if (this.direct) {
      if (!this.dashscopeKey) throw new Error('还没填 DashScope API Key（设置 → AI 点评）');
      const url = await directTTS({ text, voice, key: this.dashscopeKey });
      this.cache.set(key, url);
      if (this.cache.size > MAX_CACHE) {
        const oldest = this.cache.keys().next().value;
        const oldUrl = this.cache.get(oldest);
        if (oldUrl) URL.revokeObjectURL(oldUrl);
        this.cache.delete(oldest);
      }
      return url;
    }

    const controller = new AbortController();
    // 长文本合成更慢，超时按字数放宽（整段 1500 字 ≈ 90 秒）
    const timeout = Math.max(30000, String(text).length * 60);
    const timer = setTimeout(() => controller.abort(), timeout);
    let res;
    try {
      res = await fetch(`${this.base}/api/tts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.dashscopeKey ? { 'x-dashscope-key': this.dashscopeKey } : {}),
        },
        body: JSON.stringify({ text, voice, rate }),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      let message = `合成失败（${res.status}）`;
      try {
        const data = await res.json();
        if (data && data.error) message = data.error;
      } catch {
        /* ignore */
      }
      throw new Error(message);
    }

    const blob = await res.blob();
    const url = URL.createObjectURL(blob);

    this.cache.set(key, url);
    if (this.cache.size > MAX_CACHE) {
      const oldest = this.cache.keys().next().value;
      const oldUrl = this.cache.get(oldest);
      if (oldUrl) URL.revokeObjectURL(oldUrl);
      this.cache.delete(oldest);
    }
    return url;
  }

  async synthBlob(text, opts) {
    const url = await this.synth(text, opts);
    return fetch(url).then((r) => r.blob());
  }

  /** 播放一段音频，直到结束或被 stop() 打断；rate 只用于在线版（服务端不调速） */
  play(url, rate = 1) {
    this.stop();
    return new Promise((resolve) => {
      const audio = new Audio(url);
      if (rate && Math.abs(rate - 1) > 0.01) {
        audio.playbackRate = Math.min(2, Math.max(0.5, rate));
        audio.preservesPitch = true;
      }
      this.audio = audio;
      this._resolver = resolve;
      const finish = () => {
        if (this.audio === audio) this.audio = null;
        if (this._resolver === resolve) this._resolver = null;
        resolve();
      };
      audio.onended = finish;
      audio.onerror = finish;
      audio.play().catch(finish);
    });
  }

  stop() {
    const audio = this.audio;
    this.audio = null;
    if (audio) {
      try {
        audio.pause();
      } catch {
        /* ignore */
      }
    }
    const resolver = this._resolver;
    this._resolver = null;
    if (resolver) resolver();
  }

  get speaking() {
    return Boolean(this.audio && !this.audio.paused);
  }

  clearCache() {
    this.cache.forEach((url) => URL.revokeObjectURL(url));
    this.cache.clear();
  }
}
