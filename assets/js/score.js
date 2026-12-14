/**
 * 打分：把「浏览器语音识别的结果」和「原句」做词级对齐。
 *
 * 局限（已在界面说明）：识别器会猜词，音素级错误（think/sink）和词尾吞音
 * 容易被它自动纠正，所以分数是「可懂度 + 完整度」的近似，不是音素评分。
 */

const WORD_RE = /[A-Za-z0-9]+(?:['’][A-Za-z0-9]+)*/g;

const CONTRACTIONS = {
  "i'm": ['i', 'am'], "i've": ['i', 'have'], "i'll": ['i', 'will'], "i'd": ['i', 'would'],
  "you're": ['you', 'are'], "you've": ['you', 'have'], "you'll": ['you', 'will'], "you'd": ['you', 'would'],
  "he's": ['he', 'is'], "he'll": ['he', 'will'], "he'd": ['he', 'would'],
  "she's": ['she', 'is'], "she'll": ['she', 'will'], "she'd": ['she', 'would'],
  "it's": ['it', 'is'], "it'll": ['it', 'will'],
  "we're": ['we', 'are'], "we've": ['we', 'have'], "we'll": ['we', 'will'], "we'd": ['we', 'would'],
  "they're": ['they', 'are'], "they've": ['they', 'have'], "they'll": ['they', 'will'], "they'd": ['they', 'would'],
  "that's": ['that', 'is'], "there's": ['there', 'is'], "here's": ['here', 'is'],
  "what's": ['what', 'is'], "who's": ['who', 'is'], "where's": ['where', 'is'], "how's": ['how', 'is'],
  "don't": ['do', 'not'], "doesn't": ['does', 'not'], "didn't": ['did', 'not'],
  "can't": ['can', 'not'], "cannot": ['can', 'not'], "won't": ['will', 'not'],
  "isn't": ['is', 'not'], "aren't": ['are', 'not'], "wasn't": ['was', 'not'], "weren't": ['were', 'not'],
  "haven't": ['have', 'not'], "hasn't": ['has', 'not'], "hadn't": ['had', 'not'],
  "wouldn't": ['would', 'not'], "shouldn't": ['should', 'not'], "couldn't": ['could', 'not'],
  "mustn't": ['must', 'not'], "let's": ['let', 'us'], "needn't": ['need', 'not'],
};

export function normWord(w) {
  return String(w).toLowerCase().replace(/’/g, "'").replace(/^'+|'+$/g, '');
}

export function expandWord(w) {
  const n = normWord(w);
  return CONTRACTIONS[n] || [n];
}

/**
 * 把句子拆成「词」和「非词」片段，保留原始标点用于展示。
 * @returns {{text:string, isWord:boolean, norm?:string}[]}
 */
export function tokenizeWords(text) {
  const tokens = [];
  let last = 0;
  let m;
  WORD_RE.lastIndex = 0;
  while ((m = WORD_RE.exec(text))) {
    if (m.index > last) tokens.push({ text: text.slice(last, m.index), isWord: false });
    tokens.push({ text: m[0], isWord: true, norm: normWord(m[0]) });
    last = m.index + m[0].length;
  }
  if (last < text.length) tokens.push({ text: text.slice(last), isWord: false });
  return tokens;
}

export function countWords(text) {
  return tokenizeWords(text).filter((t) => t.isWord).length;
}

function levenshtein(a, b) {
  if (a === b) return 0;
  const n = a.length;
  const m = b.length;
  if (!n) return m;
  if (!m) return n;
  let prev = new Array(m + 1);
  let cur = new Array(m + 1);
  for (let j = 0; j <= m; j++) prev[j] = j;
  for (let i = 1; i <= n; i++) {
    cur[0] = i;
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[m];
}

function similarity(a, b) {
  const len = Math.max(a.length, b.length);
  if (!len) return 1;
  return 1 - levenshtein(a, b) / len;
}

/** Needleman-Wunsch 对齐，返回操作序列 */
function align(ref, hyp) {
  const n = ref.length;
  const m = hyp.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));

  for (let i = 0; i <= n; i++) dp[i][0] = i;
  for (let j = 0; j <= m; j++) dp[0][j] = j;

  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
      const diag = dp[i - 1][j - 1] + cost;
      const up = dp[i - 1][j] + 1;
      const left = dp[i][j - 1] + 1;
      dp[i][j] = diag <= up && diag <= left ? diag : up <= left ? up : left;
    }
  }

  const ops = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0) {
      const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
      if (dp[i][j] === dp[i - 1][j - 1] + cost) {
        ops.push({ type: cost ? 'sub' : 'match', refIndex: i - 1, hypIndex: j - 1 });
        i--; j--;
        continue;
      }
    }
    if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      ops.push({ type: 'del', refIndex: i - 1 });
      i--;
      continue;
    }
    ops.push({ type: 'ins', hypIndex: j - 1 });
    j--;
  }
  return ops.reverse();
}

