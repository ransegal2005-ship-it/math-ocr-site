// js/ocr/preprocess.js
// ניקוי צילום טלפון לפני הזיהוי: הסרת צללים, נייר אפור ללבן, הסרת משבצות וקווי מחברת, דיו חד, חיתוך.
// Phone photo -> clean dark ink on white, cropped around the formula. Canvas + typed arrays only.
//
//   1. scale down (longest side ≤ 1200px), gray
//   2. blackboard / dark screenshot -> invert, so ink is always dark
//   3. shadow removal: estimate the paper's brightness everywhere (coarse "max + blur") and divide by it
//   4. ink mask: Otsu threshold on the flattened picture
//   5. notebook squares / ruled lines: find straight lines that cross most of the picture – also slightly
//      tilted ones (a hand-held phone is never perfectly straight) and broken ones (faint print, JPEG).
//      If the lines are lighter than the pen (the usual case) only the darker pen ink is kept;
//      otherwise the lines are erased from the mask.
//   6. remove specks far smaller than a pen dot ("−", "=", "·" stay)
//   7. crop to the ink with a white margin; black-and-white for photos, gray levels for clean screenshots
//
// Variants (for a second try when the model returns garbage such as a table):
//   'auto'    the steps above
//   'strict'  keeps only the darker half of the ink (faint lines, smudges and shadows of letters go)
//   'gentle'  only steps 1–3: flattened gray picture, no threshold, no crop

const MAX_SIDE = 1200;
const MARGIN = 0.08;            // white margin around the ink, as a part of the ink's height
const LINE_SPAN = 0.6;          // a notebook line covers at least this part of the picture's width / height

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
function otsu(hist) {
  let n = 0, sum = 0;
  for (let i = 0; i < 256; i++) { n += hist[i]; sum += i * hist[i]; }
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

function medianOf(values) {
  if (!values.length) return 255;
  const hist = new Uint32Array(256);
  for (const v of values) hist[v]++;
  return percentileOf(hist, values.length, 0.5);
}

// 3. the paper's brightness everywhere: max filter on a small copy (removes the ink), then blur, then scale up
function paperBrightness(gray, w, h) {
  const k = Math.max(1, Math.round(Math.max(w, h) / 96));       // ~96px wide small copy
  const sw = Math.max(1, Math.ceil(w / k)), sh = Math.max(1, Math.ceil(h / k));
  let small = new Float32Array(sw * sh);
  for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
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
      for (let d = -r; d <= r; d++) { const v = src[y * sw + Math.min(sw - 1, Math.max(0, x + d))]; if (op === 'max') { if (v > a) a = v; } else { a += v; c++; } }
      tmp[y * sw + x] = op === 'max' ? a : a / c;
    }
    for (let y = 0; y < sh; y++) for (let x = 0; x < sw; x++) {
      let a = 0, c = 0;
      for (let d = -r; d <= r; d++) { const v = tmp[Math.min(sh - 1, Math.max(0, y + d)) * sw + x]; if (op === 'max') { if (v > a) a = v; } else { a += v; c++; } }
      out[y * sw + x] = op === 'max' ? a : a / c;
    }
    return out;
  };
  small = pass(small, 'max', 2);           // closes thick strokes
  small = pass(small, 'mean', 3);          // smooth light falloff
  const bg = new Float32Array(w * h);      // bilinear scale up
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

/**
 * 5. Straight lines in the mask that cross most of the picture – slightly tilted (a hand-held phone is
 * never straight) and broken (faint print, JPEG) ones too.
 * For every slope from −8% to +8% the ink is projected onto 2px-wide bands along that slope; a band
 * whose ink covers most of the picture's width is a line. The slope where the lines are sharpest wins
 * (at a wrong slope one line smears over several bands, each covering less).
 * Returns { lines: [{ horizontal, slope, start }], families: { h, v } } – families = number of lines.
 */
function findLines(mask, w, h) {
  const lines = [];
  const families = { h: 0, v: 0 };
  for (const horizontal of [true, false]) {
    const len = horizontal ? w : h, across = horizontal ? h : w;
    const need = Math.round(len * LINE_SPAN);
    let best = null;
    for (let k = -20; k <= 20; k++) {
      const s = k * 0.004;
      const off = Math.ceil(Math.abs(s) * len) + 2;
      const bins = Math.ceil((across + 2 * off) / 2);
      const cover = new Uint16Array(bins), last = new Int32Array(bins).fill(-1);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        if (!mask[y * w + x]) continue;
        const u = horizontal ? x : y, v = horizontal ? y : x;
        const b = Math.floor((v - s * u + off) / 2);
        if (b < 0 || b >= bins) continue;
        if (last[b] !== u) { last[b] = u; cover[b]++; }     // count every position along the line once
      }
      const found = [];
      let score = 0;
      for (let b = 0; b < bins; b++) {
        if (cover[b] >= need && (b === 0 || cover[b] >= cover[b - 1]) && (b === bins - 1 || cover[b] > cover[b + 1])) {
          found.push(b);
          score += cover[b] * cover[b];      // a line seen at the right slope falls in one band: high cover
        }
      }
      if (!best || score > best.score) best = { s, off, found, score };
    }
    if (!best || !best.found.length) continue;
    families[horizontal ? 'h' : 'v'] = best.found.length;
    for (const b of best.found) lines.push({ horizontal, slope: best.s, start: b * 2 + 1 - best.off });
  }
  return { lines, families };
}

