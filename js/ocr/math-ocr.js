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
//   MathOCR.suggestions(text)             -> look-alike letters to offer as one-tap swaps (b↔d, c↔e)
//   MathOCR.state                         -> 'idle' | 'loading' | 'ready' | 'error'
//
// Loaded from index.html with:  <script type="module" src="./js/ocr/math-ocr.js"></script>

// ?v=… : a new version of the site is never mixed with old copies of these files kept by the browser.
// When you change any file in js/ocr, raise VERSION here, the same ?v= in the imports below,
// and OCR_FILES_VERSION + the <script src> in index.html.
import { OCR_CONFIG as C } from './config.js?v=20261210h';
import { cleanPhoto, fixLetters } from './preprocess.js?v=20261210h';
import { fixHeader, latexToExpression, lookalikeSuggestions, stackToFrac, tidyParens } from './latex-to-expression.js?v=20261210h';
import { fractionParts, mainFrac, replaceMainFrac } from './fraction-split.js?v=20261210h';

export const VERSION = '20261210h';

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
  worker = new Worker(new URL('./ocr-worker.js?v=20261210h', import.meta.url), { type: 'module', name: 'math-ocr' });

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
// one pass of the model over one cleaned picture
async function runModel(cv) {
  const { data } = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height);
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(userError('הזיהוי לקח יותר מדי זמן. נסו לחתוך רק את הנוסחה ולזהות שוב.', `timeout ${C.inferenceTimeoutMs}ms`));
    }, C.inferenceTimeoutMs);
    pending.set(id, { resolve, reject, timer });
    getWorker().postMessage({ type: 'recognize', id, rgba: data, width: cv.width, height: cv.height }, [data.buffer]);
  });
}

