// js/ocr/math-ocr.js
// נקודת הכניסה של מודול ה-OCR המקומי. index.html משתמש רק במה שמוגדר כאן (window.MathOCR).
// Public API of the local math-OCR module. Everything runs in the user's browser:
// no API keys, no server of ours. The model files come once from the Hugging Face CDN
// and are then served from the browser's cache.
//
//   MathOCR.isSupported()                 -> boolean
//   await MathOCR.isCached()              -> true if the model is already in the browser's cache
//   await MathOCR.load(onProgress?)       -> loads the engine (once); onProgress({ loaded, total, percent })
//   await MathOCR.recognize(canvasOrImage, { onProgress? })
//        -> { latex, cleaned, plain, ms, preview, photo }
//           plain   = expression text for NZ.normalize()
//           preview = data URL of the cleaned black-and-white picture the model read
//           photo   = true when the picture was treated as a camera photo (shadows removed, black-and-white)
//   MathOCR.tidyParens(text)              -> removes parentheses that change nothing
//   MathOCR.state                         -> 'idle' | 'loading' | 'ready' | 'error'
//
// Loaded from index.html with:  <script type="module" src="./js/ocr/math-ocr.js"></script>

import { OCR_CONFIG as C } from './config.js';
import { cleanPhoto } from './preprocess.js';
import { latexToExpression, tidyParens } from './latex-to-expression.js';

let worker = null;
let state = 'idle';
let loadPromise = null;
let lastProgress = null;
const progressListeners = new Set();
const pending = new Map();     // recognition id -> { resolve, reject, timer }
let nextId = 1;
let loadWaiter = null;         // { resolve, reject } of the running load

function userError(message, details) {
  const e = new Error(message);
  e.details = details || '';
  e.userFacing = true;
  return e;
}

// Turns a technical failure into a short Hebrew explanation (the technical text stays in details).
function explain(raw) {
  const t = String(raw || '');
  if (/fetch|network|Failed to load|load failed|NetworkError|ERR_|404|403|CORS/i.test(t)) {
    return userError('לא הצלחנו להוריד את מנוע הזיהוי. בדקו את החיבור לאינטרנט ונסו שוב (צריך אינטרנט רק בפעם הראשונה).', t);
  }
  if (/memory|OOM|allocation|RangeError: Array buffer/i.test(t)) {
    return userError('אין מספיק זיכרון במכשיר להפעלת מנוע הזיהוי. סגרו לשוניות אחרות ונסו שוב.', t);
  }
  if (/WebAssembly|wasm/i.test(t)) {
    return userError('הדפדפן הזה לא תומך במנוע הזיהוי. נסו Chrome, Edge או Safari מעודכנים.', t);
  }
  return userError('מנוע הזיהוי נתקל בשגיאה. נסו שוב.', t);
}

function failAll(err) {
  state = 'error';
  if (loadWaiter) { loadWaiter.reject(err); loadWaiter = null; }
  for (const p of pending.values()) { clearTimeout(p.timer); p.reject(err); }
  pending.clear();
  loadPromise = null;
}

function getWorker() {
  if (worker) return worker;
  // relative to this file, so the site works from any folder or sub-path
  worker = new Worker(new URL('./ocr-worker.js', import.meta.url), { type: 'module', name: 'math-ocr' });

  worker.addEventListener('message', (e) => {
    const m = e.data || {};
    if (m.type === 'progress') {
      const percent = m.total ? Math.min(100, Math.round((m.loaded / m.total) * 100)) : 0;
      lastProgress = { loaded: m.loaded, total: m.total, percent };
      for (const fn of progressListeners) { try { fn(lastProgress); } catch (_) { /* listener bug */ } }
    } else if (m.type === 'ready') {
      state = 'ready';
      if (loadWaiter) { loadWaiter.resolve({ ms: m.ms }); loadWaiter = null; }
    } else if (m.type === 'result') {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id); clearTimeout(p.timer);
      p.resolve(m);
    } else if (m.type === 'error') {
      const err = explain(`${m.message}${m.details ? ' | ' + m.details : ''}`);
      const p = m.id != null && pending.get(m.id);
      if (p) { pending.delete(m.id); clearTimeout(p.timer); p.reject(err); }
      if (state !== 'ready') {          // the failure happened while loading
        state = 'error'; loadPromise = null;
        if (loadWaiter) { loadWaiter.reject(err); loadWaiter = null; }
      }
    }
  });

  // the worker itself died (failed to start, or the tab ran out of memory)
  worker.addEventListener('error', (e) => {
    e.preventDefault();
    const err = explain(e.message || 'worker error');
    try { worker.terminate(); } catch (_) { /* already gone */ }
    worker = null;
    failAll(err);
  });
  return worker;
}

