// js/ocr/config.js
// הגדרות מנועי הזיהוי – המקום היחיד שצריך לשנות כדי להחליף מנוע, גרסה או מודל.
// Settings of the math-OCR engines. Every version here is pinned, so the live site never changes
// by itself when a library or a model is updated upstream.
//
// How engines are chosen (math-ocr.js):
//   1. engineOrder[0] is tried first. If it cannot load on this device (no memory, no network, old
//      browser) the next one is used, and the choice is remembered on the device.
//   2. A recognition that fails inside an engine (not "the picture is unclear") is tried once more
//      with the next engine, so the teacher always gets an answer.
//   3. remote: an optional cloud recognizer (e.g. Mathpix behind your own small proxy). Off while
//      remote.url is empty. When on, it is tried first with a short timeout and one retry, and every
//      failure falls back to the local engines. Switching to a paid service later = filling in remote.

export const OCR_CONFIG = Object.freeze({
  // Transformers.js – the full bundled build (onnxruntime included), served by jsDelivr.
  // Use "transformers.min.js", not "transformers.web.min.js": the "web" build has bare imports
  // ("onnxruntime-web/webgpu") that a browser cannot resolve without a bundler.
  transformersUrl: 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js',

  // Files are downloaded from the Hugging Face CDN and kept in the browser's Cache API
  // (cache name "transformers-cache"), so from the second visit nothing is downloaded.
  cacheName: 'transformers-cache',

  engineOrder: ['texteller', 'pix2text'],

  engines: {
    // TexTeller 3 (ViT encoder + TrOCR decoder, 298M parameters), trained on 80M formulas incl. handwriting.
    // License: Apache-2.0 (commercial use allowed).
    //   Original model:  https://huggingface.co/OleehyO/TexTeller   (https://github.com/OleehyO/TexTeller)
    //   This ONNX export (same weights, quantized variants):  https://huggingface.co/onnx-community/TexTeller3-ONNX
    // uint8 = 8-bit weights: as accurate as the full model on our test photos, a quarter of its size.
    // (int8 is NOT the same: it breaks the decoder. Do not switch to it.)
    texteller: {
      label: 'TexTeller',
      modelId: 'onnx-community/TexTeller3-ONNX',
      modelRevision: 'ed90c6164810242882ca90863bb85697a76f4841',   // pinned commit (2026-12-10)
      modelSubfolder: 'onnx',
      modelFiles: ['encoder_model_uint8.onnx', 'decoder_model_merged_uint8.onnx'],
      dtype: 'uint8',
      approxDownloadMB: 320,
      input: 'texteller',          // gray, white border trimmed, longest side 448, padded (TexTeller's own preprocessing)
      decoderStartTokenId: 0,      // the model starts from <s>; the config's 2 (</s>) makes it write garbage
      splitFractions: false,       // reads big fractions whole; the numerator/denominator re-read is not needed
      fixLetters: false,           // b/d and e/c by shape: tuned for Pix2Text's mistakes, TexTeller rarely makes them
    },

    // Pix2Text MFR 1.5 (TrOCR: DeiT encoder + TrOCR decoder), printed AND handwritten formulas -> LaTeX.
    // License: MIT (commercial use allowed; keep the copyright notice – see README.md).
    //   Original model:  https://huggingface.co/breezedeus/pix2text-mfr-1.5
    //   This ONNX export (same weights, decoder merged with a KV cache, the layout Transformers.js loads):
    //                    https://huggingface.co/strangelab/pix2text-mfr-1.5-onnx-cache
    // The light engine: a third of the download, used when TexTeller cannot run on the device.
    pix2text: {
      label: 'Pix2Text',
      modelId: 'strangelab/pix2text-mfr-1.5-onnx-cache',
      modelRevision: 'e5ab741795ec843da9e8e9996125f2a715e655d8',   // pinned commit (2026-12-08)
      modelSubfolder: '',          // the .onnx files sit at the root of this repository, not in onnx/
      modelFiles: ['encoder_model.onnx', 'decoder_model_merged.onnx'],
      dtype: 'fp32',               // the only precision in the repository
      approxDownloadMB: 120,
      input: 'processor',          // the model's own processor: 384×384, normalized as in training
      decoderStartTokenId: null,   // from the model's config
      splitFractions: true,        // it tends to copy the numerator into the denominator
      fixLetters: true,
    },
  },

  device: 'wasm',               // WebAssembly runs on every modern browser, phones included
  maxNewTokens: 160,            // longest LaTeX answer (a school function is far shorter)
  inferenceTimeoutMs: 90_000,   // one pass of the model over one picture (slow phones need many seconds)
  totalTimeoutMs: 90_000,       // a whole recognition: every cleaning, fraction re-read and second opinion together

  // Optional cloud recognizer. Empty url = off (the default: nothing leaves the device).
  // The endpoint gets POST { image: "data:image/png;base64,..." } and answers { latex: "..." }.
  // Never put an API key here: this file is public. Keep the key in the proxy (see README.md).
  remote: {
    url: '',
    label: 'שירות ענן',
    timeoutMs: 8_000,
    retries: 1,
  },
});
