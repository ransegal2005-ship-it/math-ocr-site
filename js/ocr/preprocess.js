// js/ocr/preprocess.js
// ניקוי צילום טלפון לפני הזיהוי: הסרת צללים, נייר אפור ללבן, דיו חד, הסרת קווי מחברת ולכלוכים, חיתוך.
// Phone photo -> clean, sharp black ink on white, cropped around the formula. Canvas + typed arrays only.
//
//   1. scale down (longest side ≤ 1200px) and convert to gray
//   2. blackboard / dark screenshot -> invert, so ink is always dark
//   3. shadow removal: estimate the paper's brightness at every point (a coarse "max + blur" of the
//      picture) and divide by it. A shadowed corner and a bright corner both become white paper.
//   4. sharpen to black-and-white: Otsu threshold on the flattened picture, with a narrow soft edge
//      so strokes stay smooth. A picture that is already clean (a screenshot, a scan) keeps its
//      gray levels: there, hard black-and-white made the model slightly worse in our tests.
//   5. remove printed notebook lines (squares / ruled lines) that cross most of the picture
//   6. remove specks (paper grain, dust) that are much smaller than a pen stroke
//   7. crop to the ink with a white margin
// The result is a normal <canvas> that the model's own image processor takes as input.

const MAX_SIDE = 1200;
const MARGIN = 0.08;          // white margin around the ink, as a part of the ink's height

function makeCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

function percentileOf(hist, n, fraction) {
  const target = n * fraction;
  let acc = 0;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= target) return v; }
  return 255;
}

// Otsu: the gray level that best separates two groups (ink and paper)
function otsu(hist, n) {
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = -1, cut = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = n - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; cut = t; }
  }
  return cut;
}

// 3. the paper's brightness everywhere: max filter on a small copy (removes the ink), then blur, then scale up
function paperBrightness(gray, w, h) {
  const k = Math.max(1, Math.round(Math.max(w, h) / 96));       // ~96px wide small copy
  const sw = Math.max(1, Math.ceil(w / k)), sh = Math.max(1, Math.ceil(h / k));
  let small = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {      // brightest pixel of each k×k block
    let m = 0;
    for (let yy = y * k; yy < Math.min(h, (y + 1) * k); yy++) for (let xx = x * k; xx < Math.min(w, (x + 1) * k); xx++) {
      const v = gray[yy * w + xx]; if (v > m) m = v;
    }
    small[y * sw + x] = m;
  }
  const pass = (src, op, r) => {                                  // separable max / mean filter of radius r
    const tmp = new Float32Array(src.length), out = new Float32Array(src.length);
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      let a = 0, c = 0;
      for (let d = -r; d <= r; d++) { const xx = Math.min(sw - 1, Math.max(0, x + d)); const v = src[y * sw + xx]; if (op === 'max') { if (v > a) a = v; } else { a += v; c++; } }
      tmp[y * sw + x] = op === 'max' ? a : a / c;
    }
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      let a = 0, c = 0;
      for (let d = -r; d <= r; d++) { const yy = Math.min(sh - 1, Math.max(0, y + d)); const v = tmp[yy * sw + x]; if (op === 'max') { if (v > a) a = v; } else { a += v; c++; } }
      out[y * sw + x] = op === 'max' ? a : a / c;
    }
    return out;
  };
  small = pass(small, 'max', 2);           // closes thick strokes
  small = pass(small, 'mean', 3);          // smooth light falloff
  // bilinear scale up
  const bg = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const fy = Math.min(sh - 1, Math.max(0, (y + 0.5) / k - 0.5)), y0 = Math.floor(fy), y1 = Math.min(sh - 1, y0 + 1), ty = fy - y0;
    for (let x = 0; x < w; x++) {
      const fx = Math.min(sw - 1, Math.max(0, (x + 0.5) / k - 0.5)), x0 = Math.floor(fx), x1 = Math.min(sw - 1, x0 + 1), tx = fx - x0;
      const a = small[y0 * sw + x0] * (1 - tx) + small[y0 * sw + x1] * tx;
      const b = small[y1 * sw + x0] * (1 - tx) + small[y1 * sw + x1] * tx;
      bg[y * w + x] = a * (1 - ty) + b * ty;
    }
  }
  return bg;
}

