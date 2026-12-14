/**
 * 发音练习台 · 主控制器
 */

import { splitSentences, hashText } from './segment.js';
import { TTS } from './tts.js';
import { AITTS } from './ai-tts.js';
import {
  Recorder,
  drawIdle,
  drawLive,
  drawPeaks,
  formatTime,
} from './audio.js';
import { scoreSentence, tokenizeWords, countWords } from './score.js';
import { LiveASR } from './asr.js';
import { lookup, peek } from './dictionary.js';
import { reviewPronunciation, probeKey } from './ai-review.js';
import { apiBase, setApiBase } from './config.js';
import * as azure from './azure.js';
import { state, save, setProgress, progressOf, clearProgress, resetAll } from './store.js';
import { captureSentenceAudio, downloadBlob, downloadText, timestampName, makeZip } from './export.js';

const $ = (sel) => document.querySelector(sel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SAMPLE_TEXT = `Good morning, everyone. Thank you for having me today.

My name is Li Ming, and I'm a third-year student majoring in computer science. I'm here today because I'm genuinely excited about this role, and I'd like to show you why.

Over the past two years, I've built three projects from scratch. The most challenging one was a scheduling system used by more than two thousand students. What made it difficult wasn't the code itself, but understanding what people actually needed.

If I had to describe myself in one sentence, I would say that I'm someone who asks a lot of questions before writing a single line of code. I believe that's the difference between solving a problem and solving the right problem.

That's all for my introduction. I'm happy to answer your questions.`;

const tts = new TTS();
const ai = new AITTS(apiBase());

let activePlaybacks = 0;

const app = {
  sentences: [], // { id, text, hash }
  current: 0,
  recordings: new Map(), // hash -> { blob,url,peaks,duration,speechDuration,hyp,score }
  rec: null,
  starting: false,
  processing: false,
  recordingTarget: null,
  asr: null,
  recTimer: 0,
  recRaf: 0,
  recStartedAt: 0,
  playingAll: false,
  abortPlay: false,
  playSeq: 0,
};

/* ============================================================
   初始化
   ============================================================ */

async function init() {
  if (location.protocol === 'file:') return;

  bindEvents();
  restoreInput();

  // 先用系统语音把界面填好，AI 服务探测放到后面，避免网络慢时页面卡住
  fillVoiceSelects();
  syncSettingsUI();
  updateWordbookCount();

  try {
    await tts.ready();
  } catch (err) {
    console.warn(err);
  }
  fillVoiceSelects();

  try {
    const ok = await ai.probe();
    if (ok) {
      await ai.loadVoices();
    } else if (qwenCfg().key) {
      // 纯静态页面（GitHub Pages）：没有本地服务，直接让浏览器调千问
      ai.enableDirect();
    }
  } catch (err) {
    console.warn(err);
  }

  fillVoiceSelects();
  syncSettingsUI();
  updateEngineBadge();
  updateApiBanner();

  if (!LiveASR.supported) {
    $('#rec-hint').textContent = '当前浏览器不支持语音识别，只能录音对比';
  }
}

function restoreInput() {
  const text = state.lastInput || '';
  $('#input-text').value = text;
  updateInputStats();
}

function updateInputStats() {
  const text = $('#input-text').value;
  const words = countWords(text);
  const sentences = splitSentences(text).length;
  $('#input-stats').textContent = `${words} 词 · ${sentences} 句`;
  $('#input-hint').textContent = words > 0 ? '按句切分，可随时手动调整' : '';
}

/* ============================================================
   事件绑定
   ============================================================ */

function bindEvents() {
  // 输入页
  $('#btn-start').addEventListener('click', startPractice);
  $('#btn-sample').addEventListener('click', () => {
    $('#input-text').value = SAMPLE_TEXT;
    updateInputStats();
    state.lastInput = SAMPLE_TEXT;
    save();
  });
  $('#btn-clear-input').addEventListener('click', () => {
    $('#input-text').value = '';
    updateInputStats();
  });
  $('#btn-preview-voice').addEventListener('click', () => {
    const sample = 'Good morning, everyone. Thank you for having me today. Let me tell you a little about myself.';
    speakText(sample).catch((err) => toast(err.message, 'error'));
  });

  let inputTimer = 0;
  $('#input-text').addEventListener('input', () => {
    clearTimeout(inputTimer);
    inputTimer = setTimeout(() => {
      updateInputStats();
      state.lastInput = $('#input-text').value;
      save();
    }, 250);
  });

  // 语音 / 语速
  $('#voice-select-input').addEventListener('change', (e) => setVoice(e.target.value));
  $('#settings-voice').addEventListener('change', (e) => setVoice(e.target.value));
  $('#rate-input').addEventListener('input', (e) => setRate(Number(e.target.value)));
  $('#settings-rate').addEventListener('input', (e) => setRate(Number(e.target.value)));

  // 侧栏
  $('#btn-back').addEventListener('click', goBackToInput);
  $('#filter-unmastered').addEventListener('change', renderSentenceList);
  $('#btn-play-all').addEventListener('click', togglePlayAll);
  $('#btn-export-audio').addEventListener('click', openExportDialog);
  $('#btn-export-report').addEventListener('click', exportReport);
  $('#sentence-list').addEventListener('click', (e) => {
    const item = e.target.closest('.sitem');
    if (!item) return;
    if (app.rec) {
      toast('先停止录音再切换句子');
      return;
    }
    stopPlayback();
    selectSentence(Number(item.dataset.index));
  });

  // 舞台
  $('#btn-play').addEventListener('click', () => togglePlay('normal'));
  $('#btn-slow').addEventListener('click', () => togglePlay('slow'));
  $('#btn-record').addEventListener('click', () => (app.rec ? stopRecording() : startRecording()));
  $('#btn-compare').addEventListener('click', comparePlay);
  $('#btn-play-mine').addEventListener('click', playMine);
  $('#btn-download-mine').addEventListener('click', downloadMine);
  $('#btn-prev').addEventListener('click', () => step(-1));
  $('#btn-next').addEventListener('click', () => step(1));
  $('#btn-mastered').addEventListener('click', toggleMastered);
  $('#btn-merge-next').addEventListener('click', mergeNext);
  $('#btn-edit-sentence').addEventListener('click', openEditDialog);
  $('#btn-azure-assess').addEventListener('click', runAzure);
  $('#btn-ai-review').addEventListener('click', runAIReview);
  $('#btn-ai-auto').addEventListener('click', toggleAIAuto);
  $('#btn-qwen-test').addEventListener('click', testQwen);
  $('#btn-api-fix').addEventListener('click', () => {
    $('#dlg-settings').showModal();
    syncSettingsUI();
    $('#api-base').scrollIntoView({ block: 'center' });
  });
  $('#btn-api-test').addEventListener('click', testApiBase);
  $('#sentence-text').addEventListener('click', (e) => {
    const word = e.target.closest('.w');
    if (word) openWordDialog(word.dataset.word || word.textContent);
  });
  $('#word-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (chip) openWordDialog(chip.dataset.word);
  });

  // 弹窗
  $('#btn-help').addEventListener('click', () => $('#dlg-help').showModal());
  $('#dlg-help-close').addEventListener('click', () => $('#dlg-help').close());
  $('#btn-settings').addEventListener('click', () => {
    syncSettingsUI();
    $('#dlg-settings').showModal();
  });
  $('#dlg-settings-close').addEventListener('click', () => $('#dlg-settings').close());
  $('#btn-save-settings').addEventListener('click', saveSettings);
  $('#btn-clear-progress').addEventListener('click', () => {
    if (!confirm('清除所有句子的练习分数？生词本会保留。')) return;
    clearProgress();
    app.recordings.forEach((r) => (r.score = null));
    renderAll();
    toast('练习记录已清除', 'ok');
  });
  $('#btn-clear-all').addEventListener('click', () => {
    if (!confirm('清除全部本地数据（设置、练习记录、生词本）？')) return;
    resetAll();
    app.recordings.clear();
    location.reload();
  });

  $('#btn-wordbook').addEventListener('click', openWordbook);
  $('#dlg-wordbook-close').addEventListener('click', () => $('#dlg-wordbook').close());
  $('#btn-export-wordbook').addEventListener('click', exportWordbook);
  $('#btn-clear-wordbook').addEventListener('click', () => {
    if (!confirm('清空生词本？')) return;
    state.wordbook = [];
    save();
    renderWordbook();
    updateWordbookCount();
  });

  $('#dlg-word-close').addEventListener('click', () => $('#dlg-word').close());
  $('#word-tts').addEventListener('click', () => {
    const word = $('#word-title').textContent;
    speakText(word, { rate: 0.9 }).catch((err) => toast(err.message, 'error'));
  });
  $('#word-save').addEventListener('click', () => {
    addToWordbook($('#word-title').textContent, $('#word-ipa').textContent);
  });
  $('#word-audio').addEventListener('click', () => {
    if (wordAudioUrl) {
      const audio = new Audio(wordAudioUrl);
      audio.play().catch(() => toast('真人发音加载失败', 'error'));
    }
  });

  // 编辑
  $('#dlg-edit-close').addEventListener('click', () => $('#dlg-edit').close());
  $('#btn-edit-save').addEventListener('click', saveEdit);
  $('#btn-edit-delete').addEventListener('click', deleteSentence);

  // 导出音频
  $('#dlg-export-close').addEventListener('click', () => {
    if (app.exporting) {
      toast('正在导出，请稍候…');
      return;
    }
    $('#dlg-export').close();
  });
  $('#btn-export-start').addEventListener('click', startExport);

  // 快捷键
  document.addEventListener('keydown', onKeyDown);
  window.addEventListener('beforeunload', () => tts.cancel());

  // 画布尺寸变化时重绘
  window.addEventListener('resize', () => {
    const rec = currentRecord();
    if (rec) drawPeaks($('#waveform'), rec.peaks, { played: 1 });
    else drawIdle($('#waveform'));
  });
}

