// js/ocr/math-ocr.js
// נקודת הכניסה של מודול ה-OCR. index.html משתמש רק במה שמוגדר כאן (window.MathOCR).
// Public API of the math-OCR module. Everything runs in the user's browser: no API keys, no server
// of ours. The model files come once from the Hugging Face CDN and are then served from the browser's cache.
//
//   MathOCR.isSupported()                 -> boolean
//   await MathOCR.isCached()              -> true if the current engine is already in the browser's cache
//   await MathOCR.load(onProgress?)       -> loads the engine (once); onProgress({ loaded, total, percent })
//   await MathOCR.recognize(canvasOrImage, { onProgress?, validate?, signal? })
//        -> { latex, cleaned, plain, ms, preview, photo, engine }
//           at most config.totalTimeoutMs after the engine is ready; a new call cancels the one before it,
//           and so does signal (an AbortSignal). Cancelled: throws an error with kind 'cancelled';
//           too long: kind 'deadline'.
//           plain   = expression text for NZ.normalize()
//           preview = data URL of the cleaned black-and-white picture the model read
//           photo   = true when the picture was treated as a camera photo (shadows removed, black-and-white)
//           engine  = label of the engine that gave the answer ("TexTeller", "Pix2Text", cloud)
//   MathOCR.engine                        -> { name, label, approxDownloadMB } of the engine in use
//   MathOCR.setEngine(name | 'auto')      -> choose the engine on this device (kept in localStorage)
//   MathOCR.tidyParens(text)              -> removes parentheses that change nothing
//   MathOCR.suggestions(text)             -> look-alike letters to offer as one-tap swaps (b↔d, c↔e)
//   MathOCR.cancel()                      -> stops the recognition in progress (the worker stops at once)
//   MathOCR.state                         -> 'idle' | 'loading' | 'ready' | 'error'
//
// Engines (config.js): engineOrder[0] first; if it cannot load on this device, or fails while reading,
// the next one takes over, so a result always comes. An optional cloud recognizer (config.remote) is
// tried before them, with a timeout, and falls back to them on any failure.
//
// Loaded from index.html with:  <script type="module" src="./js/ocr/math-ocr.js"></script>

// ?v=… : a new version of the site is never mixed with old copies of these files kept by the browser.
// The version is the same in every file of the site: change it only with  sh tools/bump-version.sh <new>
// (and  sh tools/bump-version.sh --check  says whether all the places match).
import { OCR_CONFIG as C } from './config.js?v=20261219b';
import { cleanPhoto, fixLetters } from './preprocess.js?v=20261219b';
import { fixHeader, latexToExpression, lookalikeSuggestions, stackToFrac, tidyParens } from './latex-to-expression.js?v=20261219b';
import { fractionParts, mainFrac, replaceMainFrac } from './fraction-split.js?v=20261219b';
import { recognizeRemote } from './remote-engine.js?v=20261219b';

export const VERSION = '20261219b';

const STORE_KEY = 'mathocr.engine';         // 'auto' | an engine name (chosen by the user)
const FALLBACK_KEY = 'mathocr.fallback';    // an engine that could not run on this device (memory / browser)

let worker = null;
let state = 'idle';
let loadPromise = null;
let lastProgress = null;
const progressListeners = new Set();
const pending = new Map();     // recognition id -> { resolve, reject, timer }
let nextId = 1;
const loadWaiters = new Map(); // engine -> { resolve, reject } of its running load
const readyEngines = new Set();
let mainEngine = null;         // the engine this device reads with (name); a recognition never changes it
let currentRun = null;         // the recognition in progress (a new one cancels it)
let runSeq = 0;

function userError(message, details) {
  const e = new Error(message);
  e.details = details || '';
  e.userFacing = true;
  return e;
}

// marks where an error happened, for the error log (js/errors/error-logger.js): 'engine' (loading),
// 'preprocess' (cleaning the picture), 'ocr' (the model), 'parse' (LaTeX -> expression). Changes nothing else.
function tag(err, stage) {
  if (err && typeof err === 'object' && !err.stage) { try { err.stage = stage; } catch (_) { /* frozen */ } }
  return err;
}