function statusRank(s) {
  return { ok: 0, near: 1, sub: 2, del: 3 }[s] ?? 0;
}

/**
 * @param {{refText:string, hypText:string, duration?:number}} input
 *   duration: 去除首尾静音后的秒数
 */
export function scoreSentence({ refText, hypText, duration = 0 }) {
  const refTokens = tokenizeWords(refText).filter((t) => t.isWord);
  const hypTokens = tokenizeWords(hypText || '').filter((t) => t.isWord);

  if (!refTokens.length) {
    return { ok: false, reason: 'empty-ref' };
  }
  if (!hypTokens.length) {
    return { ok: false, reason: 'no-speech' };
  }

  // 展开缩写后用于匹配，并记录每个展开项属于哪个展示词
  const refFlat = [];
  refTokens.forEach((t, idx) => {
    for (const part of expandWord(t.norm)) refFlat.push({ w: part, display: idx });
  });
  const hypFlat = [];
  hypTokens.forEach((t) => {
    for (const part of expandWord(t.norm)) hypFlat.push({ w: part, display: t.text });
  });

  const ops = align(
    refFlat.map((x) => x.w),
    hypFlat.map((x) => x.w)
  );

  // 汇总到展示词
  const words = refTokens.map((t) => ({ raw: t.text, norm: t.norm, status: 'ok', heard: '' }));
  let match = 0;
  let near = 0;
  let sub = 0;
  let del = 0;
  let ins = 0;
  const inserted = [];

  for (const op of ops) {
    if (op.type === 'match') {
      match++;
      continue;
    }
    if (op.type === 'ins') {
      ins++;
      inserted.push(hypFlat[op.hypIndex].w);
      continue;
    }
    const refFlatItem = refFlat[op.refIndex];
    if (!refFlatItem) continue;
    const displayIdx = refFlatItem.display;
    const target = words[displayIdx];

    if (op.type === 'del') {
      del++;
      if (statusRank('del') > statusRank(target.status)) {
        target.status = 'del';
      }
      continue;
    }

    // sub：看看是不是只差一点（词尾、单复数）
    const hypItem = hypFlat[op.hypIndex];
    const heard = hypItem ? hypItem.w : '';
    const sim = similarity(refFlatItem.w, heard);
    const isNear = refFlatItem.w.length >= 4 && sim >= 0.72;

    if (isNear) near++;
    else sub++;

    const nextStatus = isNear ? 'near' : 'sub';
    if (statusRank(nextStatus) > statusRank(target.status)) {
      target.status = nextStatus;
      target.heard = heard;
    }
  }

  const refLen = words.length; // 展示用词数（don't 记 1 个）
  const flatLen = refFlat.length; // 展开缩写后的词数（don't 记 do + not）
  const spokenLen = flatLen - del + ins;
  const credit = match + near * 0.5;
  const completeness = flatLen ? Math.min(1, credit / flatLen) : 0;
  const accuracy = spokenLen > 0 ? Math.min(1, credit / spokenLen) : 0;
  const base = 100 * (0.55 * completeness + 0.45 * accuracy);

  const wpm = duration > 0.5 ? (refLen / duration) * 60 : 0;
  const pace = paceScore(wpm);
  const overall = Math.round(Math.max(0, Math.min(100, base * 0.88 + pace * 0.12)));

  const missed = words.filter((w) => w.status === 'del').map((w) => w.raw);
  const substituted = words
    .filter((w) => w.status === 'sub' || w.status === 'near')
    .map((w) => ({ ref: w.raw, hyp: w.heard }));

  return {
    ok: true,
    overall,
    completeness: Math.round(completeness * 100),
    accuracy: Math.round(accuracy * 100),
    pace: Math.round(pace),
    wpm: Math.round(wpm),
    duration,
    words,
    inserted: inserted.filter(Boolean),
    missed,
    substituted,
    counts: { match, near, sub, del, ins, refLen },
    tips: buildTips({ overall, completeness, accuracy, wpm, duration, missed, substituted, inserted, words }),
  };
}

