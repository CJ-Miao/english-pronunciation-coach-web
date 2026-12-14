/**
 * 语音合成封装（Web Speech API）
 */

const NOVELTY = [
  'bad news', 'good news', 'bahh', 'bells', 'boing', 'bubbles', 'cellos', 'jester',
  'organ', 'superstar', 'trinoids', 'whisper', 'wobble', 'zarvox', 'albert', 'fred',
  'ralph', 'junior', 'kathy', 'grandma', 'grandpa', 'eddy', 'flo', 'reed', 'rocko',
  'sandy', 'hysterical', 'deranged',
];

const NAME_PREFERENCE = [
  'natural', 'premium', 'enhanced', 'neural',
  'ava', 'samantha', 'daniel', 'alex', 'serena', 'kate', 'oliver',
  'google us english', 'google uk english female', 'google uk english male',
];

export class TTS {
  constructor() {
    this.supported = typeof window !== 'undefined' && 'speechSynthesis' in window;
    this._voices = [];
    this._ready = null;
    this._token = 0;
  }

  async ready() {
    if (!this.supported) throw new Error('当前浏览器不支持语音合成');
    if (this._ready) return this._ready;

    this._ready = new Promise((resolve) => {
      const take = () => {
        const list = window.speechSynthesis.getVoices();
        if (list && list.length) {
          this._voices = list.slice();
          return true;
        }
        return false;
      };

      if (take()) return;

      let settled = false;
      const onChange = () => {
        if (take() && !settled) {
          settled = true;
          window.speechSynthesis.removeEventListener('voiceschanged', onChange);
          resolve(this._voices);
        }
      };
      window.speechSynthesis.addEventListener('voiceschanged', onChange);

      setTimeout(() => {
        if (settled) return;
        settled = true;
        window.speechSynthesis.removeEventListener('voiceschanged', onChange);
        this._voices = window.speechSynthesis.getVoices() || [];
        resolve(this._voices);
      }, 2000);
    });

    return this._ready;
  }

  englishVoices() {
    const all = this._voices.filter((v) => /^en([-_]|$)/i.test(v.lang));
    const serious = all.filter((v) => !NOVELTY.some((n) => v.name.toLowerCase().includes(n)));
    return (serious.length ? serious : all).sort(
      (a, b) => scoreVoice(b) - scoreVoice(a) || a.name.localeCompare(b.name)
    );
  }

  findVoice(voiceURI) {
    if (!voiceURI) return null;
    return this._voices.find((v) => v.voiceURI === voiceURI) || null;
  }

  defaultVoice() {
    const list = this.englishVoices();
    if (!list.length) return null;
    // 优先美音，其次任何英语
    const us = list.find((v) => /^en[-_]US/i.test(v.lang));
    return us || list[0];
  }

  /**
   * @param {string} text
   * @param {{rate?:number, pitch?:number, voiceURI?:string, lang?:string,
   *          onStart?:()=>void, onEnd?:()=>void, onBoundary?:()=>void}} opts
   * @returns {Promise<{interrupted:boolean}>}
   */
  speak(text, opts = {}) {
    const { rate = 1, pitch = 1, voiceURI = '', lang = 'en-US' } = opts;
    return new Promise((resolve, reject) => {
      if (!this.supported) {
        reject(new Error('当前浏览器不支持语音合成'));
        return;
      }
      const synth = window.speechSynthesis;
      this._token += 1;
      const token = this._token;
      try {
        synth.cancel();
      } catch {
        /* ignore */
      }

      const utter = new SpeechSynthesisUtterance(String(text));
      utter.rate = Math.min(2, Math.max(0.5, rate));
      utter.pitch = pitch;
      utter.lang = lang;
      const voice = this.findVoice(voiceURI);
      if (voice) {
        utter.voice = voice;
        utter.lang = voice.lang;
      }

      let done = false;
      const finish = (interrupted) => {
        if (done) return;
        done = true;
        clearTimeout(guard);
        opts.onEnd?.();
        resolve({ interrupted });
      };

      // Chrome 有时不触发 onend，兜底超时
      const words = String(text).split(/\s+/).length;
      const estimate = ((words / 165) * 60 * 1000) / (rate || 1) + 6000;
      const guard = setTimeout(() => finish(false), Math.min(estimate, 120000));

      utter.onstart = () => {
        if (token !== this._token) return;
        opts.onStart?.();
      };
      utter.onend = () => {
        if (token !== this._token) return;
        finish(false);
      };
      utter.onerror = (event) => {
        if (token !== this._token) return;
        const err = event?.error || 'unknown';
        if (err === 'interrupted' || err === 'canceled' || err === 'not-allowed') {
          finish(true);
        } else {
          done = true;
          clearTimeout(guard);
          opts.onEnd?.();
          reject(new Error(`语音合成失败：${err}`));
        }
      };
      utter.onboundary = () => opts.onBoundary?.();

      try {
        synth.speak(utter);
      } catch (err) {
        done = true;
        clearTimeout(guard);
        reject(err);
      }
    });
  }

  cancel() {
    if (!this.supported) return;
    this._token += 1;
    try {
      window.speechSynthesis.cancel();
    } catch {
      /* ignore */
    }
  }

  get speaking() {
    return this.supported && window.speechSynthesis.speaking;
  }
}

function scoreVoice(v) {
  const name = `${v.name} ${v.voiceURI}`.toLowerCase();
  let s = 0;
  NAME_PREFERENCE.forEach((key, i) => {
    if (name.includes(key)) s += (NAME_PREFERENCE.length - i) * 10;
  });
  if (v.localService) s += 3;
  if (/^en[-_]US/i.test(v.lang)) s += 6;
  return s;
}