// cleanPhoto / fixLetters (preprocess.js) with their failures marked as 'preprocess'
function clean(source, opts) {
  try { return cleanPhoto(source, opts); } catch (e) { throw tag(e, 'preprocess'); }
}
function letters(canvas, latex) {
  try { return fixLetters(canvas, latex); } catch (e) { throw tag(e, 'preprocess'); }
}

function store(key, value) {
  try { if (value == null) localStorage.removeItem(key); else localStorage.setItem(key, value); } catch (_) { /* private mode */ }
}
function stored(key) {
  try { return localStorage.getItem(key); } catch (_) { return null; }
}

/** the engines to try, in order, on this device */
function engineQueue() {
  const all = C.engineOrder.filter(n => C.engines[n]);
  const chosen = stored(STORE_KEY);
  if (chosen && chosen !== 'auto' && C.engines[chosen]) return [chosen, ...all.filter(n => n !== chosen)];
  const broken = stored(FALLBACK_KEY);
  return broken ? [...all.filter(n => n !== broken), ...all.filter(n => n === broken)] : all;
}
function currentEngine() { return mainEngine || engineQueue()[0]; }
function nextEngine(name) { const q = engineQueue(); return q[q.indexOf(name) + 1] || null; }

// Turns a technical failure into a short Hebrew explanation (the technical text stays in details).
function explain(raw) {
  const t = String(raw || '');
  if (/fetch|network|Failed to load|load failed|NetworkError|ERR_|404|403|CORS/i.test(t)) {
    return Object.assign(userError('לא הצלחנו להוריד את מנוע הזיהוי. בדקו את החיבור לאינטרנט ונסו שוב (צריך אינטרנט רק בפעם הראשונה).', t), { kind: 'network' });
  }
  if (/memory|OOM|allocation|RangeError: Array buffer/i.test(t)) {
    return Object.assign(userError('אין מספיק זיכרון במכשיר להפעלת מנוע הזיהוי. סגרו לשוניות אחרות ונסו שוב.', t), { kind: 'device' });
  }
  if (/WebAssembly|wasm/i.test(t)) {
    return Object.assign(userError('הדפדפן הזה לא תומך במנוע הזיהוי. נסו Chrome, Edge או Safari מעודכנים.', t), { kind: 'device' });
  }
  return Object.assign(userError('מנוע הזיהוי נתקל בשגיאה. נסו שוב.', t), { kind: 'engine' });
}

/**
 * Stops the worker for real (a model pass cannot be interrupted any other way) and forgets what it had
 * loaded. Everything waiting on it fails with `err`. The next request starts a new worker, which loads
 * the engine again from the browser's cache (a few seconds, no download).
 */
function resetWorker(err) {
  if (worker) { try { worker.terminate(); } catch (_) { /* already gone */ } worker = null; }
  for (const w of loadWaiters.values()) w.reject(err);
  loadWaiters.clear();
  readyEngines.clear();
  for (const p of pending.values()) { clearTimeout(p.timer); p.reject(err); }
  pending.clear();
  state = 'idle'; loadPromise = null; lastProgress = null;
}

function failAll(err) {
  resetWorker(err);
  state = 'error';
}

function cancelledError() {
  return Object.assign(userError('הזיהוי בוטל.'), { kind: 'cancelled' });
}

/**
 * One recognition: its id, and how it ends early (cancel, a newer picture, or config.totalTimeoutMs).
 * Ending it while the worker reads for it stops the worker at once. The first download of the main
 * engine is not stopped: it goes on in the background and is ready for the next picture.
 */