function onKeyDown(e) {
  const tag = (e.target.tagName || '').toLowerCase();
  if (['input', 'textarea', 'select', 'button'].includes(tag)) return;
  if ($('#view-practice').hidden) return;
  if (document.querySelector('dialog[open]')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;

  if (e.code === 'Space') {
    e.preventDefault();
    if (app.rec) stopRecording();
    else playCurrent();
  } else if (e.key === 'r' || e.key === 'R') {
    e.preventDefault();
    if (app.rec) stopRecording();
    else startRecording();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    stopPlayback();
    step(-1);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    stopPlayback();
    step(1);
  }
}

/* ============================================================
   视图切换
   ============================================================ */

function showView(name) {
  const practice = name === 'practice';
  $('#view-input').hidden = practice;
  $('#view-practice').hidden = !practice;
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function startPractice() {
  const text = $('#input-text').value.trim();
  if (!text) {
    toast('先粘贴一段英文');
    return;
  }
  const list = splitSentences(text);
  if (!list.length) {
    toast('没切出句子，检查一下标点', 'error');
    return;
  }

  app.sentences = list.map((t) => ({ text: t, hash: hashText(t) }));
  app.recordings.clear();
  app.current = app.sentences.findIndex((s) => {
    const p = progressOf(s.hash);
    return !p || p.best < 85;
  });
  if (app.current < 0) app.current = 0;

  state.lastInput = text;
  save();

  showView('practice');
  renderAll();
  drawIdle($('#waveform'));

  const long = app.sentences.find((s) => countWords(s.text) > 55);
  if (long) {
    toast(`已切分 ${app.sentences.length} 句（有长句，可在「编辑」里手动拆开）`, 'ok');
  } else {
    toast(`已切分为 ${app.sentences.length} 句`, 'ok');
  }
}

function goBackToInput() {
  stopEverything();
  if (app.sentences.length) {
    const text = app.sentences.map((s) => s.text).join(' ');
    $('#input-text').value = text;
    state.lastInput = text;
    save();
    updateInputStats();
  }
  showView('input');
}

/* ============================================================
   渲染
   ============================================================ */

function renderAll() {
  renderSentenceList();
  renderCurrent();
  updateProgressBar();
  updateWordbookCount();
}

function renderSentenceList() {
  const list = $('#sentence-list');
  const onlyUnmastered = $('#filter-unmastered').checked;
  const frag = document.createDocumentFragment();

  app.sentences.forEach((s, i) => {
    const p = progressOf(s.hash);
    if (onlyUnmastered && p?.mastered) return;

    const li = document.createElement('li');
    li.className = 'sitem';
    li.dataset.index = String(i);
    if (i === app.current) li.classList.add('active');
    if (p?.mastered) li.classList.add('mastered');
    else if (p?.attempts) li.classList.add('done');

    const idx = document.createElement('span');
    idx.className = 'sitem-index';
    idx.textContent = String(i + 1);

    const body = document.createElement('div');
    body.className = 'sitem-body';

    const text = document.createElement('div');
    text.className = 'sitem-text';
    text.textContent = s.text;

    const badge = document.createElement('div');
    badge.className = 'sitem-badge';
    if (p?.attempts) {
      const sc = document.createElement('span');
      sc.className = `sitem-score ${scoreClass(p.best)}`;
      sc.textContent = `${p.best} 分`;
      badge.appendChild(sc);
      const times = document.createElement('span');
      times.textContent = `· ${p.attempts} 次`;
      badge.appendChild(times);
    } else {
      badge.textContent = '未练';
    }

    body.append(text, badge);

    const dot = document.createElement('span');
    dot.className = 'status-dot';

    li.append(idx, body, dot);
    frag.appendChild(li);
  });

  list.replaceChildren(frag);

  const active = list.querySelector('.sitem.active');
  if (active) active.scrollIntoView({ block: 'nearest' });
}

function renderCurrent() {
  const s = app.sentences[app.current];
  if (!s) return;

  $('#stage-index').textContent = `第 ${app.current + 1} 句 / 共 ${app.sentences.length} 句`;
  $('#stage-words').textContent = `${countWords(s.text)} 词`;

  const p = progressOf(s.hash);
  renderStatusPill(p);
  renderSentenceText(s.text);

  const rec = app.recordings.get(s.hash);
  if (rec?.review) renderAIReview(rec.review, rec, rec.score);
  else if (rec?.score) renderScore(rec.score);
  else clearScore();

  if (rec) showRecording(rec);
  else resetRecorderUI();

  $('#btn-mastered').textContent = p?.mastered ? '取消已掌握' : '标记已掌握';
  $('#btn-mastered').classList.toggle('primary', Boolean(p?.mastered));

  const azureCfg = state.settings.azure;
  $('#btn-azure-assess').hidden = !azure.isConfigured(azureCfg);
  updateAIReviewButtons();

  prefetchCurrent();
}

/** 选中句子时先在后台合成，点播放就能秒出 */
function prefetchCurrent() {
  if (!useAI()) return;
  const s = app.sentences[app.current];
  if (!s) return;
  const voice = state.settings.aiVoice || pickDefaultAiVoice();
  ai.synth(s.text, { voice, rate: state.settings.rate }).catch(() => {});
}

function renderSentenceText(text) {
  const tokens = tokenizeWords(text);
  const frag = document.createDocumentFragment();

  tokens.forEach((t) => {
    if (t.isWord) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'w';
      btn.dataset.word = t.text;
      btn.title = '点击查看音标与发音';
      btn.textContent = t.text;
      frag.appendChild(btn);
    } else {
      frag.appendChild(document.createTextNode(t.text));
    }
  });

  $('#sentence-text').replaceChildren(frag);
}

function renderStatusPill(p) {
  const el = $('#stage-status');
  if (!p || !p.attempts) {
    el.textContent = '未练习';
    el.className = 'pill';
    return;
  }
  if (p.mastered) {
    el.textContent = '已掌握';
    el.className = 'pill good';
    return;
  }
  el.textContent = `最好 ${p.best} 分 · ${p.attempts} 次`;
  el.className = `pill ${scoreClass(p.best)}`;
}

function updateProgressBar() {
  const total = app.sentences.length;
  const done = app.sentences.filter((s) => (progressOf(s.hash)?.attempts || 0) > 0).length;
  $('#done-count').textContent = done;
  $('#total-count').textContent = total;
  $('#progress-bar').style.width = total ? `${(done / total) * 100}%` : '0%';
}

function scoreClass(score) {
  if (score >= 85) return 'good';
  if (score >= 70) return 'mid';
  return 'low';
}

function selectSentence(index) {
  if (index < 0 || index >= app.sentences.length) return;
  app.current = index;
  renderSentenceList();
  renderCurrent();
  const active = $('#sentence-list .sitem.active');
  if (active) active.scrollIntoView({ block: 'nearest' });
}

function step(delta) {
  const next = Math.min(app.sentences.length - 1, Math.max(0, app.current + delta));
  if (next === app.current) return;
  if (!app.playingAll) stopPlayback();
  selectSentence(next);
}

/* ============================================================
   朗读
   ============================================================ */

function togglePlay(mode) {
  // 再按同一个按钮 = 停止
  if (app.playMode === mode) {
    stopPlayback();
    return;
  }
  if (mode === 'slow') {
    playCurrent(Math.max(0.55, state.settings.rate - 0.3), 'slow');
  } else {
    playCurrent(undefined, 'normal');
  }
}

async function playCurrent(rateOverride, mode = 'normal') {
  const s = app.sentences[app.current];
  if (!s) return;
  stopPlayback();

  const rate = rateOverride ?? state.settings.rate;
  const mySeq = app.playSeq;

  app.playMode = mode;
  syncPlayButtons();
  beginPlayback();
  try {
    await speakText(s.text, { rate, isCancelled: () => app.playSeq !== mySeq });
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    endPlayback();
    if (app.playMode === mode) app.playMode = null;
    syncPlayButtons();
  }
}

/* 播放/慢速按钮：文案和状态永远由 playMode 推导，不会残留 */
function syncPlayButtons() {
  const play = $('#btn-play');
  const slow = $('#btn-slow');
  play.classList.toggle('playing', app.playMode === 'normal');
  slow.classList.toggle('playing', app.playMode === 'slow');
  play.innerHTML = app.playMode === 'normal' ? '■ 停止播放' : '<span class="ico">▶</span> 播放标准音';
  slow.innerHTML = app.playMode === 'slow' ? '■ 停止播放' : '🐢 慢速';
}

function stopPlayback() {
  app.abortPlay = true;
  app.playSeq += 1;
  tts.cancel();
  ai.stop();
  app.playingAll = false;
  app.playMode = null;
  $('#btn-play-all').textContent = '▶ 连播';
  syncPlayButtons();
}

async function togglePlayAll() {
  if (app.playingAll) {
    stopPlayback();
    return;
  }
  if (!app.sentences.length) return;

  app.playingAll = true;
  app.abortPlay = false;
  $('#btn-play-all').textContent = '■ 停止';
  beginPlayback();

  const start = Math.max(0, app.current);
  for (let i = start; i < app.sentences.length; i++) {
    if (app.abortPlay) break;
    selectSentence(i);
    if (useAI() && i + 1 < app.sentences.length) {
      const voice = state.settings.aiVoice || pickDefaultAiVoice();
      ai.synth(app.sentences[i + 1].text, { voice, rate: state.settings.rate }).catch(() => {});
    }
    try {
      await speakText(app.sentences[i].text, { rate: state.settings.rate });
    } catch (err) {
      toast(err.message, 'error');
      break;
    }
    if (app.abortPlay) break;
    await sleep(320);
  }

  app.playingAll = false;
  $('#btn-play-all').textContent = '▶ 连播';
  endPlayback();
}

function stopEverything() {
  const wasPlaying = app.playingAll;
  activePlaybacks = 0;
  stopPlayback();
  if (app.rec) stopRecording();
  if (wasPlaying) toast('已停止');
}

/* ============================================================
   录音
   ============================================================ */

function currentRecord() {
  const s = app.sentences[app.current];
  return s ? app.recordings.get(s.hash) : null;
}

function setRecordUI(recording) {
  const btn = $('#btn-record');
  btn.classList.toggle('recording', recording);
  $('#btn-record-label').textContent = recording ? '停止录音' : '录音';
  ['#btn-play', '#btn-slow', '#btn-compare', '#btn-prev', '#btn-next', '#btn-play-all'].forEach((sel) => {
    $(sel).disabled = recording;
  });
}

function beginPlayback() {
  activePlaybacks += 1;
}

function endPlayback() {
  activePlaybacks = Math.max(0, activePlaybacks - 1);
}

async function startRecording() {
  if (app.rec) return;
  const s = app.sentences[app.current];
  if (!s) return;

  if (!navigator.mediaDevices?.getUserMedia) {
    toast('需要 https 或 localhost 才能录音', 'error');
    return;
  }

  if (app.starting || app.processing) return;
  app.starting = true;
  stopPlayback();

  try {
    app.rec = new Recorder();
    await app.rec.start({ noiseSuppression: state.settings.noiseSuppression });
  } catch (err) {
    app.rec = null;
    app.starting = false;
    toast(micError(err), 'error');
    return;
  }
  app.starting = false;
  app.recordingTarget = s;

  if (state.settings.useASR && !qwenReady()) {
    if (LiveASR.supported) {
      try {
        app.asr = new LiveASR();
        app.asr.start();
      } catch {
        app.asr = null;
      }
    }
  }

  app.recStartedAt = performance.now();
  setRecordUI(true);
  $('#recorder-panel').hidden = false;
  $('#rec-status-text').textContent = state.settings.useASR && app.asr ? '录音中 · 正在识别' : '录音中';
  $('#rec-hint').textContent = '';
  $('#btn-play-mine').disabled = true;
  $('#btn-download-mine').disabled = true;

  const canvas = $('#waveform');
  const tick = () => {
    if (!app.rec) return;
    $('#rec-timer').textContent = formatTime((performance.now() - app.recStartedAt) / 1000);
    const data = app.rec.live();
    if (data) drawLive(canvas, data);
    app.recRaf = requestAnimationFrame(tick);
  };
  tick();
}

async function stopRecording() {
  if (!app.rec) return;
  app.processing = true;
  const recorder = app.rec;
  app.rec = null;
  cancelAnimationFrame(app.recRaf);
  setRecordUI(false);

  $('#rec-status-text').textContent = '正在处理录音…';
  const result = await recorder.stop();

  let hyp = '';
  if (app.asr) {
    $('#rec-status-text').textContent = '正在识别…';
    try {
      hyp = await app.asr.finish();
    } catch {
      hyp = '';
    }
    if (app.asr.errors.includes('not-allowed')) {
      toast('语音识别被拒绝，可在设置里关闭「同步识别」', 'error');
    }
    app.asr = null;
  }

  if (!result) {
    app.processing = false;
    resetRecorderUI();
    return;
  }

  const s = app.recordingTarget || app.sentences[app.current];
  app.recordingTarget = null;
  const duration = result.trimmed ? result.trimmed.duration : result.elapsed;

  // ① 千问听音点评（首选：模型直接听录音）
  let review = null;
  if (qwenReady()) {
    $('#rec-status-text').textContent = '千问正在听你的录音…（约 5-15 秒）';
    try {
      review = await reviewPronunciation({
        blob: result.blob,
        reference: s.text,
        key: qwenCfg().key,
        model: qwenCfg().model,
        direct: ai.direct,
      });
    } catch (err) {
      toast(`AI 点评失败：${err.message}`, 'error');
    }
  }

  // ② 有文字结果（千问听到的 / 浏览器识别到的）就做逐词对齐
  const textHeard = review?.heard || hyp;
  let score = null;
  if (textHeard) {
    score = scoreSentence({ refText: s.text, hypText: textHeard, duration });
    if (!score.ok) score = null;
  }

  const record = {
    blob: result.blob,
    url: result.url,
    peaks: result.peaks,
    duration: result.duration,
    speechDuration: duration,
    hyp: textHeard,
    score,
    review,
  };
  app.recordings.set(s.hash, record);
  app.processing = false;

  showRecording(record);

  if (review) {
    renderAIReview(review, record, score);
    applyScoreToProgress(s, {
      overall: review.overall,
      missed: score && score.completeness >= 40 ? score.missed : [],
    });
    toast(`千问给本句 ${review.overall} 分`, review.overall >= 85 ? 'ok' : '');
  } else if (score) {
    renderScore(score);
    applyScoreToProgress(s, score);
    toast(`本句 ${score.overall} 分`, score.overall >= 85 ? 'ok' : '');
  } else if (qwenReady()) {
    toast('AI 点评没有成功，可以点「千问点评」重试', 'error');
  } else if (!textHeard) {
    if (!qwenCfg().key && LiveASR.supported && state.settings.useASR) {
      toast('浏览器识别没结果（国内网络连不上 Google），去设置里填千问 Key 就能打分', 'error');
    } else {
      toast('录音已保存，可以对比播放');
    }
  }

  renderSentenceList();
  updateProgressBar();
}

function applyScoreToProgress(s, score) {
  const prev = progressOf(s.hash);
  const best = Math.max(prev?.best || 0, score.overall);
  setProgress(s.hash, {
    attempts: (prev?.attempts || 0) + 1,
    last: score.overall,
    best,
    missed: (score.missed || []).slice(0, 12),
  });
  renderStatusPill(progressOf(s.hash));
}

function resetRecorderUI() {
  $('#recorder-panel').hidden = false;
  $('#rec-status-text').textContent = '点「录音」开始，念完再点一次停止';
  $('#rec-timer').textContent = '00:00.0';
  $('#btn-play-mine').disabled = true;
  $('#btn-download-mine').disabled = true;
  $('#rec-hint').textContent = LiveASR.supported ? '' : '当前浏览器不支持语音识别，只能录音对比';
  drawIdle($('#waveform'));
}

function showRecording(record) {
  $('#recorder-panel').hidden = false;
  const speech = record.speechDuration ? `，有效 ${formatTime(record.speechDuration)}` : '';
  $('#rec-status-text').textContent = `已录音 ${formatTime(record.duration)}${speech}`;
  $('#rec-timer').textContent = formatTime(record.speechDuration || record.duration);
  drawPeaks($('#waveform'), record.peaks, { played: 1 });
  $('#btn-play-mine').disabled = false;
  $('#btn-download-mine').disabled = false;

  if (record.hyp) {
    $('#rec-hint').textContent = `识别到：${truncate(record.hyp, 110)}`;
  } else if (record.score) {
    $('#rec-hint').textContent = '识别结果为空，可对比播放自查';
  } else {
    $('#rec-hint').textContent = '未做识别，可对比播放自查';
  }
}

function playMine() {
  const rec = currentRecord();
  if (!rec) return;
  tts.cancel();
  const audio = new Audio(rec.url);
  audio.play().catch(() => toast('播放失败', 'error'));
}

function downloadMine() {
  const rec = currentRecord();
  if (!rec) return;
  const ext = /mp4/.test(rec.blob.type) ? 'm4a' : 'webm';
  downloadBlob(rec.blob, `我的录音-${app.current + 1}.${ext}`);
}

async function comparePlay() {
  const rec = currentRecord();
  if (!rec) {
    toast('先录一遍再对比');
    return;
  }
  const s = app.sentences[app.current];
  stopPlayback();
  const btn = $('#btn-compare');
  btn.classList.add('playing');
  beginPlayback();
  try {
    await speakText(s.text, { rate: 1 });
    await sleep(260);
    await playUrl(rec.url);
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    endPlayback();
    btn.classList.remove('playing');
  }
}

function playUrl(url) {
  return new Promise((resolve) => {
    const audio = new Audio(url);
    audio.onended = () => resolve();
    audio.onerror = () => resolve();
    audio.play().catch(() => resolve());
  });
}

function micError(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError') return '麦克风权限被拒绝，请在浏览器地址栏允许麦克风';
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return '没有找到可用的麦克风';
  if (name === 'NotReadableError') return '麦克风被其他程序占用';
  return `无法录音：${err?.message || name || '未知错误'}`;
}

/* ============================================================
   评分展示
   ============================================================ */

function clearScore() {
  $('#score-panel').hidden = true;
  $('#tips-panel').hidden = true;
  $('#problem-list').hidden = true;
  $('#problem-list').replaceChildren();
  $('.azure-box')?.remove();
}

function setMetricLabels(mode) {
  const isAI = mode === 'ai';
  $('#l-complete').textContent = isAI ? '准确' : '完整度';
  $('#l-accuracy').textContent = isAI ? '流利' : '清晰度';
  $('#l-pace').textContent = isAI ? '语调' : '语速';
}

function renderChips(items) {
  const frag = document.createDocumentFragment();
  items.forEach((w) => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `chip ${w.status === 'ok' ? 'ok' : w.status}`;
    chip.dataset.word = w.raw;
    chip.title = w.heard ? `识别为：${w.heard}` : w.status === 'del' ? '漏读' : '点击听发音';
    chip.textContent = w.raw;
    if (w.heard && w.status !== 'ok') {
      const heard = document.createElement('span');
      heard.className = 'heard';
      heard.textContent = ` →${w.heard}`;
      chip.appendChild(heard);
    }
    frag.appendChild(chip);
  });
  $('#word-chips').replaceChildren(frag);
}