// signs that the model read the picture as a table / several rows (usually notebook lines left in it)
const TABLE_LIKE = /\\begin|\\hline|\\end\{|&|\\\\/;

// LaTeX from the model -> {latex, cleaned, plain}, or a user-facing error
function checkLatex(rawLatex, validate) {
  const latex = String(rawLatex || '').trim();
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
  if (validate && !validate(conv.plain)) {
    throw userError('הנוסחה שזוהתה אינה פונקציה שאפשר לשרטט. נסו לחתוך רק את הנוסחה ולזהות שוב.', `LaTeX: ${latex.slice(0, 200)}`);
  }
  return { latex, cleaned: conv.cleaned, plain: conv.plain };
}

// model output for a part of a picture (a numerator or a denominator) -> LaTeX, or null if unusable
function partLatex(raw) {
  const t = String(raw || '').trim()
    .replace(/(?:\s*(?:\\[,;:!]|\\q?quad|[.,;:]))+$/, '')         // trailing dots and spaces
    .replace(/^(?:\s*(?:\\cdot(?![A-Za-z])|[.,;:]))+/, '')          // a speck read as a dot before it
    .trim()
    .replace(/^(?:\{\s*\}\s*)?[\^_]\s*\{([\s\S]*)\}$/, '$1')            // "^{ax+b}": the whole part raised by mistake
    .trim();
  if (!t || /=/.test(t) || TABLE_LIKE.test(t) || /(\S)(?:\s*\1){19,}/.test(t)) return null;
  if (!balanced(t)) return null;                                     // "( x ^ { 2 } + …": a c read as "("
  return t;
}

// ( ) and { } match (\{ \} and \left. \right. aside)
function balanced(t) {
  const s = t.replace(/\\[{}]/g, '').replace(/\\(?:left|right)\s*\./g, '');
  let p = 0, b = 0;
  for (const ch of s) {
    if (ch === '(') p++; else if (ch === ')' && --p < 0) return false;
    if (ch === '{') b++; else if (ch === '}' && --b < 0) return false;
  }
  return p === 0 && b === 0;
}

// the symbols of a reading, without spaces and braces: "a x + b" -> ["a","x","+","b"]
function symbols(latex) {
  return (String(latex).match(/\\[A-Za-z]+|[^\s{}]/g) || []);
}
// every symbol of `small` appears in `big`, in the same order (big = small with symbols added)
function inside(small, big) {
  let j = 0;
  for (const s of big) if (j < small.length && s === small[j]) j++;
  return j === small.length;
}

/**
 * One part of a fraction (numerator or denominator), read on its own and checked against the reading of
 * the whole picture. In a small photo the model sometimes skips a symbol ("ax+b" -> "a+b"): it drops,
 * it rarely invents. So when two readings differ only by symbols that one of them left out, the fuller
 * one is right. When they differ otherwise, the part is read once more at another size and the
 * majority wins (the part's own reading when all three differ).
 * @returns {{ latex: string|null, ms: number }}
 */
async function readPart(canvas, wholeTex) {
  const first = await runModel(canvas);
  let ms = first.ms || 0;
  const fix = (raw) => { const t = partLatex(raw); return t ? fixLetters(canvas, t).latex : null; };
  const own = fix(first.latex), other = wholeTex ? fix(wholeTex) : null;   // same shape checks on both
  if (!own || !other) return { latex: own || other, ms };
  const A = symbols(own), B = symbols(other);
  if (A.join(' ') === B.join(' ')) return { latex: own, ms };
  if (inside(A, B)) return { latex: other, ms };
  if (inside(B, A)) return { latex: own, ms };
  // a third reading, of the same part at 1.5× the size
  const big = document.createElement('canvas');
  big.width = Math.round(canvas.width * 1.5); big.height = Math.round(canvas.height * 1.5);
  const g = big.getContext('2d');
  g.imageSmoothingQuality = 'high';
  g.drawImage(canvas, 0, 0, big.width, big.height);
  const again = await runModel(big);
  ms += again.ms || 0;
  const third = fix(again.latex);
  if (!third) return { latex: own, ms };
  const C = symbols(third);
  if (C.join(' ') === B.join(' ') || inside(A, C) && inside(B, C)) return { latex: third === other ? other : third, ms };
  return { latex: own, ms };
}

/**
 * In a big fraction (ax²+bx+c over ax²+dx+e) the model tends to copy the numerator into the denominator,
 * and in a small photo it may break the whole formula ("f^{\\frac{\\alpha}{2}} = \\frac{1}{3} a + b").
 * Reading the numerator and the denominator as separate pictures avoids both. Returns { ok, ms } or null
 * (keep the first reading).
 *  - a part the model reads badly (unbalanced, a table) falls back to that part of the first reading
 *  - nothing written to the right of the bar: the fraction ends the formula, so whatever the first
 *    reading put after it (or instead of it) is dropped
 */
async function readFractionParts(canvas, latex, validate) {
  const parts = fractionParts(canvas);
  if (!parts) return null;
  const base = fixHeader(stackToFrac(latex));
  const whole = mainFrac(base);
  const eq = base.indexOf('=');
  if (!whole && (parts.rightInk || eq < 0)) return null;
  try {
    const top = await readPart(parts.top, whole && whole.top);
    const bottom = await readPart(parts.bottom, whole && whole.bottom);
    const t = top.latex, b = bottom.latex;
    if (!t || !b) return null;
    const frac = `\\frac { ${t} } { ${b} }`;
    let joined;
    if (!parts.rightInk) joined = (whole ? base.slice(0, whole.start) : base.slice(0, eq + 1)) + frac;
    else joined = replaceMainFrac(base, t, b);
    if (!joined) return null;
    return { ok: checkLatex(joined, validate), ms: (top.ms || 0) + (bottom.ms || 0) };
  } catch (e) {
    if (!e.userFacing || /זמן/.test(e.message)) throw e;   // engine failure: report it
    return null;                                             // the parts did not read well: keep the first reading
  }
}

/**
 * Picture -> plottable expression.
 * Tries up to three cleanings of the picture, in order, and returns the first one the model reads as a
 * valid function: 'auto' (normal), 'strict' (only the darkest ink: for squared/lined paper),
 * 'gentle' (gray levels, no black-and-white: for faint pencil).
 * @param {HTMLCanvasElement|ImageBitmap|HTMLImageElement} source
 * @param {{ onProgress?: Function, validate?: (plain: string) => boolean }} [opts]
 *        validate: extra check of the plain expression (e.g. that the app's own parser accepts it)
 * @returns {Promise<{latex, cleaned, plain, ms, preview, photo, variant, attempts}>}
 *          on failure the thrown error carries .preview (the last cleaned picture)
 */
export async function recognize(source, opts = {}) {
  // on this thread (needs a <canvas>): shadows, grey paper, notebook lines and specks are removed
  const first = cleanPhoto(source, { variant: 'auto' });
  if (!first.inkFound) throw userError('לא נמצא כתב בתמונה. נסו לצלם קרוב יותר ולחתוך רק את הנוסחה.');
  await load(opts.onProgress);

  const variants = ['auto', 'strict', 'gentle'];
  let lastError = null, preview = null, totalMs = 0, fallback = null;
  for (let k = 0; k < variants.length; k++) {
    const cleaned = k === 0 ? first : cleanPhoto(source, { variant: variants[k] });
    if (!cleaned.inkFound) continue;
    preview = cleaned.canvas.toDataURL('image/png');
    try {
      const result = await runModel(cleaned.canvas);
      totalMs += result.ms || 0;
      let latex = String(result.latex || '');
      // one line (no fraction, no rows): b/d and e/c by their shape in the picture
      if (!/\\d?frac|\\\\|\\begin/.test(latex)) latex = fixLetters(cleaned.canvas, latex).latex;
      let ok = null, bad = null;
      try { ok = checkLatex(latex, opts.validate); } catch (e) {
        if (!e.userFacing) throw e;
        bad = e;                    // the whole reading is unusable, but its fraction may still be read in parts
      }
      const info = { preview, photo: cleaned.photo, variant: cleaned.variant, attempts: k + 1 };
      // a big fraction: read the numerator and the denominator again, each on its own
      const split = latex.trim() ? await readFractionParts(cleaned.canvas, latex, opts.validate) : null;
      if (split) { totalMs += split.ms; return { ...info, ...split.ok, ms: totalMs, split: true }; }
      if (bad) throw bad;
      const found = { ...ok, ...info };
      // read as a table (a fraction drawn as rows, or notebook lines): usable, but another cleaning
      // often gives a plain reading – keep this one in reserve and try the next cleaning
      if (TABLE_LIKE.test(latex) && k < variants.length - 1) { fallback = fallback || found; continue; }
      return { ...found, ms: totalMs };
    } catch (e) {
      if (!e.userFacing || /זמן/.test(e.message)) { e.preview = preview; throw e; }   // engine failure / timeout: no retry
      lastError = e;
    }
  }
  if (fallback) return { ...fallback, ms: totalMs };
  if (lastError) lastError.preview = preview;
  throw lastError || userError('לא זוהתה נוסחה בתמונה. נסו לחתוך קרוב יותר לנוסחה.');
}

export const MathOCR = {
  version: VERSION, isSupported, isCached, load, recognize, tidyParens, suggestions: lookalikeSuggestions,
  get state() { return state; },
  config: C,
};

// for the classic <script> in index.html
window.MathOCR = MathOCR;
window.dispatchEvent(new Event('mathocr:ready'));