// 5. long straight runs of ink (notebook lines) -> removed
function removeLongLines(mask, w, h) {
  const minH = Math.round(w * 0.6), minV = Math.round(h * 0.6);
  const kill = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let start = -1;
    for (let x = 0; x <= w; x++) {
      const on = x < w && mask[y * w + x];
      if (on && start < 0) start = x;
      if (!on && start >= 0) { if (x - start >= minH) for (let i = start; i < x; i++) kill[y * w + i] = 1; start = -1; }
    }
  }
  for (let x = 0; x < w; x++) {
    let start = -1;
    for (let y = 0; y <= h; y++) {
      const on = y < h && mask[y * w + x];
      if (on && start < 0) start = y;
      if (!on && start >= 0) { if (y - start >= minV) for (let i = start; i < y; i++) kill[i * w + x] = 1; start = -1; }
    }
  }
  for (let i = 0; i < kill.length; i++) if (kill[i]) mask[i] = 0;
}

// 6. connected groups of ink smaller than minSize pixels AND narrower than maxSide -> paper
function removeSpecks(mask, w, h, minSize, maxSide) {
  const seen = new Uint8Array(w * h), stack = new Int32Array(w * h);
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || seen[s]) continue;
    let top = 0, count = 0; const group = [];
    let gx0 = w, gx1 = 0, gy0 = h, gy1 = 0;
    stack[top++] = s; seen[s] = 1;
    while (top) {
      const p = stack[--top]; group.push(p); count++;
      const x = p % w, y = (p - x) / w;
      if (x < gx0) gx0 = x; if (x > gx1) gx1 = x; if (y < gy0) gy0 = y; if (y > gy1) gy1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (mask[q] && !seen[q]) { seen[q] = 1; stack[top++] = q; }
      }
    }
    const side = Math.max(gx1 - gx0, gy1 - gy0) + 1;
    if (count < minSize && side <= maxSide) for (const p of group) mask[p] = 0;
  }
}

// fallback: the flattened gray picture as it is (no threshold, no crop)
function gentle(flat, w, h, photo) {
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) { const v = flat[i]; img.data[4 * i] = img.data[4 * i + 1] = img.data[4 * i + 2] = v; img.data[4 * i + 3] = 255; }
  ctx.putImageData(img, 0, 0);
  return { canvas: c, inkFound: true, photo, gentle: true };
}

/**
 * @param {HTMLCanvasElement|ImageBitmap|HTMLImageElement} source  the picture (already cropped by the user)
 * @param {{ binarize?: boolean }} [opts]  binarize: true / false forces the mode; left out = automatic
 *        (black-and-white for camera photos, gray levels kept for clean screenshots and scans)
 * @returns {{ canvas: HTMLCanvasElement, inkFound: boolean, photo: boolean }}  white background, dark ink
 */
