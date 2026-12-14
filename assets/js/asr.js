/**
 * 浏览器语音识别（用于给录音打分）
 * 只能实时监听麦克风，不能吃录音文件，所以必须在录音的同时启动。
 */

const SR = typeof window !== 'undefined'
  ? window.SpeechRecognition || window.webkitSpeechRecognition
  : null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class LiveASR {
  static get supported() {
    return Boolean(SR);
  }

  static get reason() {
    if (SR) return '';
    return '当前浏览器不支持语音识别（请用 Chrome / Edge）';
  }

  constructor({ lang = 'en-US' } = {}) {
    if (!SR) throw new Error('当前浏览器不支持语音识别');
    this.lang = lang;
    this.finals = [];
    this.interim = '';
    this.errors = [];
    this.active = false;
    this.rec = null;
    this._resolve = null;
  }

  start() {
    this.active = true;
    this._spawn();
  }

  _spawn() {
    let rec;
    try {
      rec = new SR();
    } catch (err) {
      this.errors.push('init-failed');
      this.active = false;
      return;
    }
    this.rec = rec;
    rec.lang = this.lang;
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const res = event.results[i];
        const text = res[0]?.transcript || '';
        if (res.isFinal) {
          const clean = text.trim();
          if (clean) this.finals.push(clean);
        } else {
          interim += text;
        }
      }
      this.interim = interim.trim();
    };

    rec.onerror = (event) => {
      const err = event?.error || 'unknown';
      this.errors.push(err);
      if (err === 'not-allowed' || err === 'service-not-allowed') {
        this.active = false;
      }
    };

    rec.onend = () => {
      if (this.active) {
        // Chrome 静音几秒就会自动结束，这里续上
        try {
          rec.start();
        } catch {
          /* 已在运行时忽略 */
        }
      } else {
        this._resolve?.();
      }
    };

    try {
      rec.start();
    } catch (err) {
      this.errors.push('start-failed');
    }
  }

  get transcript() {
    return `${this.finals.join(' ')} ${this.interim}`.replace(/\s+/g, ' ').trim();
  }

  /** 结束并等待最后一段结果 */
  async finish(timeout = 2200) {
    this.active = false;
    const done = new Promise((resolve) => {
      this._resolve = resolve;
    });
    try {
      this.rec?.stop();
    } catch {
      /* ignore */
    }
    await Promise.race([done, sleep(timeout)]);
    this._resolve?.();
    // 给最后一次 onresult 一点时间落地
    await sleep(120);
    return this.transcript;
  }

  abort() {
    this.active = false;
    try {
      this.rec?.abort();
    } catch {
      /* ignore */
    }
  }
}
