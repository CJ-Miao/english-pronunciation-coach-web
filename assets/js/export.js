/**
 * 导出：录制标签页声音 → 按句切片 → 打包 zip
 */

import { decodeAudio, toMono, encodeWav, pickMime } from './audio.js';

/* ---------------- 极简 ZIP（store 模式，不压缩） ---------------- */

let CRC_TABLE = null;

function crcTable() {
  if (CRC_TABLE) return CRC_TABLE;
  CRC_TABLE = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC_TABLE[n] = c >>> 0;
  }
  return CRC_TABLE;
}

function crc32(bytes) {
  const table = crcTable();
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const time = ((date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() / 2)) & 0xffff;
  const day = (((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()) & 0xffff;
  return { time, day };
}

/**
 * @param {{name:string, data:Uint8Array|string}[]} files
 * @returns {Blob}
 */
export function makeZip(files) {
  const enc = new TextEncoder();
  const entries = files.map((f) => ({
    name: enc.encode(f.name),
    data: typeof f.data === 'string' ? enc.encode(f.data) : f.data,
  }));

  const { time, day } = dosDateTime();
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const entry of entries) {
    const crc = crc32(entry.data);
    const local = new Uint8Array(30 + entry.name.length);
    const view = new DataView(local.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, 20, true);
    view.setUint16(6, 0x0800, true); // UTF-8 文件名
    view.setUint16(8, 0, true);
    view.setUint16(10, time, true);
    view.setUint16(12, day, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, entry.data.length, true);
    view.setUint32(22, entry.data.length, true);
    view.setUint16(26, entry.name.length, true);
    view.setUint16(28, 0, true);
    local.set(entry.name, 30);

    chunks.push(local, entry.data);

    const cd = new Uint8Array(46 + entry.name.length);
    const cview = new DataView(cd.buffer);
    cview.setUint32(0, 0x02014b50, true);
    cview.setUint16(4, 20, true);
    cview.setUint16(6, 20, true);
    cview.setUint16(8, 0x0800, true);
    cview.setUint16(10, 0, true);
    cview.setUint16(12, time, true);
    cview.setUint16(14, day, true);
    cview.setUint32(16, crc, true);
    cview.setUint32(20, entry.data.length, true);
    cview.setUint32(24, entry.data.length, true);
    cview.setUint16(28, entry.name.length, true);
    cview.setUint16(30, 0, true);
    cview.setUint16(32, 0, true);
    cview.setUint16(34, 0, true);
    cview.setUint16(36, 0, true);
    cview.setUint32(38, 0, true);
    cview.setUint32(42, offset, true);
    cd.set(entry.name, 46);
    central.push(cd);

    offset += local.length + entry.data.length;
  }

  const cdSize = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const eview = new DataView(end.buffer);
  eview.setUint32(0, 0x06054b50, true);
  eview.setUint16(8, entries.length, true);
  eview.setUint16(10, entries.length, true);
  eview.setUint32(12, cdSize, true);
  eview.setUint32(16, offset, true);

  return new Blob([...chunks, ...central, end], { type: 'application/zip' });
}

/* ---------------- 录制标签页并切片 ---------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fade(samples, rate, ms = 8) {
  const n = Math.min(Math.floor((rate * ms) / 1000), Math.floor(samples.length / 2));
  for (let i = 0; i < n; i++) {
    const g = i / n;
    samples[i] *= g;
    samples[samples.length - 1 - i] *= g;
  }
}

/**
 * @param {{sentences:string[], speak:Function, rate?:number, voiceURI?:string,
 *          onProgress?:(done:number,total:number,phase:string)=>void}} opts
 */
export async function captureSentenceAudio({ sentences, speak, rate = 1, voiceURI = '', onProgress }) {
  if (!navigator.mediaDevices?.getDisplayMedia) {
    throw new Error('当前浏览器不支持「录制标签页」，请用 Chrome / Edge');
  }

  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: 1 },
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
    preferCurrentTab: true,
    selfBrowserSurface: 'include',
    systemAudio: 'include',
  });

  const audioTracks = stream.getAudioTracks();
  if (!audioTracks.length) {
    stream.getTracks().forEach((t) => t.stop());
    throw new Error('没有捕获到声音。请重新导出，并在共享窗口里勾选「分享标签页音频」。');
  }

  const audioStream = new MediaStream(audioTracks);
  const mime = pickMime();
  const recorder = mime
    ? new MediaRecorder(audioStream, { mimeType: mime, audioBitsPerSecond: 160000 })
    : new MediaRecorder(audioStream);

  const chunks = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size) chunks.push(e.data);
  };
  const stopped = new Promise((resolve) => {
    recorder.onstop = resolve;
  });

  const t0 = performance.now();
  recorder.start(250);

  const marks = [];
  const total = sentences.length;

  try {
    for (let i = 0; i < total; i++) {
      onProgress?.(i, total, `正在朗读第 ${i + 1} / ${total} 句`);
      const mark = { start: 0, end: 0 };
      await speak(sentences[i], {
        rate,
        voiceURI,
        onStart: () => {
          mark.start = performance.now() - t0;
        },
        onEnd: () => {
          mark.end = performance.now() - t0;
        },
      });
      if (!mark.end) mark.end = performance.now() - t0;
      if (!mark.start) mark.start = Math.max(0, mark.end - 800);
      marks.push(mark);
      await sleep(180);
    }
  } finally {
    const stopAt = (performance.now() - t0) / 1000;
    try {
      recorder.stop();
    } catch {
      /* ignore */
    }
    await Promise.race([stopped, sleep(2500)]);
    stream.getTracks().forEach((t) => t.stop());

    onProgress?.(total, total, '正在切片并打包…');

    const blob = new Blob(chunks, { type: (mime || 'audio/webm').split(';')[0] });
    const buffer = await decodeAudio(blob);
    const mono = toMono(buffer);
    const sr = buffer.sampleRate;

    // 修正录音管线带来的固定延迟
    const drift = Math.max(-0.6, Math.min(0.6, buffer.duration - stopAt));

    const files = [];
    const manifest = ['# 句子对照表', ''];

    const full = mono.slice();
    files.push({ name: '00-整段.wav', data: new Uint8Array(await encodeWav(full, sr).arrayBuffer()) });

    for (let i = 0; i < total; i++) {
      const mark = marks[i] || { start: 0, end: buffer.duration * 1000 };
      const start = Math.max(0, (mark.start / 1000) + drift - 0.18);
      const end = Math.min(buffer.duration, (mark.end / 1000) + drift + 0.32);
      if (end - start < 0.15) continue;

      const slice = mono.slice(
        Math.floor(start * sr),
        Math.floor(end * sr)
      );
      fade(slice, sr);
      const wav = await encodeWav(slice, sr).arrayBuffer();
      const num = String(i + 1).padStart(2, '0');
      files.push({ name: `${num}.wav`, data: new Uint8Array(wav) });
      manifest.push(`${num}.wav  ${sentences[i]}`);
    }

    manifest.push('', `导出时间：${new Date().toLocaleString()}`);
    files.push({ name: '句子对照表.txt', data: manifest.join('\n') });

    return { zip: makeZip(files), count: total };
  }
}

/* ---------------- 下载 ---------------- */

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    URL.revokeObjectURL(url);
    a.remove();
  }, 4000);
}

export function downloadText(text, filename) {
  downloadBlob(new Blob([text], { type: 'text/markdown;charset=utf-8' }), filename);
}

export function timestampName(prefix = '') {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  return prefix ? `${prefix}-${stamp}` : stamp;
}
