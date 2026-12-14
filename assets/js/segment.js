/**
 * 句子切分
 * 目标：把一段英文按句切开，同时不误伤缩写、小数点、首字母缩写。
 */

const CLOSERS = new Set(['"', "'", '”', '’', ')', ']', '»', '」', '』']);

// 后面通常紧跟名字、不再断句的缩写
const TITLES = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'sir', 'madam', 'st', 'mt', 'capt', 'sgt', 'gen',
  'col', 'lt', 'rev', 'hon', 'pres', 'gov', 'sen', 'rep', 'fr', 'sr', 'jr', 'mme',
  'mlle', 'messrs', 'gen',
]);

// 词尾是点但一般继续句子的缩写（后面跟小写时不断句）
const CONTINUE_ABBR = new Set([
  'etc', 'e.g', 'i.e', 'vs', 'cf', 'al', 'fig', 'figs', 'no', 'nos', 'vol', 'vols',
  'pp', 'p', 'ch', 'sec', 'approx', 'dept', 'est', 'inc', 'ltd', 'co', 'corp', 'bros',
  'jan', 'feb', 'mar', 'apr', 'jun', 'jul', 'aug', 'sep', 'sept', 'oct', 'nov', 'dec',
  'mon', 'tue', 'tues', 'wed', 'thu', 'thur', 'thurs', 'fri', 'sat', 'sun',
]);

const DOTTED = /^(?:[a-z]\.){2,}[a-z]$|^(?:[a-z]\.){1,}[a-z]?$/i;

function bare(word) {
  return word.replace(/\.+$/, '').toLowerCase();
}

function isDottedAcronym(word) {
  const w = word.replace(/\.+$/, '');
  // U.S / U.K / Ph.D / e.g / i.e / a.m
  return /^(?:[A-Za-z]\.)+[A-Za-z]$/.test(w) || /^[A-Za-z](\.[A-Za-z])+$/.test(w);
}

function nextNonSpace(text, from) {
  let i = from;
  while (i < text.length && /\s/.test(text[i])) i++;
  return i < text.length ? text.slice(i) : '';
}

/** 后面常接专有名词（U.S. Army）还是常另起一句（U.S. He…）的线索词 */
const SENTENCE_STARTERS = new Set([
  'the', 'this', 'that', 'these', 'those', 'it', 'he', 'she', 'we', 'they', 'i',
  'you', 'there', 'here', 'however', 'therefore', 'thus', 'but', 'and', 'so', 'yet',
  'in', 'on', 'at', 'for', 'as', 'if', 'when', 'while', 'after', 'before', 'during',
  'because', 'although', 'though', 'my', 'our', 'your', 'his', 'her', 'their', 'its',
  'what', 'why', 'how', 'who', 'where', 'now', 'then', 'today', 'first', 'second',
  'finally', 'also', 'moreover', 'furthermore', 'nevertheless', 'still', 'of', 'to',
]);

/**
 * 判断当前位置的句末标点是否真的是句子边界
 * @param {string} para 段落文本
 * @param {number} start 当前句起点
 * @param {number} i 标点位置
 * @param {number} j 标点串（含后续引号）的最后位置
 */
function isBoundary(para, start, i, j) {
  const ch = para[i];

  if (ch === '.') {
    const prev = para[i - 1] || '';
    const next = para[j + 1] || '';
    // 小数点 3.14 / 1,000.50
    if (/\d/.test(prev) && /\d/.test(next)) return false;

    const before = para.slice(start, i);
    const m = before.match(/([A-Za-z][A-Za-z.]*)$/);
    if (m) {
      const word = m[1];
      const b = bare(word);
      if (isDottedAcronym(word)) {
        // U.S. 既可能接专有名词（U.S. Army），也可能在句末（…the U.S. He said）
        const after = nextNonSpace(para, j + 1);
        if (!after) return true;
        if (/^[a-z]/.test(after)) return false;
        const first = (after.match(/^["“‘(]*([A-Za-z]+)/) || [])[1] || '';
        return SENTENCE_STARTERS.has(first.toLowerCase());
      }
      if (TITLES.has(b)) return false; // Mr. / Dr. / Prof.
      if (/^[A-Z]$/.test(word.replace(/\.+$/, ''))) return false; // J. K. Rowling
      if (CONTINUE_ABBR.has(b)) {
        // etc. / Inc. 后面如果紧跟大写，仍然算句末
        const after = nextNonSpace(para, j + 1);
        if (after && !/^[A-Z0-9"'“‘(]/.test(after)) return false;
      }
    }
  }

  // 标点后面紧跟小写字母 → 大概率不是句末（"e.g. and ..."）
  const after = nextNonSpace(para, j + 1);
  if (after && /^[a-z]/.test(after)) {
    // 例外：引号后的新句很少以小写开头，这里一律不断，用户可手动拆分
    return false;
  }

  return true;
}

function splitParagraph(para) {
  const out = [];
  let start = 0;
  let i = 0;

  while (i < para.length) {
    const ch = para[i];
    if (ch !== '.' && ch !== '!' && ch !== '?' && ch !== '…') {
      i++;
      continue;
    }

    // 吃掉连续的标点与后置引号/括号：?! ... " ) 等
    let j = i;
    while (j + 1 < para.length && ('.!?…'.includes(para[j + 1]) || CLOSERS.has(para[j + 1]))) {
      j++;
    }

    // 标点后必须跟空白或结束，否则是 3.14、U.S.、网址等
    if (j + 1 < para.length && !/\s/.test(para[j + 1])) {
      i = j + 1;
      continue;
    }

    if (!isBoundary(para, start, i, j)) {
      i = j + 1;
      continue;
    }

    const chunk = para.slice(start, j + 1).trim();
    if (chunk) out.push(chunk);
    start = j + 1;
    i = j + 1;
  }

  const tail = para.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/**
 * 按段落、按句末标点切分。一行一句（没有标点）的稿子也支持：
 * 每行各自成为一句，不做跨行合并，避免标题和正文黏在一起。
 */

/**
 * @param {string} input
 * @returns {string[]}
 */
export function splitSentences(input) {
  const text = String(input || '').replace(/\r\n?/g, '\n');
  const raw = [];

  for (const para of text.split(/\n+/)) {
    const p = para.replace(/[ \t]+/g, ' ').trim();
    if (!p) continue;
    raw.push(...splitParagraph(p));
  }

  return raw
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** 稳定的短哈希，用于把练习记录绑定到句子文本 */
export function hashText(text) {
  const norm = String(text || '').toLowerCase().replace(/[^a-z0-9']+/g, ' ').trim();
  let h = 0x811c9dc5;
  for (let i = 0; i < norm.length; i++) {
    h ^= norm.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}
