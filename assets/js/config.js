/**
 * API 地址解析
 *
 * 本地版：start.command 起的服务跟页面同源，base 为空即可。
 * 在线版：页面放在 GitHub Pages，AI 走 Cloudflare Worker，base 填 Worker 地址。
 */

const STORAGE_KEY = 'pc-api-base';

export function apiBase() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved !== null) return String(saved).replace(/\/+$/, '');
  } catch {
    /* ignore */
  }
  const baked = typeof window !== 'undefined' && window.__PC_API_BASE__ ? window.__PC_API_BASE__ : '';
  return String(baked).replace(/\/+$/, '');
}

export function setApiBase(value) {
  const clean = String(value || '').trim().replace(/\/+$/, '');
  try {
    if (clean) localStorage.setItem(STORAGE_KEY, clean);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* ignore */
  }
  return clean;
}

export function apiUrl(path) {
  return `${apiBase()}${path}`;
}
