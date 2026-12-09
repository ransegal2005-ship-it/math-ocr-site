// js/ocr/config.js
// הגדרות מנוע ה-OCR המקומי – המקום היחיד שצריך לשנות כדי להחליף גרסה או מודל.
// Settings of the local math-OCR engine. Every version here is pinned, so the live site
// never changes by itself when a library or the model is updated upstream.

export const OCR_CONFIG = Object.freeze({
  // Transformers.js – the full bundled build (onnxruntime included), served by jsDelivr.
  // Use "transformers.min.js", not "transformers.web.min.js": the "web" build has bare imports
  // ("onnxruntime-web/webgpu") that a browser cannot resolve without a bundler.
  transformersUrl: 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js',

  // Pix2Text MFR 1.5 (TrOCR: DeiT encoder + TrOCR decoder), printed AND handwritten formulas -> LaTeX.
  // License: MIT (commercial use allowed; keep the copyright notice – see README.md).
  //   Original model:  https://huggingface.co/breezedeus/pix2text-mfr-1.5
  //   This ONNX export (same weights, decoder merged with a KV cache, the layout Transformers.js loads):
  //                    https://huggingface.co/strangelab/pix2text-mfr-1.5-onnx-cache
  // Download: encoder 87.5MB + decoder 32.2MB ≈ 120MB (fp32, the only precision in the repository).
  modelId: 'strangelab/pix2text-mfr-1.5-onnx-cache',
  modelRevision: 'e5ab741795ec843da9e8e9996125f2a715e655d8',   // pinned commit (2026-12-08)
  modelSubfolder: '',           // the .onnx files sit at the root of this repository, not in onnx/
  modelFiles: ['encoder_model.onnx', 'decoder_model_merged.onnx'],
  approxDownloadMB: 120,
  dtype: 'fp32',
  device: 'wasm',               // WebAssembly runs on every modern browser, phones included

  // Files are downloaded from the Hugging Face CDN and kept in the browser's Cache API
  // (cache name "transformers-cache"), so from the second visit nothing is downloaded.
  cacheName: 'transformers-cache',

  maxNewTokens: 160,            // longest LaTeX answer (a school function is far shorter)
  inferenceTimeoutMs: 90_000,   // one recognition (slow phones need many seconds)
});