export function isSupported() {
  return typeof Worker !== 'undefined' && typeof WebAssembly === 'object' && typeof document !== 'undefined';
}

/** true when the model files are already in the Cache API (the next load is fast and offline). */
export async function isCached() {
  try {
    if (!('caches' in self)) return false;
    const cache = await caches.open(C.cacheName);
    const keys = await cache.keys();
    const dir = C.modelSubfolder ? `${C.modelSubfolder}/` : '';
    const base = `${C.modelId}/resolve/${C.modelRevision}/${dir}`;
    return C.modelFiles.every(f => keys.some(r => r.url.endsWith(base + f)));
  } catch (_) {
    return false;
  }
}

/** Loads the engine once. Calling it again returns the same promise. */
export function load(onProgress) {
  if (onProgress) {
    progressListeners.add(onProgress);
    if (lastProgress && state === 'loading') onProgress(lastProgress);
  }
  if (state === 'ready') return Promise.resolve({ ms: 0 });
  if (!isSupported()) return Promise.reject(userError('הדפדפן הזה לא תומך בזיהוי מקומי. נסו Chrome, Edge או Safari מעודכנים.'));
  if (!loadPromise) {
    state = 'loading';
    lastProgress = null;
    loadPromise = new Promise((resolve, reject) => {
      loadWaiter = { resolve, reject };
      getWorker().postMessage({ type: 'load' });
    });
    loadPromise.catch(() => { /* handled by the caller */ });
  }
  const p = loadPromise;
  if (onProgress) p.finally(() => progressListeners.delete(onProgress)).catch(() => {});
  return p;
}

/**
 * @param {HTMLCanvasElement|ImageBitmap|HTMLImageElement} source  the cropped picture of the equation
 * @param {{ onProgress?: Function }} [opts]  progress of the first-time download
 */
export async function recognize(source, opts = {}) {
  // on this thread (needs a <canvas>): shadows, grey paper, notebook lines and specks are removed
  const cleaned = cleanPhoto(source);
  if (!cleaned.inkFound) throw userError('לא נמצא כתב בתמונה. נסו לצלם קרוב יותר ולחתוך רק את הנוסחה.');
  const cv = cleaned.canvas;
  const { data } = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height);
  const preview = cv.toDataURL('image/png');
  await load(opts.onProgress);

  const id = nextId++;
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(userError('הזיהוי לקח יותר מדי זמן. נסו לחתוך רק את הנוסחה ולזהות שוב.', `timeout ${C.inferenceTimeoutMs}ms`));
    }, C.inferenceTimeoutMs);
    pending.set(id, { resolve, reject, timer });
    getWorker().postMessage({ type: 'recognize', id, rgba: data, width: cv.width, height: cv.height }, [data.buffer]);
  });

  const latex = String(result.latex || '').trim();
  if (!latex) throw userError('לא זוהתה נוסחה בתמונה. נסו לחתוך קרוב יותר לנוסחה.');
  // a blurry or empty picture makes the model repeat one token until the length limit
  if (/(\S)(?:\s*\1){19,}/.test(latex)) {
    throw userError('התמונה לא ברורה מספיק לזיהוי. נסו לצלם קרוב יותר, באור טוב, ולחתוך רק את הנוסחה.', `LaTeX: ${latex.slice(0, 120)}…`);
  }
  let conv;
  try {
    conv = latexToExpression(latex);
  } catch (e) {
    throw userError(`הנוסחה שזוהתה אינה פונקציה שאפשר לשרטט (${e.userFacing ? e.message : 'שגיאת המרה'}).`, `LaTeX: ${latex.slice(0, 200)}`);
  }
  if (!conv.plain) throw userError('לא זוהתה נוסחה בתמונה. נסו לחתוך קרוב יותר לנוסחה.', `LaTeX: ${latex.slice(0, 200)}`);
  return { latex, cleaned: conv.cleaned, plain: conv.plain, ms: result.ms, preview, photo: cleaned.photo };
}

export const MathOCR = {
  isSupported, isCached, load, recognize, tidyParens,
  get state() { return state; },
  config: C,
};

// for the classic <script> in index.html
window.MathOCR = MathOCR;
window.dispatchEvent(new Event('mathocr:ready'));
