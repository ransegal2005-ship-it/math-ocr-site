// js/ocr/ocr-worker.js
// Web Worker: טוען את המודל ומריץ את הזיהוי מחוץ ל-thread הראשי, כדי שהממשק והגרף לא ייתקעו.
// Runs in its own thread (module worker). It loads Transformers.js + Pix2Text MFR once,
// then turns a cleaned picture into LaTeX. Nothing leaves the user's device.
//
// Messages in:   { type: 'load' }
//                { type: 'recognize', id, rgba: Uint8ClampedArray, width, height }   (the cleaned picture)
// Messages out:  { type: 'progress', loaded, total, file }
//                { type: 'ready', ms }        (answer to every 'load', also when already loaded)
//                { type: 'result', id, latex, ms }
//                { type: 'error', id?, message, details }

import { OCR_CONFIG as C } from './config.js';

let T = null;            // the Transformers.js module
let model = null;
let processor = null;    // resizes to 384×384 and normalizes, exactly as in training
let tokenizer = null;
let loading = null;      // Promise while loading – a second 'load' waits for the same one
let loadMs = 0;

const files = new Map(); // file -> { loaded, total } for one overall progress bar
let lastPost = 0;

function reportProgress(p) {
  if (!p || !p.file) return;
  if (p.status === 'progress' && p.total) {
    files.set(p.file, { loaded: p.loaded || 0, total: p.total });
  } else if (p.status === 'done') {
    const f = files.get(p.file);
    if (f) f.loaded = f.total;
  } else return;
  // at most ~8 updates a second (the download sends hundreds of events)
  const now = performance.now();
  if (p.status === 'progress' && now - lastPost < 120) return;
  lastPost = now;
  let loaded = 0, total = 0;
  for (const f of files.values()) { loaded += f.loaded; total += f.total; }
  self.postMessage({ type: 'progress', loaded, total, file: p.file });
}

async function load() {
  if (model && processor && tokenizer) return;
  if (!loading) {
    loading = (async () => {
      const t0 = performance.now();
      T = await import(C.transformersUrl);
      T.env.allowLocalModels = false;      // static site: never look for /models/... on our own server
      T.env.useBrowserCache = true;        // keep the files in the Cache API
      const opts = { revision: C.modelRevision };
      [model, processor, tokenizer] = await Promise.all([
        T.VisionEncoderDecoderModel.from_pretrained(C.modelId, {
          ...opts, subfolder: C.modelSubfolder, dtype: C.dtype, device: C.device, progress_callback: reportProgress,
        }),
        T.AutoProcessor.from_pretrained(C.modelId, opts),
        T.AutoTokenizer.from_pretrained(C.modelId, opts),
      ]);
      loadMs = Math.round(performance.now() - t0);
    })().catch((err) => {
      loading = null;                       // allow a new try (e.g. the network came back)
      model = processor = tokenizer = null;
      throw err;
    });
  }
  return loading;
}

async function recognize(id, rgba, width, height) {
  await load();
  if (!(rgba instanceof Uint8ClampedArray) || rgba.length !== width * height * 4) throw new Error('bad input picture');
  const image = new T.RawImage(rgba, width, height, 4);
  const { pixel_values } = await processor(image);

  const t0 = performance.now();
  const ids = await model.generate({ inputs: pixel_values, max_new_tokens: C.maxNewTokens });
  const latex = tokenizer.batch_decode(ids, { skip_special_tokens: true })[0] || '';
  self.postMessage({ type: 'result', id, latex, ms: Math.round(performance.now() - t0) });
}

self.addEventListener('message', async (e) => {
  const msg = e.data || {};
  try {
    if (msg.type === 'load') { await load(); self.postMessage({ type: 'ready', ms: loadMs }); }
    else if (msg.type === 'recognize') await recognize(msg.id, msg.rgba, msg.width, msg.height);
  } catch (err) {
    self.postMessage({
      type: 'error', id: msg.id,
      message: (err && err.message) || String(err),
      details: (err && err.stack ? String(err.stack).split('\n').slice(0, 3).join(' | ') : ''),
    });
  }
});
