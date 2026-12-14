/**
 * 录音、解码、波形、WAV 导出
 */

let sharedCtx = null;

export function audioContext() {
  if (!sharedCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) throw new Error('浏览器不支持 Web Audio');
    sharedCtx = new Ctx();
  }
  if (sharedCtx.state === 'suspended') {
    sharedCtx.resume().catch(() => {});
  }
  return sharedCtx;
}

const MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/ogg;codecs=opus',
  'audio/mp4',
];

export function pickMime() {
  if (typeof MediaRecorder === 'undefined') return '';
  const supported = typeof MediaRecorder.isTypeSupported === 'function'
    ? (t) => MediaRecorder.isTypeSupported(t)
    : () => false;
  return MIME_CANDIDATES.find(supported) || '';
}

export class Recorder {
  constructor() {
    this.mr = null;
    this.stream = null;
    this.analyser = null;
    this.data = null;
    this.startedAt = 0;
  }

  /** @param {{noiseSuppression?:boolean, deviceId?:string}} opts */
  async start(opts = {}) {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('当前页面无法访问麦克风（需要 https 或 localhost）');
    }
    const { noiseSuppression = true, deviceId = '' } = opts;

    this.chunks = [];
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression,
        autoGainControl: false,
        channelCount: 1,
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
      },
    });

    const ctx = audioContext();
    this.source = ctx.createMediaStreamSource(this.stream);
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 1024;
    this.analyser.smoothingTimeConstant = 0.55;
    this.source.connect(this.analyser);
    this.data = new Float32Array(this.analyser.fftSize);

    const mime = pickMime();
    this.mime = mime || '';
    this.mr = mime
      ? new MediaRecorder(this.stream, { mimeType: mime, audioBitsPerSecond: 128000 })
      : new MediaRecorder(this.stream);
    this.mr.ondataavailable = (e) => {
      if (e.data && e.data.size) this.chunks.push(e.data);
    };
    this.stopped = new Promise((resolve) => {
      this.mr.onstop = resolve;
    });

    this.startedAt = performance.now();
    this.mr.start(200);
    this.active = true;
  }

  /** 实时波形（-1..1） */
  live() {
    if (!this.analyser) return null;
    this.analyser.getFloatTimeDomainData(this.data);
    return this.data;
  }

  get level() {
    if (!this.data) return 0;
    let sum = 0;
    for (let i = 0; i < this.data.length; i++) sum += this.data[i] * this.data[i];
    return Math.sqrt(sum / this.data.length);
  }

  async stop() {
    if (!this.mr || this.mr.state === 'inactive') return null;
    this.active = false;
    this.mr.stop();
    await this.stopped;
    this.stream?.getTracks().forEach((t) => t.stop());
    try {
      this.source?.disconnect();
    } catch {
      /* ignore */
    }

    const elapsed = (performance.now() - this.startedAt) / 1000;
    const type = (this.mime || this.mr.mimeType || 'audio/webm').split(';')[0];
    const blob = new Blob(this.chunks, { type });
    const url = URL.createObjectURL(blob);

    let buffer = null;
    try {
      buffer = await decodeAudio(blob);
    } catch (err) {
      console.warn('解码录音失败', err);
    }

    const trimmed = buffer ? trimSilence(buffer) : null;
    return {
      blob,
      url,
      mime: type,
      elapsed,
      duration: buffer ? buffer.duration : elapsed,
      speechDuration: trimmed ? trimmed.duration : elapsed,
      buffer,
      trimmed,
      peaks: buffer ? peaksFromBuffer(buffer, 420) : new Float32Array(0),
    };
  }

  abort() {
    try {
      this.mr?.stop();
    } catch {
      /* ignore */
    }
    this.stream?.getTracks().forEach((t) => t.stop());
  }
}

export function decodeAudio(blob) {
  const ctx = audioContext();
  return blob.arrayBuffer().then(
    (arr) =>
      new Promise((resolve, reject) => {
        const copy = arr.slice(0);
        let settled = false;
        const done = (buf) => {
          if (settled) return;
          settled = true;
          resolve(buf);
        };
        const fail = (err) => {
          if (settled) return;
          settled = true;
          reject(err || new Error('无法解码录音'));
        };
        try {
          const p = ctx.decodeAudioData(copy, done, fail);
          if (p && typeof p.then === 'function') p.then(done, fail);
        } catch (err) {
          fail(err);
        }
      })
  );
}

export function toMono(buffer) {
  const ch = buffer.numberOfChannels;
  const len = buffer.length;
  if (ch === 1) return buffer.getChannelData(0).slice();
  const out = new Float32Array(len);
  for (let c = 0; c < ch; c++) {
    const data = buffer.getChannelData(c);
    for (let i = 0; i < len; i++) out[i] += data[i];
  }
  for (let i = 0; i < len; i++) out[i] /= ch;
  return out;
}

