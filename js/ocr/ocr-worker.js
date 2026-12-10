// js/ocr/ocr-worker.js
// Web Worker: טוען את מנוע הזיהוי ומריץ אותו מחוץ ל-thread הראשי, כדי שהממשק והגרף לא ייתקעו.
// Runs in its own thread (module worker). It loads Transformers.js and one or more engines from
// config.js (each once), then turns a cleaned picture into LaTeX. Nothing leaves the user's device.
//
// Messages in:   { type: 'load', engine }
//                { type: 'recognize', engine, id, rgba: Uint8ClampedArray, width, height }   (the cleaned picture)
//                { type: 'unload', engine }      (frees the memory of an engine that is no longer used)
// Messages out:  { type: 'progress', engine, loaded, total, file }
//                { type: 'ready', engine, ms }   (answer to every 'load', also when already loaded)
//                { type: 'result', engine, id, latex, ms }
//                { type: 'error', engine, id?, message, details }

import { OCR_CONFIG as C } from './config.js?v=20261211a';

let T = null;                    // the Transformers.js module
const engines = new Map();       // name -> { model, processor, tokenizer, loading: Promise, loadMs, files: Map }

async function lib() {
  if (!T) {
    T = await import(C.transformersUrl);
    T.env.allowLocalModels = false;      // static site: never look for /models/... on our own server
    T.env.useBrowserCache = true;        // keep the files in the Cache API
  }
  return T;
}

function progressReporter(name, slot) {
  let lastPost = 0;
  return (p) => {
    if (!p || !p.file) return;
    if (p.status === 'progress' && p.total) slot.files.set(p.file, { loaded: p.loaded || 0, total: p.total });
    else if (p.status === 'done') { const f = slot.files.get(p.file); if (f) f.loaded = f.total; }
    else return;
    // at most ~8 updates a second (the download sends hundreds of events)
    const now = performance.now();
    if (p.status === 'progress' && now - lastPost < 120) return;
    lastPost = now;
    let loaded = 0, total = 0;
    for (const f of slot.files.values()) { loaded += f.loaded; total += f.total; }
    self.postMessage({ type: 'progress', engine: name, loaded, total, file: p.file });
  };
}

async function load(name) {
  const E = C.engines[name];
  if (!E) throw new Error(`unknown engine ${name}`);
  let slot = engines.get(name);
  if (slot && slot.model) return slot;
  if (!slot) { slot = { files: new Map(), loading: null, loadMs: 0 }; engines.set(name, slot); }
  if (!slot.loading) {
    slot.loading = (async () => {
      const t0 = performance.now();
      const L = await lib();
      const opts = { revision: E.modelRevision };
      const [model, tokenizer, processor] = await Promise.all([
        L.VisionEncoderDecoderModel.from_pretrained(E.modelId, {
          ...opts, subfolder: E.modelSubfolder, dtype: E.dtype, device: C.device,
          progress_callback: progressReporter(name, slot),
        }),
        L.AutoTokenizer.from_pretrained(E.modelId, opts),
        E.input === 'processor' ? L.AutoProcessor.from_pretrained(E.modelId, opts) : Promise.resolve(null),
      ]);
      Object.assign(slot, { model, tokenizer, processor, loadMs: Math.round(performance.now() - t0) });
      return slot;
    })().catch((err) => {
      engines.delete(name);                 // allow a new try (e.g. the network came back)
      throw err;
    });
  }
  return slot.loading;
}

/**
 * TexTeller's own preprocessing (texteller/utils/image.py), on the RGBA picture:
 * trim the border that has the corners' colour, gray, resize so the longest side is 448 (the shortest at
 * most 447), normalize with the training mean/std and pad right/bottom with 0 to 448×448.
 */
async function textellerInput(rgba, width, height) {
  const N = 448, MEAN = 0.9545467, STD = 0.15394445;
  const at = (x, y) => 4 * (y * width + x);
  const corners = [at(0, 0), at(width - 1, 0), at(0, height - 1), at(width - 1, height - 1)]
    .map(i => `${rgba[i]},${rgba[i + 1]},${rgba[i + 2]}`);
  const count = {};
  for (const c of corners) count[c] = (count[c] || 0) + 1;
  const bg = Object.entries(count).sort((a, b) => b[1] - a[1])[0][0].split(',').map(Number);
  let x0 = width, y0 = height, x1 = -1, y1 = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = at(x, y);
      const d = 0.299 * Math.abs(rgba[i] - bg[0]) + 0.587 * Math.abs(rgba[i + 1] - bg[1]) + 0.114 * Math.abs(rgba[i + 2] - bg[2]);
      if (d > 15) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
  }
  let im = new T.RawImage(rgba, width, height, 4);
  if (x1 >= 0) im = await im.crop([x0, y0, x1, y1]);
  im = im.grayscale();
  const s = Math.min((N - 1) / Math.min(im.width, im.height), N / Math.max(im.width, im.height));
  const w = Math.max(1, Math.min(N, Math.round(im.width * s))), h = Math.max(1, Math.min(N, Math.round(im.height * s)));
  im = await im.resize(w, h, { resample: 3 });
  const ch = im.channels || 1;
  const arr = new Float32Array(N * N);                       // 0 after normalization = TexTeller's padding
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) arr[y * N + x] = (im.data[(y * w + x) * ch] / 255 - MEAN) / STD;
  return new T.Tensor('float32', arr, [1, 1, N, N]);
}

async function recognize(name, id, rgba, width, height) {
  const E = C.engines[name];
  const slot = await load(name);
  if (!(rgba instanceof Uint8ClampedArray) || rgba.length !== width * height * 4) throw new Error('bad input picture');

  let inputs;
  if (E.input === 'texteller') inputs = await textellerInput(rgba, width, height);
  else inputs = (await slot.processor(new T.RawImage(rgba, width, height, 4))).pixel_values;

  const t0 = performance.now();
  const gen = { inputs, max_new_tokens: C.maxNewTokens };
  if (E.decoderStartTokenId != null) gen.decoder_start_token_id = E.decoderStartTokenId;
  const ids = await slot.model.generate(gen);
  const latex = slot.tokenizer.batch_decode(ids, { skip_special_tokens: true })[0] || '';
  self.postMessage({ type: 'result', engine: name, id, latex, ms: Math.round(performance.now() - t0) });
}

async function unload(name) {
  const slot = engines.get(name);
  engines.delete(name);
  try { if (slot && slot.model && slot.model.dispose) await slot.model.dispose(); } catch (_) { /* already gone */ }
}

self.addEventListener('message', async (e) => {
  const msg = e.data || {};
  try {
    if (msg.type === 'load') { const s = await load(msg.engine); self.postMessage({ type: 'ready', engine: msg.engine, ms: s.loadMs }); }
    else if (msg.type === 'recognize') await recognize(msg.engine, msg.id, msg.rgba, msg.width, msg.height);
    else if (msg.type === 'unload') await unload(msg.engine);
  } catch (err) {
    self.postMessage({
      type: 'error', engine: msg.engine, id: msg.id,
      message: (err && err.message) || String(err),
      details: (err && err.stack ? String(err.stack).split('\n').slice(0, 3).join(' | ') : ''),
    });
  }
});