// pixels that lie on the found lines: the line ±r px, for its slope ±0.002 (the slope steps are 0.004)
function linePixels(mask, w, h, lines, r = 2) {
  const on = new Uint8Array(w * h);
  for (const L of lines) {
    const len = L.horizontal ? w : h, across = L.horizontal ? h : w;
    for (let u = 0; u < len; u++) {
      const mid = L.slope * u, spread = 0.002 * Math.abs(u - len / 2);
      const c0 = L.start + mid - spread, c1 = L.start + mid + spread;
      for (let v = Math.floor(Math.min(c0, c1) - r); v <= Math.ceil(Math.max(c0, c1) + r); v++) {
        if (v < 0 || v >= across) continue;
        on[L.horizontal ? v * w + u : u * w + v] = 1;
      }
    }
  }
  return on;
}

// 6. connected groups of ink smaller than minSize pixels AND not wider/taller than maxSide -> paper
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

// small groups of ink that lie (almost) entirely along a removed line are pieces of that line
function removeLineLeftovers(mask, w, h, near, thinOnly = false) {
  const stroke = strokeWidth(mask, w, h);
  const limit = thinOnly ? Math.max(12, stroke * stroke * 2) : Math.max(40, stroke * stroke * 6);
  const seen = new Uint8Array(w * h), stack = new Int32Array(w * h);
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || seen[s]) continue;
    let top = 0; const group = []; let onLine = 0;
    stack[top++] = s; seen[s] = 1;
    while (top) {
      const p = stack[--top]; group.push(p); if (near[p]) onLine++;
      const x = p % w, y = (p - x) / w;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (mask[q] && !seen[q]) { seen[q] = 1; stack[top++] = q; }
      }
    }
    if (group.length < limit && onLine >= group.length * 0.9) for (const p of group) mask[p] = 0;
  }
}

// number of separate ink pieces smaller than `small` pixels (many = grid crossings left behind)
function countSmallPieces(mask, w, h, small) {
  const seen = new Uint8Array(w * h), stack = new Int32Array(w * h);
  let pieces = 0;
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || seen[s]) continue;
    let top = 0, count = 0;
    stack[top++] = s; seen[s] = 1;
    while (top) {
      const p = stack[--top]; count++;
      const x = p % w, y = (p - x) / w;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (mask[q] && !seen[q]) { seen[q] = 1; stack[top++] = q; }
      }
    }
    if (count < small) pieces++;
  }
  return pieces;
}

function strokeWidth(mask, w, h) {          // the most common length of a horizontal run of ink
  const runs = new Uint32Array(64);
  for (let y = 0; y < h; y++) {
    let run = 0;
    for (let x = 0; x <= w; x++) {
      if (x < w && mask[y * w + x]) run++;
      else if (run) { runs[Math.min(63, run)]++; run = 0; }
    }
  }
  let stroke = 2;
  for (let r = 1, best = 0; r < 63; r++) if (runs[r] > best) { best = runs[r]; stroke = r; }
  return stroke;
}

function grayCanvas(values, w, h) {
  const c = makeCanvas(w, h);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) { const v = values[i]; img.data[4 * i] = img.data[4 * i + 1] = img.data[4 * i + 2] = v; img.data[4 * i + 3] = 255; }
  ctx.putImageData(img, 0, 0);
  return c;
}

/**
 * @param {HTMLCanvasElement|ImageBitmap|HTMLImageElement} source  the picture (already cropped by the user)
 * @param {{ variant?: 'auto'|'strict'|'gentle', binarize?: boolean }} [opts]
 *        binarize: true / false forces the mode; left out = black-and-white for camera photos,
 *        gray levels kept for clean screenshots and scans
 * @returns {{ canvas: HTMLCanvasElement, inkFound: boolean, photo: boolean, grid: boolean, variant: string }}
 */