function startRun(signal) {
  if (currentRun) currentRun.abort(cancelledError());       // a new picture replaces the one being read
  const listeners = new Set();
  const run = {
    id: ++runSeq, aborted: false, reason: null, timer: null,
    abort(reason) {
      if (run.aborted) return;
      run.aborted = true; run.reason = reason;
      clearTimeout(run.timer);
      if (currentRun === run) currentRun = null;
      if (pending.size || (loadWaiters.size && state !== 'loading')) resetWorker(reason);
      for (const fail of listeners) fail(reason);
      listeners.clear();
    },
    /** throws when the run has ended */
    check() { if (run.aborted) throw run.reason; },
    /** the promise, or the run's end if it comes first */
    until(promise) {
      if (run.aborted) return Promise.reject(run.reason);
      return new Promise((resolve, reject) => {
        listeners.add(reject);
        promise.then(resolve, reject).finally(() => listeners.delete(reject));
      });
    },
  };
  currentRun = run;
  if (signal) {
    if (signal.aborted) run.abort(cancelledError());
    else signal.addEventListener('abort', () => run.abort(cancelledError()), { once: true });
  }
  return run;
}

/** stops the recognition in progress, if there is one */
export function cancel() {
  if (currentRun) currentRun.abort(cancelledError());
}

function getWorker() {
  if (worker) return worker;
  // relative to this file, so the site works from any folder or sub-path
  worker = new Worker(new URL('./ocr-worker.js?v=20261219b', import.meta.url), { type: 'module', name: 'math-ocr' });

  worker.addEventListener('message', (e) => {
    const m = e.data || {};
    if (m.type === 'progress') {
      const percent = m.total ? Math.min(100, Math.round((m.loaded / m.total) * 100)) : 0;
      lastProgress = { loaded: m.loaded, total: m.total, percent, engine: m.engine };
      for (const fn of progressListeners) { try { fn(lastProgress); } catch (_) { /* listener bug */ } }
    } else if (m.type === 'ready') {
      readyEngines.add(m.engine);
      const w = loadWaiters.get(m.engine);
      if (w) { loadWaiters.delete(m.engine); w.resolve({ ms: m.ms }); }
    } else if (m.type === 'result') {
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id); clearTimeout(p.timer);
      p.resolve(m);
    } else if (m.type === 'error') {
      const err = tag(explain(`${m.message}${m.details ? ' | ' + m.details : ''}`), m.id != null ? 'ocr' : 'engine');
      const p = m.id != null && pending.get(m.id);
      if (p) { pending.delete(m.id); clearTimeout(p.timer); p.reject(err); }
      const w = m.id == null && loadWaiters.get(m.engine);   // the failure happened while loading
      if (w) { loadWaiters.delete(m.engine); w.reject(err); }
    }
  });

  // the worker itself died (failed to start, or the tab ran out of memory)
  worker.addEventListener('error', (e) => {
    e.preventDefault();
    const err = tag(explain(e.message || 'worker error'), state === 'loading' ? 'engine' : 'ocr');
    // where in the worker it broke, kept apart from .details (whose text decides the fallback)
    if (e.filename) err.cause = { name: 'WorkerError', message: e.message || 'worker error', stack: `at ${e.filename}:${e.lineno || 0}:${e.colno || 0}` };
    failAll(err);
  });
  return worker;
}

function loadEngine(name) {
  if (readyEngines.has(name)) return Promise.resolve({ ms: 0 });
  return new Promise((resolve, reject) => {
    const prev = loadWaiters.get(name);
    if (prev) { loadWaiters.set(name, { resolve: (v) => { prev.resolve(v); resolve(v); }, reject: (e) => { prev.reject(e); reject(e); } }); return; }
    loadWaiters.set(name, { resolve, reject });
    getWorker().postMessage({ type: 'load', engine: name });
  });
}

/** moves to the next engine after `name` failed; resolves with the new engine's name or null */
async function fallBack(run, name, err) {
  const next = nextEngine(name);
  if (!next) return null;
  // the device cannot run this engine (memory, old browser): remember it, so the next visit starts right
  if (err && err.kind === 'device' && stored(STORE_KEY) !== name) store(FALLBACK_KEY, name);
  console.warn(`[MathOCR] ${C.engines[name].label} failed (${err && err.details || err}), using ${C.engines[next].label}`);
  unloadEngine(name);
  await run.until(loadEngine(next));
  mainEngine = next; state = 'ready';     // (a stopped worker had set 'idle')
  return next;
}