function renderScore(score) {
  const panel = $('#score-panel');
  panel.hidden = false;
  $('.azure-box')?.remove();
  $('#problem-list').hidden = true;
  $('#problem-list').replaceChildren();
  setMetricLabels('system');

  const ring = $('#score-ring');
  ring.style.setProperty('--pct', String(score.overall));
  ring.style.setProperty('--ring-color', `var(--${score.overall >= 85 ? 'good' : score.overall >= 70 ? 'warn' : 'bad'})`);
  $('#score-value').textContent = String(score.overall);
  $('#m-complete').textContent = `${score.completeness}%`;
  $('#m-accuracy').textContent = `${score.accuracy}%`;
  $('#m-pace').textContent = score.wpm ? `${score.wpm} 词/分` : '—';
  $('#m-time').textContent = `${score.duration.toFixed(1)}s`;
  $('#score-source').textContent = '词级比对：浏览器语音识别的结果和原句逐词对齐（分数高≠腔调地道，务必对比播放）';

  renderChips(score.words);
  renderTips(score.tips);
  $('#btn-azure-assess').hidden = !azure.isConfigured(state.settings.azure);
}

function renderAIReview(review, record, diff) {
  const panel = $('#score-panel');
  panel.hidden = false;
  $('.azure-box')?.remove();
  setMetricLabels('ai');

  const ring = $('#score-ring');
  ring.style.setProperty('--pct', String(review.overall));
  ring.style.setProperty('--ring-color', `var(--${review.overall >= 85 ? 'good' : review.overall >= 70 ? 'warn' : 'bad'})`);
  $('#score-value').textContent = String(review.overall);
  $('#m-complete').textContent = String(review.accuracy);
  $('#m-accuracy').textContent = String(review.fluency);
  $('#m-pace').textContent = String(review.intonation);
  $('#m-time').textContent = `${(record.speechDuration || record.duration || 0).toFixed(1)}s`;

  const model = qwenCfg().model || '千问';
  const heard = review.heard ? ` · 听到：「${truncate(review.heard, 48)}」` : '';
  $('#score-source').textContent = `${model} 听音点评（模型直接听的录音，不是转文字）${heard}`;

  // 模型听到的内容和目标句差太多时，逐词对比没有参考价值，直接标问题词
  if (diff?.words?.length && diff.completeness >= 40) {
    renderChips(diff.words);
  } else if (review.problems.length) {
    renderChips(review.problems.map((p) => ({ raw: p.word || '?', status: 'sub', heard: '' })));
  } else {
    $('#word-chips').replaceChildren();
  }

  const list = $('#problem-list');
  if (review.problems.length) {
    list.hidden = false;
    const frag = document.createDocumentFragment();
    review.problems.forEach((p) => {
      const row = document.createElement('div');
      row.className = 'problem';
      const word = document.createElement('b');
      word.textContent = p.word || '整句';
      const issue = document.createElement('span');
      issue.className = 'problem-issue';
      issue.textContent = p.issue;
      const fix = document.createElement('span');
      fix.className = 'problem-fix';
      fix.textContent = p.fix;
      row.append(word, issue, fix);
      frag.appendChild(row);
    });
    list.replaceChildren(frag);
  } else {
    list.hidden = true;
    list.replaceChildren();
  }

  const tips = review.tips.map((text) => ({ kind: 'info', text }));
  if (!tips.length) tips.push({ kind: 'good', text: '模型没挑出明显问题。用「对比播放」再听一遍重音和语调。' });
  renderTips(tips);

  $('#btn-azure-assess').hidden = true;
  updateAIReviewButtons();
}