/** 去掉首尾静音，返回秒 */
export function trimSilence(buffer, { threshold = 0.006, pad = 0.12 } = {}) {
  const samples = toMono(buffer);
  const rate = buffer.sampleRate;
  const win = Math.max(64, Math.floor(rate * 0.02));
  const limit = Math.floor(samples.length / win);
  let first = -1;
  let last = -1;

  for (let w = 0; w < limit; w++) {
    let sum = 0;
    const start = w * win;
    for (let i = start; i < start + win; i++) sum += samples[i] * samples[i];
    const rms = Math.sqrt(sum / win);
    if (rms > threshold) {
      if (first === -1) first = w;
      last = w;
    }
  }

  if (first === -1) return { start: 0, end: buffer.duration, duration: buffer.duration };

  const start = Math.max(0, (first * win) / rate - pad);
  const end = Math.min(buffer.duration, ((last + 1) * win) / rate + pad);
  return { start, end, duration: Math.max(0.05, end - start) };
}

/** 波形峰值（0..1），用于静态绘制 */
export function peaksFromBuffer(buffer, buckets = 400) {
  const samples = toMono(buffer);
  const size = Math.max(1, Math.floor(samples.length / buckets));
  const out = new Float32Array(buckets);
  for (let b = 0; b < buckets; b++) {
    let peak = 0;
    const start = b * size;
    const end = Math.min(samples.length, start + size);
    for (let i = start; i < end; i++) {
      const v = Math.abs(samples[i]);
      if (v > peak) peak = v;
    }
    out[b] = peak;
  }
  // 归一化
  let max = 0;
  for (let i = 0; i < out.length; i++) max = Math.max(max, out[i]);
  if (max > 0.001) for (let i = 0; i < out.length; i++) out[i] = out[i] / max;
  return out;
}

export function resampleLinear(samples, srcRate, dstRate) {
  if (srcRate === dstRate) return samples;
  const ratio = srcRate / dstRate;
  const outLen = Math.floor(samples.length / ratio);
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = samples[i0] * (1 - frac) + samples[i1] * frac;
  }
  return out;
}

export function encodeWav(samples, sampleRate) {
  const len = samples.length;
  const bytes = new ArrayBuffer(44 + len * 2);
  const view = new DataView(bytes);
  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + len * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, len * 2, true);

  let offset = 44;
  for (let i = 0; i < len; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }
  return new Blob([bytes], { type: 'audio/wav' });
}

export async function blobToWav(blob) {
  const buffer = await decodeAudio(blob);
  return encodeWav(toMono(buffer), buffer.sampleRate);
}

/** Azure REST 需要 16kHz 16bit 单声道 WAV */
export async function blobToWav16k(blob) {
  const buffer = await decodeAudio(blob);
  const mono = toMono(buffer);
  const resampled = resampleLinear(mono, buffer.sampleRate, 16000);
  return encodeWav(resampled, 16000);
}

export function formatTime(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  const m = Math.floor(s / 60);
  const rest = s - m * 60;
  return `${String(m).padStart(2, '0')}:${rest.toFixed(1).padStart(4, '0')}`;
}

/* ---------------- 画布绘制 ---------------- */

function fitCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w: rect.width, h: rect.height };
}

function cssVar(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

export function drawIdle(canvas) {
  const { ctx, w, h } = fitCanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  const mid = h / 2;
  ctx.strokeStyle = cssVar('--line-strong', '#d0d5dd');
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, mid);
  ctx.lineTo(w, mid);
  ctx.stroke();
}

export function drawPeaks(canvas, peaks, { played = 0 } = {}) {
  const { ctx, w, h } = fitCanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  if (!peaks || !peaks.length) {
    drawIdle(canvas);
    return;
  }

  const mid = h / 2;
  const barW = Math.max(1, w / peaks.length);
  const accent = cssVar('--accent', '#2f5dff');
  const rest = cssVar('--line-strong', '#d0d5dd');
  const playedX = w * Math.max(0, Math.min(1, played));

  for (let i = 0; i < peaks.length; i++) {
    const x = i * barW;
    const amp = Math.max(0.035, peaks[i]) * (h * 0.46);
    ctx.fillStyle = x <= playedX ? accent : rest;
    const bw = Math.max(1, barW - 1);
    ctx.fillRect(x, mid - amp, bw, amp * 2);
  }

  ctx.fillStyle = accent;
  if (played < 0.999) ctx.fillRect(playedX, 0, 1.5, h);
}

export function drawLive(canvas, data) {
  const { ctx, w, h } = fitCanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  const mid = h / 2;
  const accent = cssVar('--accent', '#2f5dff');
  const bad = cssVar('--bad', '#c02b2b');

  ctx.strokeStyle = cssVar('--line-strong', '#d0d5dd');
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, mid);
  ctx.lineTo(w, mid);
  ctx.stroke();

  if (!data || !data.length) return;

  const step = data.length / w;
  ctx.beginPath();
  for (let x = 0; x < w; x++) {
    const i = Math.floor(x * step);
    const y = mid - data[i] * (h * 0.44);
    if (x === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.strokeStyle = accent;
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.stroke();

  // 音量指示
  let sum = 0;
  for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
  const rms = Math.sqrt(sum / data.length);
  const levelW = Math.min(1, rms * 9) * w * 0.32;
  ctx.fillStyle = rms > 0.02 ? accent : bad;
  ctx.globalAlpha = 0.16;
  ctx.fillRect(0, 0, levelW, 4);
  ctx.globalAlpha = 1;
}