/** frees the memory of an engine (nothing to do when the worker is gone) */
function unloadEngine(name) {
  if (worker) { try { worker.postMessage({ type: 'unload', engine: name }); } catch (_) { /* worker gone */ } }
  readyEngines.delete(name);
}

export function isSupported() {
  return typeof Worker !== 'undefined' && typeof WebAssembly === 'object' && typeof document !== 'undefined';
}

/** true when the current engine's files are already in the Cache API (the next load is fast and offline). */
export async function isCached(name = currentEngine()) {
  try {
    if (!('caches' in self)) return false;
    const E = C.engines[name];
    const cache = await caches.open(C.cacheName);
    const keys = await cache.keys();
    const dir = E.modelSubfolder ? `${E.modelSubfolder}/` : '';
    const base = `${E.modelId}/resolve/${E.modelRevision}/${dir}`;
    return E.modelFiles.every(f => keys.some(r => r.url.endsWith(base + f)));
  } catch (_) {
    return false;
  }
}

/** Loads the engine once (and the next one if it cannot load). Calling it again returns the same promise. */
export function load(onProgress) {
  if (onProgress) {
    progressListeners.add(onProgress);
    if (lastProgress && state === 'loading') onProgress(lastProgress);
  }
  if (state === 'ready') return Promise.resolve({ ms: 0 });
  if (!isSupported()) return Promise.reject(tag(userError('הדפדפן הזה לא תומך בזיהוי מקומי. נסו Chrome, Edge או Safari מעודכנים.'), 'engine'));
  if (!loadPromise) {
    state = 'loading';
    lastProgress = null;
    loadPromise = (async () => {
      let name = currentEngine();
      for (;;) {
        try {
          const r = await loadEngine(name);
          mainEngine = name; state = 'ready';
          return r;
        } catch (err) {
          const next = nextEngine(name);
          // a download failure: the next engine helps only if it is already in the cache (no network) –
          // or if only this engine's files are gone (404). Otherwise say so instead of a second failing download.
          // A stopped worker (cancel / timeout) is not the engine's fault: no next engine for that.
          if (!next || err.kind === 'cancelled' || err.kind === 'deadline' || err.kind === 'timeout') throw err;
          if (err.kind === 'network' && !/\b404\b/.test(err.details) && !(await isCached(next))) throw err;
          if (err.kind === 'device' && stored(STORE_KEY) !== name) store(FALLBACK_KEY, name);
          console.warn(`[MathOCR] ${C.engines[name].label} could not load (${err.details}), using ${C.engines[next].label}`);
          lastProgress = null;
          name = next;
        }
      }
    })();
    const mine = loadPromise;
    // (a reset of the worker has already set a new state: keep it)
    mine.catch(() => { if (loadPromise === mine) { state = 'error'; loadPromise = null; } });
  }
  const p = loadPromise;
  if (onProgress) p.finally(() => progressListeners.delete(onProgress)).catch(() => {});
  return p;
}

/** Chooses the engine on this device: an engine name from config.js, or 'auto' (the default order). */
export function setEngine(name) {
  if (name !== 'auto' && !C.engines[name]) throw new Error(`unknown engine ${name}`);
  store(STORE_KEY, name === 'auto' ? null : name);
  if (name !== 'auto') store(FALLBACK_KEY, null);   // the user asked for it: try it again
  const want = currentEngineAfterChoice();
  if (want !== mainEngine) {
    if (mainEngine) unloadEngine(mainEngine);
    mainEngine = null; state = 'idle'; loadPromise = null; lastProgress = null;
  }
}
function currentEngineAfterChoice() { return engineQueue()[0]; }