async function runAIReview() {
  const s = app.sentences[app.current];
  const rec = currentRecord();
  if (!s || !rec) {
    toast('先录一遍再点评');
    return;
  }
  if (!qwenCfg().key) {
    toast('先在设置里填千问 API Key');
    return;
  }

  const btn = $('#btn-ai-review');
  btn.disabled = true;
  btn.textContent = '🤖 听音中…';
  $('#rec-status-text').textContent = '千问正在听你的录音…';
  try {
    const review = await reviewPronunciation({
      blob: rec.blob,
      reference: s.text,
      key: qwenCfg().key,
      model: qwenCfg().model,
      direct: ai.direct,
    });

    let diff = null;
    if (review.heard) {
      diff = scoreSentence({ refText: s.text, hypText: review.heard, duration: rec.speechDuration });
      if (!diff.ok) diff = null;
    }

    rec.review = review;
    rec.score = diff;
    rec.hyp = review.heard || rec.hyp;
    renderAIReview(review, rec, diff);
    applyScoreToProgress(s, {
      overall: review.overall,
      missed: diff && diff.completeness >= 40 ? diff.missed : [],
    });
    showRecording(rec);
    renderSentenceList();
    updateProgressBar();
    toast(`千问给本句 ${review.overall} 分`, review.overall >= 85 ? 'ok' : '');
  } catch (err) {
    toast(`AI 点评失败：${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '🤖 千问点评';
  }
}

async function testApiBase() {
  const base = $('#api-base').value.trim().replace(/\/+$/, '');
  const status = $('#api-status');
  status.textContent = '测试中…';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(`${base}/api/health`, { cache: 'no-store', signal: controller.signal });
    clearTimeout(timer);
    const data = await res.json();
    if (data && data.ok) {
      status.textContent = data.qwen ? '连接正常（在线版 · 千问语音）' : '连接正常（本地版）';
    } else {
      status.textContent = '返回异常';
    }
  } catch {
    status.textContent = '连不上，检查地址是否带 https://';
  }
}

async function testQwen() {
  const key = $('#qwen-key').value.trim();
  const model = $('#qwen-model').value.trim() || 'qwen3.5-omni-plus';
  const status = $('#qwen-status');
  if (!key) {
    status.textContent = '先填 API Key';
    return;
  }
  status.textContent = '测试中…';
  try {
    const res = await probeKey({ key, model, direct: ai.direct });
    status.textContent = `连接正常（${res.model || model}）`;
  } catch (err) {
    status.textContent = `失败：${err.message}`;
  }
}

function renderTips(tips) {
  const panel = $('#tips-panel');
  if (!tips || !tips.length) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;
  const head = document.createElement('h3');
  head.textContent = '怎么改';
  const ul = document.createElement('ul');
  tips.forEach((tip) => {
    const li = document.createElement('li');
    li.textContent = tip.text;
    if (tip.kind === 'good') li.className = 'ok-line';
    ul.appendChild(li);
  });
  panel.replaceChildren(head, ul);
}

async function runAzure() {
  const s = app.sentences[app.current];
  const rec = currentRecord();
  if (!rec) {
    toast('先录一遍');
    return;
  }
  const btn = $('#btn-azure-assess');
  const cfg = state.settings.azure;
  btn.disabled = true;
  btn.textContent = '评估中…';
  try {
    const res = await azure.assess({
      blob: rec.blob,
      referenceText: s.text,
      key: cfg.key,
      region: cfg.region,
      proxy: cfg.proxy,
    });
    renderAzure(res);
    setProgress(s.hash, { azure: res.overall });
    toast(`Azure 评分 ${res.overall}`, 'ok');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = '音素级评分（Azure）';
  }
}

function renderAzure(res) {
  $('.azure-box')?.remove();
  const box = document.createElement('div');
  box.className = 'azure-box';

  const head = document.createElement('div');
  head.className = 'azure-head';
  head.innerHTML = `<b>Azure 音素级评分 ${res.overall}</b>
    <span>准确 ${res.accuracy} · 流畅 ${res.fluency} · 完整 ${res.completeness}${res.prosody != null ? ` · 韵律 ${res.prosody}` : ''}</span>`;
  box.appendChild(head);

  const table = document.createElement('div');
  table.className = 'azure-words';
  res.words.forEach((w) => {
    const row = document.createElement('div');
    row.className = 'azure-word';
    const bad = w.errorType && w.errorType !== 'None';
    row.innerHTML = `<span class="aw-text ${bad ? 'bad' : ''}">${escapeHtml(w.word)}</span>
      <span class="aw-score">${w.accuracy}</span>
      <span class="aw-phon">${(w.phonemes || [])
        .map((p) => `<i class="${p.score < 60 ? 'bad' : p.score < 80 ? 'mid' : ''}" title="${p.score}">${escapeHtml(p.phoneme)}</i>`)
        .join(' ')}</span>`;
    table.appendChild(row);
  });
  box.appendChild(table);

  const note = document.createElement('p');
  note.className = 'hint';
  note.textContent = '红色音素是发得不准的地方，点句子里的单词可以听真人发音对照。';
  box.appendChild(note);

  $('#score-panel').appendChild(box);
}

/* ============================================================
   单词 / 生词本
   ============================================================ */

let wordAudioUrl = '';

async function openWordDialog(word) {
  const dlg = $('#dlg-word');
  const clean = String(word || '').trim();
  if (!clean) return;

  $('#word-title').textContent = clean;
  $('#word-ipa').textContent = '';
  $('#word-meanings').replaceChildren();
  $('#word-status').textContent = '查询中…';
  $('#word-audio').disabled = true;
  wordAudioUrl = '';

  const saved = new Set(state.wordbook.map((w) => w.word.toLowerCase()));
  $('#word-save').textContent = saved.has(clean.toLowerCase()) ? '已在本子里' : '＋ 加入生词本';
  $('#word-save').disabled = saved.has(clean.toLowerCase());
  $('#word-youdao').hidden = true;
  $('#word-youdao').href = `https://dict.youdao.com/result?word=${encodeURIComponent(clean)}&lang=en`;

  dlg.showModal();

  const cached = peek(clean);
  if (cached) {
    fillWord(cached);
    return;
  }

  const slowTimer = setTimeout(() => {
    if ($('#word-title').textContent === clean && !$('#word-ipa').textContent) {
      $('#word-status').textContent = '网络有点慢，还在查…（也可以先点「机器朗读」）';
    }
  }, 1600);

  try {
    const data = await lookup(clean);
    clearTimeout(slowTimer);
    if ($('#word-title').textContent !== clean) return; // 用户已经关了
    fillWord(data);
  } catch (err) {
    clearTimeout(slowTimer);
    $('#word-status').textContent = `${err.message}。可以先点「机器朗读」听发音，或去有道看音标。`;
    $('#word-youdao').hidden = false;
  }
}

function fillWord(data) {
  $('#word-ipa').textContent = data.ipa || '';
  wordAudioUrl = data.audio || '';
  $('#word-audio').disabled = !wordAudioUrl;

  const frag = document.createDocumentFragment();
  if (data.meanings?.length) {
    data.meanings.forEach((m) => {
      const block = document.createElement('div');
      const pos = document.createElement('span');
      pos.className = 'pos';
      pos.textContent = m.pos;
      block.appendChild(pos);
      const ul = document.createElement('ul');
      m.defs.forEach((d) => {
        const li = document.createElement('li');
        li.textContent = d;
        ul.appendChild(li);
      });
      block.appendChild(ul);
      frag.appendChild(block);
    });
  }
  $('#word-meanings').replaceChildren(frag);
  $('#word-status').textContent = data.cached ? '（离线缓存）' : '';
  $('#word-save').disabled = state.wordbook.some((w) => w.word.toLowerCase() === data.word.toLowerCase());
}

function addToWordbook(word, ipa) {
  const clean = String(word || '').trim();
  if (!clean) return;
  if (state.wordbook.some((w) => w.word.toLowerCase() === clean.toLowerCase())) {
    toast('已经在生词本里了');
    return;
  }
  state.wordbook.unshift({ word: clean, ipa: ipa || '', addedAt: Date.now() });
  save();
  updateWordbookCount();
  $('#word-save').disabled = true;
  $('#word-save').textContent = '已在本子里';
  toast('已加入生词本', 'ok');
}

function updateWordbookCount() {
  $('#wordbook-count').textContent = String(state.wordbook.length);
}

function openWordbook() {
  renderWordbook();
  $('#dlg-wordbook').showModal();
}

function renderWordbook() {
  const list = $('#wordbook-list');
  if (!state.wordbook.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = '还没有生词。点句子里不认识的单词即可加入。';
    list.replaceChildren(li);
    return;
  }
  const frag = document.createDocumentFragment();
  state.wordbook.forEach((item) => {
    const li = document.createElement('li');

    const word = document.createElement('span');
    word.className = 'wb-word';
    word.textContent = item.word;

    const ipa = document.createElement('span');
    ipa.className = 'wb-ipa';
    ipa.textContent = item.ipa || '';

    const play = document.createElement('button');
    play.className = 'btn ghost small';
    play.textContent = '🔊';
    play.addEventListener('click', () => {
      speakText(item.word, { rate: 0.9 }).catch((err) => toast(err.message, 'error'));
    });

    const del = document.createElement('button');
    del.className = 'btn ghost small danger';
    del.textContent = '×';
    del.addEventListener('click', () => {
      state.wordbook = state.wordbook.filter((w) => w.word !== item.word);
      save();
      renderWordbook();
      updateWordbookCount();
    });

    li.append(word, ipa, play, del);
    frag.appendChild(li);
  });
  list.replaceChildren(frag);
}

function exportWordbook() {
  if (!state.wordbook.length) {
    toast('生词本是空的');
    return;
  }
  const lines = ['# 生词本', ''];
  state.wordbook.forEach((w) => lines.push(`- **${w.word}** ${w.ipa || ''}`));
  downloadText(`${lines.join('\n')}\n`, `生词本-${timestampName()}.md`);
}

/* ============================================================
   编辑句子
   ============================================================ */

function openEditDialog() {
  const s = app.sentences[app.current];
  if (!s) return;
  $('#edit-text').value = s.text;
  $('#dlg-edit').showModal();
}

function saveEdit() {
  const s = app.sentences[app.current];
  const text = $('#edit-text').value.replace(/\s+/g, ' ').trim();
  if (!text) {
    toast('句子不能为空');
    return;
  }
  app.recordings.delete(s.hash);
  s.text = text;
  s.hash = hashText(text);
  $('#dlg-edit').close();
  renderAll();
  toast('已更新', 'ok');
}

function deleteSentence() {
  if (app.sentences.length <= 1) {
    toast('至少保留一句');
    return;
  }
  app.sentences.splice(app.current, 1);
  app.current = Math.min(app.current, app.sentences.length - 1);
  $('#dlg-edit').close();
  renderAll();
  toast('已删除该句');
}

function mergeNext() {
  const s = app.sentences[app.current];
  const next = app.sentences[app.current + 1];
  if (!s || !next) {
    toast('没有下一句了');
    return;
  }
  s.text = `${s.text} ${next.text}`.replace(/\s+/g, ' ').trim();
  s.hash = hashText(s.text);
  app.sentences.splice(app.current + 1, 1);
  renderAll();
  toast('已合并', 'ok');
}

function toggleMastered() {
  const s = app.sentences[app.current];
  if (!s) return;
  const prev = progressOf(s.hash);
  setProgress(s.hash, {
    mastered: !prev?.mastered,
    attempts: prev?.attempts || 0,
    best: prev?.best || 0,
    last: prev?.last || 0,
  });
  renderAll();
  toast(progressOf(s.hash).mastered ? '已标记掌握' : '已取消标记', 'ok');
}

/* ============================================================
   设置
   ============================================================ */

function updateApiBanner() {
  const banner = $('#api-banner');
  if (!banner) return;
  const missing = !ai.available;
  banner.hidden = !missing;
  if (missing) {
    $('#api-banner-text').textContent = ai.base
      ? '连不上 AI 服务：地址可能失效了，点「去配置」检查'
      : '还差一步：设置 → AI 点评 → 填 DashScope Key，就能直接朗读和打分（不需要服务器）';
  }
}

function updateAIReviewButtons() {
  ai.dashscopeKey = qwenCfg().key || '';
  const hasKey = Boolean(qwenCfg().key);
  const on = qwenReady();
  $('#btn-ai-review').hidden = !hasKey;
  $('#btn-ai-auto').hidden = !hasKey;
  if (!hasKey) return;
  $('#ai-auto-state').textContent = on ? '开' : '关';
  $('#btn-ai-auto').classList.toggle('on', on);
  $('#btn-ai-auto').title = on
    ? '每次录音后自动送千问点评（点这里关闭）'
    : '录音后不自动打分，只手动抽查（点这里打开）';
  $('#btn-ai-review').title = on
    ? '自动点评已开启，这里可以重新点评本句'
    : '自动点评已关闭。想抽查某一句时，点这里单独点评';
}

function toggleAIAuto() {
  $('#api-base').value = apiBase();
  $('#api-status').textContent = '';

  const q = qwenCfg();
  if (!q.key) {
    toast('先在设置里填千问 API Key');
    return;
  }
  state.settings.qwen = { ...q, enabled: !q.enabled };
  save();
  const box = $('#qwen-enabled');
  if (box) box.checked = state.settings.qwen.enabled;
  updateAIReviewButtons();
  toast(state.settings.qwen.enabled ? '自动点评已打开：之后每次录音都会打分' : '自动点评已关闭：想点评哪句就点「千问点评」');
}

function qwenCfg() {
  return state.settings.qwen || { enabled: false, key: '', model: '' };
}

function qwenReady() {
  $('#api-base').value = apiBase();
  $('#api-status').textContent = '';

  const q = qwenCfg();
  return Boolean(q.enabled && q.key);
}

function useAI() {
  return ai.available && state.settings.engine === 'ai';
}

function pickDefaultAiVoice() {
  if (!ai.voices.length) return '';
  const exact = ai.voices.find((v) => v.id === 'en-US-AvaMultilingualNeural');
  if (exact) return exact.id;
  const preferred = ai.voices.find((v) => v.preferred && v.locale === 'en-US');
  if (preferred) return preferred.id;
  const us = ai.voices.find((v) => v.locale === 'en-US');
  return (us || ai.voices[0]).id;
}

const LOCALE_LABEL = {
  'en-US': '美音 en-US',
  'en-GB': '英音 en-GB',
  'en-AU': '澳音 en-AU',
  'en-CA': '加音 en-CA',
  'en-IE': '爱尔兰 en-IE',
  'en-IN': '印度 en-IN',
  'en-NZ': '新西兰 en-NZ',
  'en-ZA': '南非 en-ZA',
};

function fillVoiceSelects() {
  let options = '';
  let current = '';

  if (useAI()) {
    if (!state.settings.aiVoice || !ai.voices.some((v) => v.id === state.settings.aiVoice)) {
      // 本地版的 Edge 音色在在线版不存在，自动切到当前可用的默认音色
      state.settings.aiVoice = pickDefaultAiVoice();
      save();
    }
    current = state.settings.aiVoice ? `ai:${state.settings.aiVoice}` : '';

    const groups = new Map();
    ai.voices.forEach((v) => {
      if (!groups.has(v.locale)) groups.set(v.locale, []);
      groups.get(v.locale).push(v);
    });

    options = '<option value="">推荐音色</option>';
    groups.forEach((list, locale) => {
      const title = LOCALE_LABEL[locale] || locale;
      options += `<optgroup label="${escapeHtml(title)}">`;
      list.forEach((v) => {
        const gender = v.gender === 'Male' ? '男' : '女';
        const star = v.preferred ? ' · 推荐' : '';
        options += `<option value="ai:${escapeHtml(v.id)}">${escapeHtml(v.name)}（${gender}${star}）</option>`;
      });
      options += '</optgroup>';
    });
  } else {
    const voices = tts.englishVoices();
    if (!state.settings.voiceURI) {
      const fallback = tts.defaultVoice();
      if (fallback) {
        state.settings.voiceURI = fallback.voiceURI;
        save();
      }
    }
    current = state.settings.voiceURI ? `sys:${state.settings.voiceURI}` : '';
    options = ['<option value="">系统默认</option>'].concat(
      voices.map((v) => {
        const label = `${v.name} · ${v.lang}${v.localService ? '' : '（在线）'}`;
        return `<option value="sys:${escapeHtml(v.voiceURI)}">${escapeHtml(label)}</option>`;
      })
    ).join('');
  }

  ['#voice-select-input', '#settings-voice'].forEach((sel) => {
    const el = $(sel);
    el.innerHTML = options;
    el.value = current;
    if (el.value !== current) el.value = '';
  });
}

function setVoice(value) {
  if (value.startsWith('ai:')) {
    state.settings.aiVoice = value.slice(3);
    state.settings.engine = 'ai';
  } else if (value.startsWith('sys:')) {
    state.settings.voiceURI = value.slice(4);
    state.settings.engine = 'system';
  } else if (useAI()) {
    state.settings.aiVoice = '';
  } else {
    state.settings.voiceURI = '';
  }
  save();
  fillVoiceSelects();
  syncEngineRadios();
  updateEngineBadge();
}

function updateEngineBadge() {
  const badge = $('#engine-badge');
  if (!badge) return;
  if (useAI()) {
    badge.textContent = ai.direct ? 'AI 语音 · 直连' : 'AI 语音';
    badge.classList.remove('off');
  } else {
    badge.textContent = ai.available ? '系统语音' : '系统语音（未连服务）';
    badge.classList.add('off');
  }

  const status = $('#ai-status');
  if (status) {
    status.textContent = ai.direct
      ? `浏览器直连千问，可选 ${ai.voices.length} 个英文音色（需要设置里的 DashScope Key）。`
      : ai.available
        ? `已连接本地 AI 语音服务，可选 ${ai.voices.length} 个英语音色（Edge 神经网络，和 Azure 同源）。`
        : '未检测到 AI 语音服务。本地版双击 start.command；在线版在设置里填 DashScope Key 即可直连。';
  }

  syncEngineRadios();
}

function syncEngineRadios() {
  const engine = ai.available ? state.settings.engine : 'system';
  const aiRadio = $('#engine-ai');
  const sysRadio = $('#engine-system');
  if (aiRadio) aiRadio.checked = engine === 'ai';
  if (sysRadio) sysRadio.checked = engine !== 'ai';
  if (aiRadio) aiRadio.disabled = !ai.available;
}

/**
 * 统一的朗读入口：AI 语音优先，不可用时退回系统语音
 */
async function speakText(text, opts = {}) {
  const { rate = state.settings.rate, onStart, onEnd, isCancelled } = opts;

  if (useAI()) {
    const voice = state.settings.aiVoice || pickDefaultAiVoice();
    const url = await ai.synth(text, { voice, rate });
    if (isCancelled?.()) return;
    onStart?.();
    try {
      await ai.play(url, String(voice).startsWith('qwen:') ? rate : 1);
    } finally {
      onEnd?.();
    }
    return;
  }

  await tts.speak(text, { rate, voiceURI: state.settings.voiceURI, onStart, onEnd });
}

function setRate(rate) {
  const value = Math.min(1.3, Math.max(0.6, Math.round(rate * 100) / 100));
  state.settings.rate = value;
  save();
  $('#rate-input').value = String(value);
  $('#settings-rate').value = String(value);
  $('#rate-input-val').textContent = `${value.toFixed(2)}×`;
  $('#settings-rate-val').textContent = `${value.toFixed(2)}×`;
}

function syncSettingsUI() {
  $('#rate-input').value = String(state.settings.rate);
  $('#settings-rate').value = String(state.settings.rate);
  $('#rate-input-val').textContent = `${state.settings.rate.toFixed(2)}×`;
  $('#settings-rate-val').textContent = `${state.settings.rate.toFixed(2)}×`;
  $('#settings-noise').checked = Boolean(state.settings.noiseSuppression);
  $('#settings-asr').checked = Boolean(state.settings.useASR);

  $('#api-base').value = apiBase();
  $('#api-status').textContent = '';

  const q = qwenCfg();
  $('#qwen-enabled').checked = Boolean(q.enabled);
  $('#qwen-key').value = q.key || '';
  $('#qwen-model').value = q.model || 'qwen3.5-omni-plus';
  $('#qwen-status').textContent = q.key ? '' : '还没填 Key';

  const cfg = state.settings.azure;
  $('#azure-enabled').checked = Boolean(cfg.enabled);
  $('#azure-key').value = cfg.key || '';
  $('#azure-region').value = cfg.region || '';
  $('#azure-proxy').value = cfg.proxy || '';

  syncEngineRadios();

  const current = useAI()
    ? (state.settings.aiVoice ? `ai:${state.settings.aiVoice}` : '')
    : (state.settings.voiceURI ? `sys:${state.settings.voiceURI}` : '');
  $('#voice-select-input').value = current;
  $('#settings-voice').value = current;
}

function saveSettings() {
  const engineAi = $('#engine-ai');
  const checked = document.querySelector('input[name="engine"]:checked');
  // AI 音色不可用时单选框会被强制成「系统语音」，这种情况下不要把用户的偏好改掉
  if (checked && !(checked.value === 'ai' && engineAi && engineAi.disabled)) {
    state.settings.engine = checked.value;
  }
  state.settings.qwen = {
    enabled: $('#qwen-enabled').checked,
    key: $('#qwen-key').value.trim(),
    model: $('#qwen-model').value.trim() || 'qwen3.5-omni-plus',
  };
  state.settings.noiseSuppression = $('#settings-noise').checked;
  state.settings.useASR = $('#settings-asr').checked;
  state.settings.azure = {
    enabled: $('#azure-enabled').checked,
    key: $('#azure-key').value.trim(),
    region: $('#azure-region').value.trim(),
    proxy: $('#azure-proxy').value.trim(),
  };
  const prevBase = apiBase();
  const nextBase = setApiBase($('#api-base').value);
  save();
  $('#dlg-settings').close();

  // 首次填 Key 后立刻切到直连，不用刷新
  if (!ai.available && qwenCfg().key) {
    ai.enableDirect();
    if (state.settings.engine === 'system' && !state.settings.aiVoice) {
      state.settings.engine = 'ai';
      save();
    }
    fillVoiceSelects();
    updateEngineBadge();
    updateApiBanner();
  }
  updateAIReviewButtons();
  if (prevBase !== nextBase) {
    setTimeout(() => location.reload(), 150);
    return;
  }
  fillVoiceSelects();
  updateEngineBadge();
  renderCurrent();
  toast('设置已保存', 'ok');
}

/* ============================================================
   导出
   ============================================================ */

function openExportDialog() {
  if (useAI()) {
    $('#export-intro').textContent =
      'AI 语音已连接：直接为每一句生成 MP3，再打包成 zip。不用录屏授权，音质也比录标签页好得多。';
    $('#export-capture-help').hidden = true;
    $('#export-hint').textContent = '导出的是 MP3（24kHz），体积很小，每分钟约 0.4 MB。十几句大约需要半分钟。';
  } else {
    $('#export-intro').textContent =
      '浏览器只能播放语音、不能直接保存，所以这里用「录制标签页声音」的方式：把整段连读一遍录下来，再按句切好、打包成 zip。';
    $('#export-capture-help').hidden = false;
    $('#export-hint').textContent = '导出的是 WAV，体积约每分钟 5 MB。这个功能依赖 Chrome / Edge，且必须勾选分享音频。';
  }
  $('#export-progress').hidden = true;
  $('#export-bar').style.width = '0%';
  $('#export-status').textContent = '准备中…';
  $('#btn-export-start').disabled = false;
  $('#btn-export-start').textContent = '开始导出';
  $('#dlg-export').showModal();
}

async function startExport() {
  if (!app.sentences.length) return;
  if (app.exporting) return;
  if (app.rec) {
    toast('先停止录音再导出');
    return;
  }

  app.exporting = true;
  const btn = $('#btn-export-start');
  const bar = $('#export-bar');
  const status = $('#export-status');
  btn.disabled = true;
  btn.textContent = '导出中…';
  $('#export-progress').hidden = false;

  stopPlayback();

  try {
    if (useAI()) {
      const count = await exportWithAI(bar, status);
      status.textContent = `完成：共 ${count} 个文件（每句 MP3 + 整段 + 句子对照表）`;
    } else {
      const { zip, count } = await captureSentenceAudio({
        sentences: app.sentences.map((s) => s.text),
        speak: (text, opts) => speakText(text, opts),
        rate: state.settings.rate,
        voiceURI: state.settings.voiceURI,
        onProgress: (done, total, phase) => {
          bar.style.width = `${total ? (done / total) * 100 : 0}%`;
          status.textContent = phase;
        },
      });
      downloadBlob(zip, `朗读音频-${timestampName()}.zip`);
      status.textContent = `完成：已切出 ${count} 句并下载 zip`;
    }
    btn.textContent = '再导一次';
    toast('导出完成', 'ok');
  } catch (err) {
    status.textContent = err.message;
    btn.textContent = '重试';
    toast(err.message, 'error');
  } finally {
    app.exporting = false;
    btn.disabled = false;
  }
}

async function exportWithAI(bar, status) {
  const list = app.sentences.map((s) => s.text);
  const total = list.length;
  const voice = state.settings.aiVoice || pickDefaultAiVoice();
  const rate = state.settings.rate;
  const files = [];
  const manifest = ['# 句子对照表', '', `音色：${voice}　语速：${rate.toFixed(2)}×`, ''];

  const blobs = new Array(total);
  let done = 0;
  let cursor = 0;

  async function worker() {
    while (cursor < total) {
      const index = cursor++;
      const blob = await ai.synthBlob(list[index], { voice, rate });
      blobs[index] = new Uint8Array(await blob.arrayBuffer());
      done += 1;
      status.textContent = `正在生成 ${done} / ${total} 句…`;
      bar.style.width = `${(done / (total + 1)) * 100}%`;
    }
  }

  await Promise.all([worker(), worker(), worker()]);

  for (let i = 0; i < total; i++) {
    const num = String(i + 1).padStart(2, '0');
    files.push({ name: `${num}.mp3`, data: blobs[i] });
    manifest.push(`${num}.mp3  ${list[i]}`);
  }

  // 整段：每 3 句合成一段再拼接。既保留句子之间的自然连接，
  // 又不会因为一次请求太长而超时。
  const chunks = [];
  for (let i = 0; i < total; i += 3) chunks.push(list.slice(i, i + 3).join(' '));

  const chunkAudio = [];
  for (let i = 0; i < chunks.length; i++) {
    status.textContent = `正在生成整段音频（${i + 1} / ${chunks.length}）…`;
    bar.style.width = `${((total + i + 0.5) / (total + chunks.length)) * 100}%`;
    try {
      const blob = await ai.synthBlob(chunks[i], { voice, rate });
      chunkAudio.push(new Uint8Array(await blob.arrayBuffer()));
    } catch (err) {
      console.warn('整段分段合成失败，跳过', err);
    }
  }

  const fullAudio = chunkAudio.length ? concatBytes(chunkAudio) : concatBytes(blobs);
  files.unshift({ name: '00-整段.mp3', data: fullAudio });

  manifest.push('', `导出时间：${new Date().toLocaleString()}`);
  files.push({ name: '句子对照表.txt', data: manifest.join('\n') });

  downloadBlob(makeZip(files), `朗读音频-${timestampName()}.zip`);
  bar.style.width = '100%';
  return files.length;
}

function exportReport() {
  if (!app.sentences.length) return;
  downloadText(buildReport(), `发音练习报告-${timestampName()}.md`);
  toast('报告已下载', 'ok');
}

function buildReport() {
  const lines = ['# 发音练习报告', ''];
  lines.push(`- 导出时间：${new Date().toLocaleString()}`);
  lines.push(`- 句数：${app.sentences.length}`);

  const practiced = app.sentences.filter((s) => (progressOf(s.hash)?.attempts || 0) > 0);
  lines.push(`- 已练：${practiced.length}`);

  const scores = practiced.map((s) => progressOf(s.hash)?.best || 0).filter((n) => n > 0);
  if (scores.length) {
    lines.push(`- 平均最好成绩：${Math.round(scores.reduce((a, b) => a + b, 0) / scores.length)} 分`);
  }
  lines.push('', '| # | 最好 | 次数 | 漏读 / 错读 | 句子 |', '| --- | --- | --- | --- | --- |');

  app.sentences.forEach((s, i) => {
    const p = progressOf(s.hash);
    const missed = p?.missed?.length ? p.missed.join(', ') : '';
    lines.push(`| ${i + 1} | ${p?.attempts ? p.best : '-'} | ${p?.attempts || 0} | ${missed} | ${s.text.replace(/\|/g, '\\|')} |`);
  });

  lines.push('', '## 需要重点练', '');
  const weak = app.sentences
    .map((s, i) => ({ s, i, p: progressOf(s.hash) }))
    .filter((x) => !x.p?.attempts || x.p.best < 80);

  if (!weak.length) {
    lines.push('- 没有明显弱句。保持每天通读一遍，重点用「对比播放」听语调和重音。');
  } else {
    weak.forEach(({ s, i, p }) => {
      lines.push(`- 第 ${i + 1} 句（${p?.attempts ? `${p.best} 分` : '未练'}）：${s.text}`);
    });
  }

  lines.push('', '## 提醒', '', '- 免费模式的分数来自语音识别的词级比对，不能发现 think/sink、词尾吞音这类音素问题。');
  lines.push('- 面试前建议：每句先听标准音，再录一遍，最后对比播放用自己的耳朵判断。');
  return `${lines.join('\n')}\n`;
}

/* ============================================================
   工具
   ============================================================ */

let toastTimer = 0;
function toast(message, kind = '') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = 'toast';
  }, kind === 'error' ? 4200 : 2400);
}

function concatBytes(list) {
  const total = list.reduce((n, part) => n + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  list.forEach((part) => {
    out.set(part, offset);
    offset += part.length;
  });
  return out;
}

function truncate(text, max) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

init();