function paceScore(wpm) {
  if (!wpm) return 70;
  const lo = 105;
  const hi = 165;
  if (wpm >= lo && wpm <= hi) return 100;
  if (wpm < lo) return Math.max(45, 100 - (lo - wpm) * 1.4);
  return Math.max(45, 100 - (wpm - hi) * 1.0);
}

function joinList(items, max = 6) {
  const list = items.slice(0, max);
  const more = items.length - list.length;
  const text = list.join('、');
  return more > 0 ? `${text} 等 ${items.length} 个` : text;
}

function buildTips({ overall, completeness, accuracy, wpm, duration, missed, substituted, inserted, words }) {
  const tips = [];

  if (completeness >= 0.97 && accuracy >= 0.95) {
    tips.push({ kind: 'good', text: '整句的词都对上了。下一步不要只看分数——用「对比播放」听自己的重音和语调，和标准音差在哪里。' });
  }

  if (missed.length) {
    tips.push({
      kind: 'warn',
      text: `漏读 ${missed.length} 个词：${joinList(missed)}。多数情况是语速太快、词被吞掉了。`,
    });
  }

  if (substituted.length) {
    const pairs = substituted.slice(0, 4).map((p) => `${p.ref}→“${p.hyp}”`).join('、');
    tips.push({
      kind: 'warn',
      text: `有 ${substituted.length} 个词没被听清：${pairs}${substituted.length > 4 ? '…' : ''}。点这些词听真人发音，重点看元音和词尾。`,
    });
  }

  if (inserted.length) {
    tips.push({
      kind: 'info',
      text: `多出了 ${joinList(inserted)}，可能有重复、口头语（um / uh）或加了不该加的音。`,
    });
  }

  if (wpm && wpm > 168) {
    tips.push({ kind: 'info', text: `语速 ${Math.round(wpm)} 词/分，偏快（演讲建议 110–160）。在逗号和从句前停半拍，别人更容易跟上。` });
  } else if (wpm && wpm < 102) {
    tips.push({ kind: 'info', text: `语速 ${Math.round(wpm)} 词/分，偏慢。可以试着把 a / the / of / to 这些功能词读得更轻更快，句子会连起来。` });
  }

  if (overall < 70) {
    tips.push({ kind: 'info', text: '建议先点「慢速」跟读两遍，再录音。慢速时把每个词的结尾辅音都发出来。' });
  }

  const tailWords = words.filter((w) => /(s|ed|t|d)$/i.test(w.raw) && w.status !== 'ok');
  if (tailWords.length) {
    tips.push({ kind: 'info', text: `这几处词尾没发清：${joinList(tailWords.map((w) => w.raw))}。中文没有词尾辅音，容易一带而过。` });
  }

  return tips;
}

/** 常见功能词弱读表，用于「不地道」自查 */
export const WEAK_FORMS = [
  ['a / an', 'ə / ən'],
  ['the', 'ðə（辅音前）/ ði（元音前）'],
  ['of', 'əv / ə'],
  ['to', 'tə（弱）/ tu（重）'],
  ['and', 'ən / ən(d)'],
  ['for', 'fə(r)'],
  ['from', 'frəm'],
  ['can', 'kən'],
  ['have', 'həv / əv'],
  ['was', 'wəz'],
  ['were', 'wə(r)'],
  ['are', 'ə(r)'],
  ['you', 'jə'],
  ['them', 'ðəm / əm'],
  ['at', 'ət'],
  ['but', 'bət'],
  ['as', 'əz'],
  ['or', 'ə(r)'],
  ['just', 'dʒəs'],
  ['some', 'səm'],
];

export const FUNCTION_WORDS = new Set([
  'a', 'an', 'the', 'of', 'to', 'and', 'or', 'but', 'for', 'from', 'at', 'in', 'on',
  'by', 'with', 'as', 'is', 'am', 'are', 'was', 'were', 'be', 'been', 'being', 'do',
  'does', 'did', 'have', 'has', 'had', 'can', 'could', 'will', 'would', 'shall',
  'should', 'may', 'might', 'must', 'it', 'its', 'he', 'she', 'they', 'them', 'his',
  'her', 'their', 'you', 'your', 'we', 'our', 'i', 'me', 'my', 'us', 'this', 'that',
  'these', 'those', 'there', 'here', 'not', 'so', 'than', 'then', 'if', 'when',
  'while', 'because', 'just', 'some', 'any', 'very',
]);