export function cleanPhoto(source, opts = {}) {
  const variant = opts.variant || 'auto';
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
  let bgMin = 255, bgMax = 0;
  for (let i = 0; i < n; i += 7) { const v = bg[i]; if (v < bgMin) bgMin = v; if (v > bgMax) bgMax = v; }
  const photo = bgMax - bgMin > 18 || bgMin < 225;   // uneven light or grey paper = camera photo
  const flat = new Uint8ClampedArray(n), fh = new Uint32Array(256);
  for (let i = 0; i < n; i++) { flat[i] = Math.min(255, (gray[i] / Math.max(1, bg[i])) * 255); fh[flat[i]]++; }

  if (variant === 'gentle') return { canvas: grayCanvas(flat, w, h), inkFound: true, photo, grid: false, variant };

  // 4. ink mask
  const t = Math.min(otsu(fh), 235);
  let cut = t;
  let mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) mask[i] = flat[i] < cut ? 1 : 0;

  // 5. notebook lines
  const { lines, families } = findLines(mask, w, h);
  const grid = families.h >= 3 || families.v >= 3;
  if (lines.length && (grid || variant === 'strict')) {
    let light = false;
    const onLine = linePixels(mask, w, h, lines);
    const lineVals = [], penVals = [];
    for (let i = 0; i < n; i++) if (mask[i]) (onLine[i] ? lineVals : penVals).push(flat[i]);
    const lineLevel = medianOf(lineVals), penLevel = medianOf(penVals);
    if (penVals.length && penLevel < lineLevel - 20) {
      // printed lines are lighter than the pen: keep only ink darker than the middle between them,
      // and on the lines themselves only ink as dark as the pen (dark spots of a line are not pen)
      cut = Math.round((penLevel + lineLevel) / 2);
      const onLineCut = Math.round((penLevel + cut) / 2);
      for (let i = 0; i < n; i++) mask[i] = flat[i] < (onLine[i] ? onLineCut : cut) ? 1 : 0;
      removeLineLeftovers(mask, w, h, linePixels(mask, w, h, lines, 2), true);
      light = true;
    }
    // whatever is still on a line (lines as dark as the pen, or line remains) is erased,
    // and then the short pieces of line that are left between crossing strokes
    const again = light ? { lines: [], families: { h: 0, v: 0 } } : findLines(mask, w, h);
    if (again.lines.length && (again.families.h >= 2 || again.families.v >= 2)) {
      const near = linePixels(mask, w, h, again.lines, 4);
      const on2 = linePixels(mask, w, h, again.lines, 2);
      for (let i = 0; i < n; i++) if (on2[i]) mask[i] = 0;
      removeLineLeftovers(mask, w, h, near, light);
    }
  }
  // many little pieces of grid left (dark printed squares) -> keep only the darker ink, as in 'strict'
  const leftovers = grid && variant !== 'strict' ? countSmallPieces(mask, w, h, Math.max(40, strokeWidth(mask, w, h) ** 2 * 6)) : 0;
  if (variant === 'strict' || leftovers > 40) {
    // only the darker half of the ink
    const inkVals = [];
    for (let i = 0; i < n; i++) if (mask[i]) inkVals.push(flat[i]);
    const strictCut = Math.round((medianOf(inkVals) + cut) / 2);
    for (let i = 0; i < n; i++) if (mask[i] && flat[i] >= strictCut) mask[i] = 0;
  }

  // safety net: "ink" almost everywhere = the light estimate failed -> gentle picture
  let inkPx = 0;
  for (let i = 0; i < n; i++) inkPx += mask[i];
  if (inkPx > n * 0.3) return { canvas: grayCanvas(flat, w, h), inkFound: true, photo, grid, variant: 'gentle' };

  // 6. specks (only dust far smaller than a pen dot)
  const stroke = strokeWidth(mask, w, h);
  removeSpecks(mask, w, h, Math.max(3, Math.round(stroke * stroke * 0.6)), Math.max(2, stroke));

  // 7. crop + paint
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) {
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  if (x1 < 0) return { canvas: base, inkFound: false, photo, grid, variant };

  const binarize = opts.binarize === undefined ? (photo || grid) : !!opts.binarize;
  const soft = Math.max(8, Math.min(40, (255 - cut) * 0.5));
  for (let i = 0; i < n; i++) {
    let v;
    if (!mask[i]) v = 255;                                                   // paper, lines, specks -> white
    else if (binarize) v = Math.max(0, Math.min(255, ((flat[i] - (cut - soft)) / soft) * 128));   // core -> black
    else v = flat[i];
    d[4 * i] = d[4 * i + 1] = d[4 * i + 2] = v; d[4 * i + 3] = 255;
  }
  bctx.putImageData(img, 0, 0);

  const pad = Math.round(Math.max(8, (y1 - y0 + 1) * MARGIN));
  const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
  const out = makeCanvas(cw + 2 * pad, ch + 2 * pad);
  const octx = out.getContext('2d');
  octx.fillStyle = '#fff'; octx.fillRect(0, 0, out.width, out.height);
  octx.drawImage(base, x0, y0, cw, ch, pad, pad, cw, ch);
  return { canvas: out, inkFound: true, photo, grid, variant };
}