export function cleanPhoto(source, opts = {}) {
  const W0 = source.width || source.naturalWidth, H0 = source.height || source.naturalHeight;
  if (!W0 || !H0) throw new Error('התמונה ריקה');

  // 1. scale + gray
  const s = Math.min(1, MAX_SIDE / Math.max(W0, H0));
  const w = Math.max(1, Math.round(W0 * s)), h = Math.max(1, Math.round(H0 * s)), n = w * h;
  const base = makeCanvas(w, h);
  const bctx = base.getContext('2d', { willReadFrequently: true });
  bctx.fillStyle = '#fff'; bctx.fillRect(0, 0, w, h);
  bctx.imageSmoothingQuality = 'high';
  bctx.drawImage(source, 0, 0, w, h);
  const img = bctx.getImageData(0, 0, w, h), d = img.data;
  const gray = new Float32Array(n), hist = new Uint32Array(256);
  for (let i = 0; i < n; i++) {
    const v = 0.299 * d[4 * i] + 0.587 * d[4 * i + 1] + 0.114 * d[4 * i + 2];
    gray[i] = v; hist[v | 0]++;
  }

  // 2. dark background -> invert (the paper is most of the picture)
  const lo = percentileOf(hist, n, 0.02), hi = percentileOf(hist, n, 0.98), median = percentileOf(hist, n, 0.5);
  if (median < (lo + hi) / 2) for (let i = 0; i < n; i++) gray[i] = 255 - gray[i];

  // 3. divide by the paper's brightness: shadows and grey paper -> white
  const bg = paperBrightness(gray, w, h);

  // a camera photo has uneven light or grey paper; a screenshot / scan has even, white paper
  let bgMin = 255, bgMax = 0;
  for (let i = 0; i < n; i += 7) { const v = bg[i]; if (v < bgMin) bgMin = v; if (v > bgMax) bgMax = v; }
  const photo = bgMax - bgMin > 18 || bgMin < 225;
  const binarize = opts.binarize === undefined ? photo : !!opts.binarize;
  const flat = new Uint8ClampedArray(n);
  const fh = new Uint32Array(256);
  for (let i = 0; i < n; i++) {
    const v = Math.min(255, (gray[i] / Math.max(1, bg[i])) * 255);
    flat[i] = v; fh[flat[i]]++;
  }

  // 4. black-and-white with a soft edge
  let t = otsu(fh, n);
  t = Math.min(t, 235);                               // almost-empty paper: keep only clearly dark ink
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) mask[i] = flat[i] < t ? 1 : 0;

  // pen stroke width = the most common length of a horizontal run of ink
  const runs = new Uint32Array(64);
  let inkPx = 0;
  for (let y = 0; y < h; y++) {
    let run = 0;
    for (let x = 0; x <= w; x++) {
      if (x < w && mask[y * w + x]) { run++; inkPx++; }
      else if (run) { runs[Math.min(63, run)]++; run = 0; }
    }
  }
  let stroke = 2;
  for (let r = 1, best = 0; r < 63; r++) if (runs[r] > best) { best = runs[r]; stroke = r; }

  // safety net: "ink" everywhere means the light estimate failed (very uneven light, a busy
  // background). Then the picture only gets the gentle treatment: gray, flattened, no cutting.
  if (inkPx > n * 0.3) return gentle(flat, w, h, photo);

  // 5 + 6. notebook lines and specks (only dust far smaller than a pen dot; "−", "=" and "·" stay)
  removeLongLines(mask, w, h);
  removeSpecks(mask, w, h, Math.max(3, Math.round(stroke * stroke * 0.6)), Math.max(2, stroke));

  // 7. bounding box of what is left
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) return { canvas: base, inkFound: false, photo };

  // paint: ink pixels keep a soft edge from the flattened picture, everything else is white
  const soft = Math.max(8, Math.min(40, (255 - t) * 0.5));
  for (let i = 0; i < n; i++) {
    let v;
    if (!mask[i]) {
      v = 255;                                        // paper, notebook lines, specks -> white
    } else if (binarize) {
      v = Math.max(0, Math.min(255, ((flat[i] - (t - soft)) / soft) * 128));   // core of the stroke -> black
    } else v = flat[i];
    d[4 * i] = d[4 * i + 1] = d[4 * i + 2] = v; d[4 * i + 3] = 255;
  }
  bctx.putImageData(img, 0, 0);

  const pad = Math.round(Math.max(8, (y1 - y0 + 1) * MARGIN));
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  const out = makeCanvas(cw + 2 * pad, ch + 2 * pad);
  const octx = out.getContext('2d');
  octx.fillStyle = '#fff'; octx.fillRect(0, 0, out.width, out.height);
  octx.drawImage(base, x0, y0, cw, ch, pad, pad, cw, ch);
  return { canvas: out, inkFound: true, photo };
}