// one pass of the engine `name` over one cleaned picture, for the recognition `run`
async function runModel(run, name, cv) {
  run.check();
  const { data } = cv.getContext('2d').getImageData(0, 0, cv.width, cv.height);
  const id = nextId++;
  return new Promise((resolve, reject) => {
    // too long: the worker is still busy with this picture, so stop it – the next reading must not wait behind it
    const timer = setTimeout(() => {
      resetWorker(Object.assign(userError('הזיהוי לקח יותר מדי זמן. נסו לחתוך רק את הנוסחה ולזהות שוב.', `timeout ${C.inferenceTimeoutMs}ms`), { kind: 'timeout', stage: 'ocr' }));
    }, C.inferenceTimeoutMs);
    pending.set(id, { resolve, reject, timer });
    getWorker().postMessage({ type: 'recognize', engine: name, id, rgba: data, width: cv.width, height: cv.height }, [data.buffer]);
  });
}

// signs that the model read the picture as a table / several rows (usually notebook lines left in it)
const TABLE_LIKE = /\\begin|\\hline|\\end\{|&|\\\\/;

// LaTeX from the model -> {latex, cleaned, plain}, or a user-facing error
function checkLatex(rawLatex, validate) {
  const latex = String(rawLatex || '').trim();
  if (!latex) throw tag(userError('לא זוהתה נוסחה בתמונה. נסו לחתוך קרוב יותר לנוסחה.'), 'ocr');
  // a blurry or empty picture makes the model repeat one token until the length limit
  if (/(\S)(?:\s*\1){19,}/.test(latex)) {
    throw tag(userError('התמונה לא ברורה מספיק לזיהוי. נסו לצלם קרוב יותר, באור טוב, ולחתוך רק את הנוסחה.', `LaTeX: ${latex.slice(0, 120)}…`), 'ocr');
  }
  let conv;
  try {
    conv = latexToExpression(latex);
  } catch (e) {
    const err = tag(userError(`הנוסחה שזוהתה אינה פונקציה שאפשר לשרטט (${e.userFacing ? e.message : 'שגיאת המרה'}).`, `LaTeX: ${latex.slice(0, 200)}`), 'parse');
    err.cause = e;                       // the converter's own stack (file / line) for the error log
    throw err;
  }
  if (!conv.plain) throw tag(userError('לא זוהתה נוסחה בתמונה. נסו לחתוך קרוב יותר לנוסחה.', `LaTeX: ${latex.slice(0, 200)}`), 'parse');
  if (validate && !validate(conv.plain)) {
    throw tag(userError('הנוסחה שזוהתה אינה פונקציה שאפשר לשרטט. נסו לחתוך רק את הנוסחה ולזהות שוב.', `LaTeX: ${latex.slice(0, 200)}`), 'parse');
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
async function readPart(run, engine, canvas, wholeTex) {
  const first = await runModel(run, engine, canvas);
  let ms = first.ms || 0;
  const fix = (raw) => { const t = partLatex(raw); return t ? (flag(engine, 'fixLetters') ? letters(canvas, t).latex : t) : null; };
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
  const again = await runModel(run, engine, big);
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
async function readFractionParts(run, engine, canvas, latex, validate) {
  const parts = fractionParts(canvas);
  if (!parts) return null;
  const base = fixHeader(stackToFrac(latex));
  const whole = mainFrac(base);
  const eq = base.indexOf('=');
  if (!whole && (parts.rightInk || eq < 0)) return null;
  try {
    const top = await readPart(run, engine, parts.top, whole && whole.top);
    const bottom = await readPart(run, engine, parts.bottom, whole && whole.bottom);
    const t = top.latex, b = bottom.latex;
    if (!t || !b) return null;
    const frac = `\\frac { ${t} } { ${b} }`;
    let joined;
    if (!parts.rightInk) joined = (whole ? base.slice(0, whole.start) : base.slice(0, eq + 1)) + frac;
    else joined = replaceMainFrac(base, t, b);
    if (!joined) return null;
    return { ok: checkLatex(joined, validate), ms: (top.ms || 0) + (bottom.ms || 0) };
  } catch (e) {
    if (!e.userFacing || e.kind) throw e;                    // engine failure / timeout: report it
    return null;                                             // the parts did not read well: keep the first reading
  }
}

// a setting of an engine (config.js)
function flag(engine, name) { return !!C.engines[engine][name]; }

/**
 * Picture -> plottable expression.
 * Tries up to three cleanings of the picture, in order, and returns the first one the engine reads as a
 * valid function: 'auto' (normal), 'strict' (only the darkest ink: for squared/lined paper),
 * 'gentle' (gray levels, no black-and-white: for faint pencil).
 * @param {HTMLCanvasElement|ImageBitmap|HTMLImageElement} source
 * @param {{ onProgress?: Function, validate?: (plain: string) => boolean, signal?: AbortSignal }} [opts]
 *        validate: extra check of the plain expression (e.g. that the app's own parser accepts it)
 *        signal:   cancels this recognition (a newer call to recognize() cancels it too)
 * @returns {Promise<{latex, cleaned, plain, ms, preview, photo, variant, attempts, engine}>}
 *          on failure the thrown error carries .preview (the last cleaned picture)
 */
export async function recognize(source, opts = {}) {
  const run = startRun(opts.signal);      // cancels the recognition before it, if one is still running
  try {
    return await recognizeRun(run, source, opts);
  } finally {
    clearTimeout(run.timer);
    if (currentRun === run) currentRun = null;
  }
}

async function recognizeRun(run, source, opts) {
  // on this thread (needs a <canvas>): shadows, grey paper, notebook lines and specks are removed
  const first = clean(source, { variant: 'auto' });
  if (!first.inkFound) throw tag(userError('לא נמצא כתב בתמונה. נסו לצלם קרוב יותר ולחתוך רק את הנוסחה.'), 'preprocess');

  // 1. the cloud recognizer, when one is set up: a few seconds at most, then the device takes over
  if (C.remote && C.remote.url) {
    try {
      const r = await run.until(recognizeRemote(first.canvas, C.remote));
      const ok = checkLatex(r.latex, opts.validate);
      return { ...ok, ms: r.ms, preview: first.canvas.toDataURL('image/png'), photo: first.photo, variant: 'auto', attempts: 1, engine: C.remote.label };
    } catch (e) {
      run.check();
      console.warn('[MathOCR] cloud recognizer:', e.details || e.message, '- reading on the device');
    }
  }

  // 2. the engines on the device; an engine that breaks (not "unclear picture") hands over to the next one.
  // The time limit counts from here: the first download of the engine is not part of it.
  await run.until(load(opts.onProgress));
  run.check();
  run.timer = setTimeout(() => run.abort(Object.assign(
    userError('הזיהוי לקח יותר מדי זמן. נסו לחתוך רק את הנוסחה ולזהות שוב.', `deadline ${C.totalTimeoutMs}ms`),
    { kind: 'deadline', stage: 'ocr' })), C.totalTimeoutMs);
  for (;;) {
    const name = currentEngine();
    let r;
    try {
      r = { ...(await readOnDevice(run, name, source, first, opts)), engine: C.engines[name].label };
    } catch (e) {
      run.check();                         // cancelled, or the time is up: stop here, no other engine
      const engineFailure = !e.userFacing || e.kind === 'engine' || e.kind === 'device' || e.kind === 'timeout';
      if (engineFailure && nextEngine(name)) {
        try { if (!(await fallBack(run, name, e))) throw e; } catch (_) { run.check(); throw e; }
        continue;
      }
      // the picture gave no plottable function: a second opinion from the other engine, if there is one
      const second = await secondOpinion(run, name, source, first, opts);
      if (second) return second;
      throw e;
    }
    // a reading that looks wrong (a capital letter where a function has none: "V(x+4)" for √(x+4)):
    // ask the other engine, and keep its answer only if it looks right
    if (suspicious(r.plain)) {
      const second = await secondOpinion(run, name, source, first, opts);
      if (second && !suspicious(second.plain)) return second;
    }
    return r;
  }
}

/**
 * A capital letter in the expression: school functions almost never have one (TexTeller writes √ as "V",
 * 4 as "A"). The amplitude in "A sin x" / "A cos x" is the exception.
 */
function suspicious(plain) {
  const t = String(plain || '').replace(/\bA\s*\*?\s*(?:sin|cos|tan)\b/g, '');
  return /[A-Z]/.test(t);
}

/**
 * Reads the same picture with the next engine (only when the first one is the device's main engine,
 * never in a loop). It costs that engine's first download, so it runs only for a doubtful reading.
 * @returns {Promise<object|null>} the result, or null when it fails too
 */
async function secondOpinion(run, name, source, first, opts) {
  const other = nextEngine(name);
  if (!other || C.engines[name].secondOpinion === false) return null;
  run.check();
  try {
    await run.until(loadEngine(other));
    const r = await readOnDevice(run, other, source, first, opts);
    return { ...r, engine: C.engines[other].label, secondOpinion: true };
  } catch (e) {
    run.check();                         // cancelled, or the time is up
    console.warn(`[MathOCR] second opinion (${C.engines[other].label}) failed:`, e.details || e.message);
    return null;
  } finally {
    // its memory back at once: two models side by side can close the tab on a phone
    if (other !== mainEngine) unloadEngine(other);
  }
}

async function readOnDevice(run, engine, source, first, opts) {
  const variants = ['auto', 'strict', 'gentle'];
  let lastError = null, preview = null, totalMs = 0, fallback = null;
  for (let k = 0; k < variants.length; k++) {
    const cleaned = k === 0 ? first : clean(source, { variant: variants[k] });
    if (!cleaned.inkFound) continue;
    preview = cleaned.canvas.toDataURL('image/png');
    try {
      const result = await runModel(run, engine, cleaned.canvas);
      totalMs += result.ms || 0;
      let latex = String(result.latex || '');
      // one line (no fraction, no rows): b/d and e/c by their shape in the picture
      if (flag(engine, 'fixLetters') && !/\\d?frac|\\\\|\\begin/.test(latex)) latex = letters(cleaned.canvas, latex).latex;
      let ok = null, bad = null;
      try { ok = checkLatex(latex, opts.validate); } catch (e) {
        if (!e.userFacing) throw e;
        bad = e;                    // the whole reading is unusable, but its fraction may still be read in parts
      }
      const info = { preview, photo: cleaned.photo, variant: cleaned.variant, attempts: k + 1 };
      // a big fraction: read the numerator and the denominator again, each on its own
      const split = flag(engine, 'splitFractions') && latex.trim() ? await readFractionParts(run, engine, cleaned.canvas, latex, opts.validate) : null;
      if (split) { totalMs += split.ms; return { ...info, ...split.ok, ms: totalMs, split: true }; }
      if (bad) throw bad;
      const found = { ...ok, ...info };
      // read as a table (a fraction drawn as rows, or notebook lines): usable, but another cleaning
      // often gives a plain reading – keep this one in reserve and try the next cleaning
      if (TABLE_LIKE.test(latex) && k < variants.length - 1) { fallback = fallback || found; continue; }
      return { ...found, ms: totalMs };
    } catch (e) {
      if (!e.userFacing || e.kind) { e.preview = preview; throw e; }   // engine failure / timeout: no retry here
      lastError = e;
    }
  }
  if (fallback) return { ...fallback, ms: totalMs };
  if (lastError) lastError.preview = preview;
  throw lastError || tag(userError('לא זוהתה נוסחה בתמונה. נסו לחתוך קרוב יותר לנוסחה.'), 'ocr');
}

export const MathOCR = {
  version: VERSION, isSupported, isCached, load, recognize, cancel, setEngine, tidyParens, suggestions: lookalikeSuggestions,
  get state() { return state; },
  get engine() { const n = currentEngine(); const E = C.engines[n]; return { name: n, label: E.label, approxDownloadMB: E.approxDownloadMB }; },
  get engineChoice() { return stored(STORE_KEY) || 'auto'; },
  engines: Object.fromEntries(Object.entries(C.engines).map(([n, E]) => [n, { label: E.label, approxDownloadMB: E.approxDownloadMB }])),
  config: C,
};

// for the classic <script> in index.html
window.MathOCR = MathOCR;
window.dispatchEvent(new Event('mathocr:ready'));
