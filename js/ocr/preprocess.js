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
//   5b. thin faint strokes (the bar of an e, the join of b/d): gentle sharpening + adaptive (local) threshold,
//      kept only where they touch the writing and are not on a notebook line
//   6. remove specks far smaller than a pen dot ("−", "=", "·" stay)
//   6b. thin pencil only (strokes 1–2px): 1px dilation, so thin inner lines (e, b/d) survive the model's downscale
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
      // u (the position along the line) in the outer loop, so that a thick stroke, which puts several
      // pixels of one position into the same band, still counts that position once
      for (let u = 0; u < len; u++) for (let v = 0; v < across; v++) {
        if (!mask[horizontal ? v * w + u : u * w + v]) continue;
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

// mean of a (2r+1)x(2r+1) box around each pixel (integral image)
function boxMean(values, w, h, r) {
  const W1 = w + 1, sum = new Float64Array(W1 * (h + 1)), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) { row += values[y * w + x]; sum[(y + 1) * W1 + x + 1] = sum[y * W1 + x + 1] + row; }
  }
  for (let y = 0; y < h; y++) {
    const ya = Math.max(0, y - r), yb = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const xa = Math.max(0, x - r), xb = Math.min(w, x + r + 1);
      out[y * w + x] = (sum[yb * W1 + xb] - sum[ya * W1 + xb] - sum[yb * W1 + xa] + sum[ya * W1 + xa]) / ((yb - ya) * (xb - xa));
    }
  }
  return out;
}

/**
 * Thin, faint pen strokes (the bar of an e, where the stem of a b/d meets its bowl, a light pencil join)
 * are lighter than the rest of the writing and fall under one global threshold. A faint piece is added back when:
 *  - after a gentle sharpening it is clearly darker than the paper around it (adaptive / local threshold),
 *  - it is short (not longer than a letter is tall) and not on a known notebook line,
 *  - it joins the writing at two ends (a bridge: the bar of an e, the join of a d), and
 *  - it does not go on beyond the strokes it touches (a faint grid line crossing a letter does).
 */
function addFaintStrokes(mask, flat, w, h, cut, notLine) {
  const n = w * h;
  const blur = boxMean(flat, w, h, 1);
  const local = boxMean(flat, w, h, Math.max(7, Math.min(20, Math.round(Math.min(w, h) / 40))));
  const C = Math.max(12, (255 - cut) * 0.22);
  const limit = Math.min(238, cut + 70);
  const cand = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const sharp = flat[i] + 0.6 * (flat[i] - blur[i]);                // gentle unsharp mask
    cand[i] = !mask[i] && sharp < limit && sharp < local[i] - C && (!notLine || !notLine[i]) ? 1 : 0;
  }
  const { lab, sizes, heights } = pieces(mask, w, h);
  const big = Math.max(40, Math.max(0, ...sizes) / 8);
  const letterH = Math.max(12, median(heights.filter((_, k) => sizes[k] >= big)) || 0);
  const seen = new Uint8Array(n), stack = new Int32Array(n), owner = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    if (!cand[s] || seen[s]) continue;
    let top = 0; const px = [];
    let x0 = w, x1 = -1, y0 = h, y1 = -1;
    stack[top++] = s; seen[s] = 1;
    while (top) {
      const p = stack[--top]; px.push(p); owner[p] = s + 1;
      const x = p % w, y = (p - x) / w;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (cand[q] && !seen[q]) { seen[q] = 1; stack[top++] = q; }
      }
    }
    if (Math.max(x1 - x0, y1 - y0) + 1 > letterH * 1.3 || px.length < 3) continue;
    // where does it touch the writing? (big pieces only)
    // (within 3 pixels: the soft edge of a stroke is neither ink nor faint stroke)
    const touch = [];
    for (const p of px) {
      const x = p % w, y = (p - x) / w;
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (mask[q] && sizes[lab[q] - 1] >= big) touch.push(q);
      }
    }
    if (touch.length < 2) continue;
    // a bridge: the touching points are far apart (two ends), not one side only
    let far = 0;
    for (const q of touch) { const qx = q % w, qy = (q - qx) / w; far = Math.max(far, Math.hypot(qx - touch[0] % w, qy - (touch[0] - touch[0] % w) / w)); }
    if (far < Math.max(6, (Math.max(x1 - x0, y1 - y0) + 1) * 0.6)) continue;
    // a faint grid line crossing a letter goes on beyond the strokes: past each end, cross the pen stroke
    // and look for more faint line on the other side
    const horizontal = x1 - x0 >= y1 - y0;
    const my = Math.round((y0 + y1) / 2), mx = Math.round((x0 + x1) / 2);
    const goesOn = (dir) => {
      let phase = 0, gap = 0;                                         // 0: gap before the stroke, 1: in the stroke, 2: after it
      for (let k = 1; k <= Math.round(letterH * 0.5); k++) {
        const x = horizontal ? (dir < 0 ? x0 - k : x1 + k) : mx, y = horizontal ? my : (dir < 0 ? y0 - k : y1 + k);
        if (x < 0 || y < 0 || x >= w || y >= h) return false;
        const q = y * w + x;
        if (phase === 0) { if (mask[q]) phase = 1; else if (++gap > 4) return false; continue; }
        if (phase === 1) { if (!mask[q]) { phase = 2; gap = 0; } else continue; }
        for (const r of [q, q - w, q + w, q - 1, q + 1]) if (r >= 0 && r < n && cand[r] && owner[r] !== s + 1) return true;
        if (++gap > 4) return false;
      }
      return false;
    };
    if (goesOn(-1) && goesOn(1)) continue;
    for (const p of px) mask[p] = 1;
    // close the soft edge between the faint stroke and the writing (pixels darker than the paper)
    for (const p of px) {
      const x = p % w, y = (p - x) / w;
      for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (!mask[q] && flat[q] < local[q] - C / 2 && flat[q] < limit) mask[q] = 1;
      }
    }
  }
}

/**
 * Ink along a side of the photo that is not writing: the edge of the paper, the table, a textured cloth.
 * Seen from one side, it is a strip of ink that starts at the border, is narrow (≤ 18% of the picture),
 * is made of many small pieces (texture) or of pieces cut by the border, and is separated from the
 * writing by an empty gap. Such a strip is removed; writing that only touches the border is kept
 * (it has no empty gap after it, or it is made of a few big strokes).
 */
function dropEdgeClutter(mask, w, h) {
  const { lab, sizes, heights } = pieces(mask, w, h);
  if (!sizes.length) return;
  const big = Math.max(40, Math.max(...sizes) / 8);
  // height of a letter: the pieces bigger than specks and not taller than half the picture
  // (a tall strip of cloth or the edge of the paper is not a letter)
  const speck = Math.max(20, strokeWidth(mask, w, h) ** 2 * 4);
  const letterH = Math.max(12, median(heights.filter((ht, k) => sizes[k] >= speck && ht < h * 0.5)) || 0);
  for (const horizontal of [true, false]) {           // true: left / right strips (columns)
    const len = horizontal ? w : h, across = horizontal ? h : w;
    const ext = new Map();                                            // extent of each piece across the strip
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const id = lab[y * w + x]; if (!id) continue;
      const a = horizontal ? y : x, e = ext.get(id);
      if (!e) ext.set(id, [a, a]); else { if (a < e[0]) e[0] = a; if (a > e[1]) e[1] = a; }
    }
    const heightsOrWidths = (id) => { const e = ext.get(id); return e ? e[1] - e[0] + 1 : 0; };
    const prof = new Uint32Array(len);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) prof[horizontal ? x : y]++;
    for (const fromEnd of [false, true]) {
      const at = (k) => prof[fromEnd ? len - 1 - k : k];
      if (!(at(0) || at(1) || at(2))) continue;                       // nothing at this border
      const minGap = Math.max(6, Math.round(letterH * 0.6));
      let k = 0, empty = 0, end = -1;
      for (; k < len; k++) {
        if (at(k)) { if (empty >= minGap) break; empty = 0; end = k; } else empty++;
      }
      if (k >= len || end < 0 || end + 1 > len * 0.18) continue;      // no gap after the strip, or too wide
      // what is in the strip?
      const ids = new Set();
      for (let i = 0; i <= end; i++) for (let a = 0; a < across; a++) {
        const u = fromEnd ? len - 1 - i : i;
        const q = horizontal ? a * w + u : u * w + a;
        if (mask[q]) ids.add(lab[q]);
      }
      const inStrip = [...ids];
      const smallOnes = inStrip.filter(id => sizes[id - 1] < big).length;
      // a piece as tall (wide) as most of the photo is the edge of the paper, not a letter
      const spans = inStrip.some(id => heightsOrWidths(id) >= across * 0.6);
      if (!spans && inStrip.length < 6 && smallOnes < inStrip.length) continue;  // a few real strokes: keep them
      for (let i = 0; i <= end; i++) for (let a = 0; a < across; a++) {
        const u = fromEnd ? len - 1 - i : i;
        mask[horizontal ? a * w + u : u * w + a] = 0;
      }
    }
  }
}

// 1px dilation (3×3): a copy of the mask with every stroke one pixel thicker on each side
function dilate(mask, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!mask[y * w + x]) continue;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < w && yy < h) out[yy * w + xx] = 1;
    }
  }
  return out;
}

// the white inside a closed letter (the eye of an e, the bowl of a d, the inside of "(x)") must stay
// open: where the dilation covered more than half of such a hole, that hole is given back
function keepHoles(mask, thick, w, h) {
  const n = w * h, outside = new Uint8Array(n), stack = new Int32Array(n);
  let top = 0;
  const push = (q) => { if (!mask[q] && !outside[q]) { outside[q] = 1; stack[top++] = q; } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (top) {
    const p = stack[--top], x = p % w;
    if (x > 0) push(p - 1); if (x < w - 1) push(p + 1); if (p >= w) push(p - w); if (p < n - w) push(p + w);
  }
  const seen = new Uint8Array(n);
  for (let s = 0; s < n; s++) {
    if (mask[s] || outside[s] || seen[s]) continue;
    const hole = []; top = 0; stack[top++] = s; seen[s] = 1;
    while (top) {
      const p = stack[--top], x = p % w; hole.push(p);
      for (const q of [x > 0 ? p - 1 : -1, x < w - 1 ? p + 1 : -1, p - w, p + w]) {
        if (q >= 0 && q < n && !mask[q] && !outside[q] && !seen[q]) { seen[q] = 1; stack[top++] = q; }
      }
    }
    const covered = hole.filter(p => thick[p]).length;
    if (covered > hole.length * 0.5) for (const p of hole) thick[p] = 0;
  }
  return thick;
}

function median(a) { if (!a.length) return 0; const b = a.slice().sort((x, y) => x - y); return b[Math.floor(b.length / 2)]; }

// connected pieces of ink: label of each pixel (1-based), and the size and height of each piece
function pieces(mask, w, h) {
  const n = w * h, lab = new Int32Array(n), sizes = [], heights = [], stack = new Int32Array(n);
  for (let s = 0; s < n; s++) {
    if (!mask[s] || lab[s]) continue;
    const id = sizes.length + 1; let top = 0, cnt = 0, y0 = h, y1 = -1;
    stack[top++] = s; lab[s] = id;
    while (top) {
      const p = stack[--top]; cnt++;
      const x = p % w, y = (p - x) / w;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (mask[q] && !lab[q]) { lab[q] = id; stack[top++] = q; }
      }
    }
    sizes.push(cnt); heights.push(y1 - y0 + 1);
  }
  return { lab, sizes, heights };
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
  // squared / ruled paper: 3+ lines of one direction, spread over the picture. Lines bunched together at
  // one edge are the edge of the page, a table or a cloth under the paper, not a notebook.
  const spread = (horizontal) => {
    const st = lines.filter(L => L.horizontal === horizontal).map(L => L.start);
    return st.length ? Math.max(...st) - Math.min(...st) : 0;
  };
  const grid = (families.h >= 3 && spread(true) >= h * 0.15) || (families.v >= 3 && spread(false) >= w * 0.15);
  let lineBand = null;                                   // notebook lines (to keep them out of the faint strokes)
  if (lines.length && (grid || variant === 'strict')) {
    let light = false;
    const onLine = linePixels(mask, w, h, lines);
    lineBand = linePixels(mask, w, h, lines, 3);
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

  // 5b. thin faint strokes next to the writing (adaptive threshold + gentle sharpening)
  if (variant !== 'strict') addFaintStrokes(mask, flat, w, h, cut, lineBand);

  // the edge of the page / a table / a textured cloth caught at a side of the photo
  dropEdgeClutter(mask, w, h);

  // safety net: "ink" almost everywhere = the light estimate failed -> gentle picture
  let inkPx = 0;
  for (let i = 0; i < n; i++) inkPx += mask[i];
  if (inkPx > n * 0.3) return { canvas: grayCanvas(flat, w, h), inkFound: true, photo, grid, variant: 'gentle' };

  // 6. specks (only dust far smaller than a pen dot)
  const stroke = strokeWidth(mask, w, h);
  removeSpecks(mask, w, h, Math.max(3, Math.round(stroke * stroke * 0.6)), Math.max(2, stroke));

  // 6b. thin pencil (strokes 1–2px wide): thicken every stroke by 1px (dilation), so that the bar of an e,
  //     the join of a b/d and a light x stay visible after the model shrinks the picture to 384px.
  //     Not for normal pen strokes: there it only glues neighbouring letters together.
  const thick = stroke <= 2 ? keepHoles(mask, dilate(mask, w, h), w, h) : null;
  if (thick) for (let i = 0; i < n; i++) if (thick[i] && !mask[i]) mask[i] = 2;     // 2 = added by the dilation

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
    else if (mask[i] === 2) v = binarize ? 100 : Math.min(flat[i], Math.max(0, cut - soft));   // thickened edge: dark
    else if (binarize) v = Math.max(0, Math.min(110, ((flat[i] - (cut - soft)) / soft) * 128));   // core -> black, faint strokes dark too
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

/* =====================================================================================================
 * בדיקה צורנית של אותיות דומות בכתב יד, אחרי שהמודל קרא שורה (מונה, מכנה או ביטוי בשורה אחת).
 * Letter shapes after the model has read a ONE-LINE picture. The model often mixes up b/d and e/c in
 * handwriting (and copies one for the other); the shape tells them apart:
 *   b / d  a round bowl with a tall stroke going up from one side: stroke on the LEFT = b, on the RIGHT = d
 *   e / c  a small closed loop (or a bar across) on top = e, an open curve = c
 *   8 / 2  an exponent read as 8 whose glyph has fewer than two loops is a curly handwritten 2
 * The letters seen are put on the model's b/d (e/c) tokens in reading order, only when their numbers
 * agree; otherwise the reading is left as it is (and the person confirms it on screen).
 *
 *   fixLetters(canvas, latex) -> { latex, changed, seen }
 *   bdShapes(canvas)          -> [{ letter: 'b' | 'd', hole }] left to right
 * ===================================================================================================== */

const LETTER_INK = 160;

function components(canvas) {
  const w = canvas.width, h = canvas.height;
  const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) mask[i] = d[4 * i] < LETTER_INK ? 1 : 0;
  const label = new Int32Array(w * h), stack = new Int32Array(w * h), out = [];
  let id = 0;
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || label[s]) continue;
    id++;
    let top = 0; const px = [];
    let x0 = w, x1 = -1, y0 = h, y1 = -1;
    stack[top++] = s; label[s] = id;
    while (top) {
      const p = stack[--top]; px.push(p);
      const x = p % w, y = (p - x) / w;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (mask[q] && !label[q]) { label[q] = id; stack[top++] = q; }
      }
    }
    out.push({ id, px, x0, x1, y0, y1, w: x1 - x0 + 1, h: y1 - y0 + 1 });
  }
  return { comps: out, label, w };
}

// does the piece enclose white (a closed bowl)?
function hasHole(c, label, W) {
  const bw = c.w + 2, bh = c.h + 2;
  const outside = new Uint8Array(bw * bh), stack = new Int32Array(bw * bh);
  const isInk = (x, y) => x >= 1 && y >= 1 && x <= c.w && y <= c.h && label[(c.y0 + y - 1) * W + (c.x0 + x - 1)] === c.id;
  let top = 0; stack[top++] = 0; outside[0] = 1;
  while (top) {
    const p = stack[--top], x = p % bw, y = (p - x) / bw;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= bw || yy >= bh) continue;
      const q = yy * bw + xx;
      if (!outside[q] && !isInk(xx, yy)) { outside[q] = 1; stack[top++] = q; }
    }
  }
  let holes = 0;
  for (let y = 1; y <= c.h; y++) for (let x = 1; x <= c.w; x++) if (!outside[y * bw + x] && !isInk(x, y)) holes++;
  return holes >= Math.max(6, c.w * c.h * 0.02);
}

// b / d / null for one piece of ink, from its shape.
// From the top down, the rows where the ink is narrow are the tall stroke; below them is the bowl.
// The stroke is often slanted, so it is followed down (a straight line through its middle) to the
// middle of the bowl: it meets the bowl left of the bowl's middle = b, right of it = d.
function shapeOf(c, W, refH) {
  if (c.h < refH * 0.6 || c.w < c.h * 0.25) return null;           // a small mark (exponent, dot) / a thin stroke
  const rows = Array.from({ length: c.h }, () => ({ min: Infinity, max: -Infinity, sum: 0, n: 0 }));
  for (const p of c.px) {
    const x = p % W, r = rows[(p - x) / W - c.y0];
    if (x < r.min) r.min = x; if (x > r.max) r.max = x; r.sum += x; r.n++;
  }
  // separate pieces of ink in each row (the bowl starts where a second piece appears beside the stroke)
  const grid = new Uint8Array(c.w * c.h);
  for (const p of c.px) { const x = p % W; grid[((p - x) / W - c.y0) * c.w + (x - c.x0)] = 1; }
  const runsIn = (i) => { let r = 0; for (let x = 0; x < c.w; x++) if (grid[i * c.w + x] && (x === 0 || !grid[i * c.w + x - 1])) r++; return r; };
  let stemEnd = 0;                                                   // first row of the bowl
  while (stemEnd < c.h && (!rows[stemEnd].n || (rows[stemEnd].max - rows[stemEnd].min + 1 <= c.w * 0.45 && runsIn(stemEnd) <= 1))) stemEnd++;
  if (stemEnd < c.h * 0.25 || stemEnd > c.h * 0.8) return null;     // no tall stroke above a bowl
  let loMin = Infinity, loMax = -Infinity;
  for (let i = stemEnd; i < c.h; i++) if (rows[i].n) { loMin = Math.min(loMin, rows[i].min); loMax = Math.max(loMax, rows[i].max); }
  if (loMax - loMin + 1 < c.w * 0.6) return null;
  // straight line through the middle of the stroke, row by row: x = a + k*y
  let n = 0, sy = 0, sx = 0, syy = 0, sxy = 0;
  for (let i = 0; i < stemEnd; i++) {
    if (!rows[i].n) continue;
    const y = i, x = rows[i].sum / rows[i].n;
    n++; sy += y; sx += x; syy += y * y; sxy += x * y;
  }
  if (n < 3) return null;
  const den = n * syy - sy * sy;
  const k = den ? (n * sxy - sx * sy) / den : 0, a = (sx - k * sy) / n;
  // the middle of the bowl: the white inside it when it is closed (a tail of the pen can make the box wider),
  // otherwise the middle of the lower part
  const hole = holeCenter(grid, c.w, c.h, stemEnd);
  const bowlMid = hole ? c.x0 + hole.x : (loMin + loMax) / 2;
  const foot = a + k * (stemEnd + (c.h - stemEnd) * 0.25);           // where the stroke enters the bowl
  if (Math.abs(foot - bowlMid) < c.w * 0.06) return null;            // stroke in the middle (a "+"): neither
  const verdict = foot < bowlMid ? 'b' : 'd';
  // a stroke slanted so much that it crosses the bowl: unsure, leave the model's reading
  const low = a + k * (hole ? hole.y : (stemEnd + c.h) / 2);
  if ((low < bowlMid ? 'b' : 'd') !== verdict) return null;
  return verdict;
}

// center of the white enclosed by the letter, below row `from` (null when the bowl is open)
function holeCenter(grid, w, h, from, minShare = 0.08) {
  const outside = new Uint8Array(w * h), stack = [];
  for (let x = 0; x < w; x++) for (const y of [0, h - 1]) if (!grid[y * w + x]) { outside[y * w + x] = 1; stack.push(y * w + x); }
  for (let y = 0; y < h; y++) for (const x of [0, w - 1]) if (!grid[y * w + x] && !outside[y * w + x]) { outside[y * w + x] = 1; stack.push(y * w + x); }
  while (stack.length) {
    const p = stack.pop(), x = p % w, y = (p - x) / w;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const q = yy * w + xx;
      if (!grid[q] && !outside[q]) { outside[q] = 1; stack.push(q); }
    }
  }
  // the biggest enclosed white area (a slanted stroke can close off a small extra one)
  let best = null;
  for (let y = Math.max(0, from - 2); y < h; y++) for (let x = 0; x < w; x++) {
    const s0 = y * w + x;
    if (grid[s0] || outside[s0]) continue;
    let n = 0, sx = 0, sy = 0, y0 = h, y1 = 0; const st = [s0]; outside[s0] = 1;
    while (st.length) {
      const p = st.pop(), px = p % w, py = (p - px) / w; n++; sx += px; sy += py;
      if (py < y0) y0 = py; if (py > y1) y1 = py;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const xx = px + dx, yy = py + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (!grid[q] && !outside[q]) { outside[q] = 1; st.push(q); }
      }
    }
    if (!best || n > best.n) best = { n, x: sx / n, y: sy / n, y0, y1 };
  }
  return best && best.n >= Math.max(6, w * h * minShare) ? best : null;   // a sliver is not the bowl
}

// a tall stroke drawn apart from its bowl (a gap between the pen strokes) is joined to it: | + o -> b / d
function joinStems(list, label) {
  const used = new Set();
  for (const st of list) {
    if (st.h < st.w * 2.2) continue;                                  // not a vertical stroke
    let best = null, bestGap = Infinity;
    for (const bo of list) {
      if (bo === st || used.has(bo) || bo.w < bo.h * 0.5 || bo.w > bo.h * 2) continue;   // not a round bowl
      const reachesIn = st.y1 >= bo.y0 + bo.h * 0.2 && st.y1 <= bo.y1 + bo.h * 0.3;
      const above = st.y0 < bo.y0 - bo.h * 0.3;
      const gap = Math.max(0, bo.x0 - st.x1, st.x0 - bo.x1);
      if (reachesIn && above && gap <= Math.max(6, bo.w * 0.25) && gap < bestGap) { best = bo; bestGap = gap; }
    }
    if (!best) continue;
    for (const p of st.px) label[p] = best.id;
    best.px = best.px.concat(st.px);
    best.x0 = Math.min(best.x0, st.x0); best.x1 = Math.max(best.x1, st.x1);
    best.y0 = Math.min(best.y0, st.y0); best.y1 = Math.max(best.y1, st.y1);
    best.w = best.x1 - best.x0 + 1; best.h = best.y1 - best.y0 + 1;
    used.add(st);
  }
  return list.filter(c => !used.has(c));
}

/** b/d-shaped letters in the picture, left to right: [{ letter, hole }] */
export function bdShapes(canvas) {
  const { comps, label, w } = components(canvas);
  let real = comps.filter(c => c.px.length >= 20);
  if (real.length < 2) return [];
  real = joinStems(real, label);
  const refH = Math.max(...real.map(c => c.h));                     // the tallest letters of the line
  return real
    .map(c => ({ c, letter: shapeOf(c, w, refH) }))
    .filter(r => r.letter)
    .sort((a, b) => a.c.x0 - b.c.x0)
    .map(r => ({ letter: r.letter, hole: hasHole(r.c, label, w) }));
}

// ---------- e / c ----------
// c: an open curve, nothing on the right in the middle rows.
// e: a small closed loop (or a bar across) in the upper part, and open on the right below it.
function ecOf(c, W, refH) {
  if (c.h < refH * 0.25 || c.w < c.h * 0.45 || c.w > c.h * 1.8) return null;
  const grid = new Uint8Array(c.w * c.h);
  for (const p of c.px) { const x = p % W; grid[((p - x) / W - c.y0) * c.w + (x - c.x0)] = 1; }
  const row = (i) => {                                               // [leftmost, rightmost, longest run] of row i
    let l = -1, r = -1, run = 0, best = 0;
    for (let x = 0; x < c.w; x++) {
      if (grid[i * c.w + x]) { if (l < 0) l = x; r = x; run++; if (run > best) best = run; } else run = 0;
    }
    return [l, r, best];
  };
  const band = (a, b) => { const out = []; for (let i = Math.floor(c.h * a); i <= Math.min(c.h - 1, Math.floor(c.h * b)); i++) out.push(row(i)); return out; };
  const openRight = (rows) => rows.some(([l, r]) => l >= 0 && l <= c.w * 0.3 && r <= c.w * 0.6);
  const leftInk = (rows) => rows.every(([l]) => l >= 0 && l <= c.w * 0.35);
  const hole = holeCenter(grid, c.w, c.h, 0, 0.03);
  // a bar across the middle, from the left side to the right side (a "+" touching a "c" does not reach across)
  const bar = band(0.3, 0.6).some(([l, r, run]) => run >= c.w * 0.6 && l <= c.w * 0.25 && r >= c.w * 0.75);
  const mid = band(0.4, 0.6);
  // c: a spine down the left side, nothing on the right in the middle
  if (!hole && !bar && leftInk(band(0.3, 0.7)) && mid.every(([l, r]) => r <= c.w * 0.6)) {
    const reach = (rows) => Math.max(...rows.map(([, r]) => r));
    if (reach(band(0, 0.25)) >= c.w * 0.5 && reach(band(0.75, 1)) >= c.w * 0.5) return 'c';
  }
  // e's loop is small and high; an "a" has a big bowl in the middle
  // (the loop of an e ends above the bottom, and the pen goes on round it below; an a's bowl reaches the bottom)
  const eLoop = hole && hole.y < c.h * 0.45 && hole.n < c.w * c.h * 0.3 && hole.y1 < c.h * 0.7 &&
    band((hole.y1 + 1) / c.h, Math.min(1, (hole.y1 + 1) / c.h + 0.2)).every(([l]) => l >= 0 && l <= c.w * 0.3);   // the pen goes round on the left below the loop
  if (eLoop || bar) {
    if (leftInk(band(0.45, 0.6)) && openRight(band(0.6, 0.85))) return 'e';
  }
  return null;
}

function letterShapes(canvas) {
  const { comps, label, w } = components(canvas);
  let real = comps.filter(c => c.px.length >= 20);
  if (real.length < 2) return { bd: [], ec: [] };
  real = joinStems(real, label);
  const refH = Math.max(...real.map(c => c.h));
  const sorted = real.slice().sort((a, b) => a.x0 - b.x0);
  const bd = [], ec = [];
  for (const c of sorted) {
    const l = shapeOf(c, w, refH);
    if (l) { bd.push({ letter: l, hole: hasHole(c, label, w) }); continue; }
    const m = ecOf(c, w, refH);
    if (m) ec.push({ letter: m });
  }
  return { bd, ec };
}

// put the letters seen in the picture on the matching tokens, in reading order, only when the counts agree
function setLetters(tokens, pair, seen) {
  const at = [];
  tokens.forEach((t, i) => { if (pair.includes(t)) at.push(i); });
  if (!at.length || seen.length !== at.length) return 0;
  let changed = 0;
  at.forEach((ti, k) => { if (tokens[ti] !== seen[k].letter) { tokens[ti] = seen[k].letter; changed++; } });
  return changed;
}

// ---------- an exponent 2 read as 8 ----------
// A curly handwritten 2 (with a small loop) is sometimes read as 8; an 8 always has two loops.
function holesIn(c, W) {
  const grid = new Uint8Array(c.w * c.h);
  for (const p of c.px) { const x = p % W; grid[((p - x) / W - c.y0) * c.w + (x - c.x0)] = 1; }
  const outside = new Uint8Array(c.w * c.h), st = [];
  const push = (q) => { if (!grid[q] && !outside[q]) { outside[q] = 1; st.push(q); } };
  for (let x = 0; x < c.w; x++) { push(x); push((c.h - 1) * c.w + x); }
  for (let y = 0; y < c.h; y++) { push(y * c.w); push(y * c.w + c.w - 1); }
  const fill = () => {
    let n = 0;
    while (st.length) {
      const p = st.pop(), x = p % c.w, y = (p - x) / c.w; n++;
      if (x > 0) push(p - 1); if (x < c.w - 1) push(p + 1); if (y > 0) push(p - c.w); if (y < c.h - 1) push(p + c.w);
    }
    return n;
  };
  fill();
  let holes = 0;
  for (let q = 0; q < grid.length; q++) if (!grid[q] && !outside[q]) { push(q); if (fill() >= Math.max(4, c.w * c.h * 0.02)) holes++; }
  return holes;
}

function fixExponentEights(canvas, tokens) {
  // single-digit exponents in the answer: "^ 8" or "^ { 8 }"
  const exps = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== '^') continue;
    let j = i + 1; while (tokens[j] && /^\s+$/.test(tokens[j])) j++;
    if (/^\d$/.test(tokens[j] || '')) { exps.push(j); continue; }
    if (tokens[j] !== '{') continue;
    let k = j + 1; while (tokens[k] && /^\s+$/.test(tokens[k])) k++;
    let e = k + 1; while (tokens[e] && /^\s+$/.test(tokens[e])) e++;
    if (/^\d$/.test(tokens[k] || '') && tokens[e] === '}') exps.push(k);
  }
  if (!exps.some(i => tokens[i] === '8')) return 0;
  // raised small pieces of ink = the exponents, left to right
  const { comps, w } = components(canvas);
  const real = comps.filter(c => c.px.length >= 20);
  if (real.length < 3) return 0;
  const med = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
  const H = med(real.map(c => c.h)), bottom = med(real.map(c => c.y1));
  // raised pieces: an exponent is a real glyph (not a speck of grid left behind: those are thin and
  // short) and sits beside the writing, not out in the margin
  const line = real.filter(c => c.y1 >= bottom - H * 0.45);
  const lx0 = Math.min(...line.map(c => c.x0)), lx1 = Math.max(...line.map(c => c.x1));
  // (a handwritten exponent can be as big as the letters: what makes it one is that it ends well above the line)
  const raised = real.filter(c => c.y1 < bottom - H * 0.45 && c.h < H * 1.3 &&
    c.h >= H * 0.25 && c.w >= H * 0.15 && c.x1 >= lx0 && c.x0 <= lx1 + H).sort((a, b) => a.x0 - b.x0);
  if (raised.length !== exps.length) return 0;
  let changed = 0;
  exps.forEach((ti, k) => { if (tokens[ti] === '8' && holesIn(raised[k], w) < 2) { tokens[ti] = '2'; changed++; } });
  return changed;
}

/**
 * Set each b / d and each e / c in the model's LaTeX by the shape seen in the (one-line) picture.
 * @returns {{ latex: string, changed: number, seen: string }}
 */
export function fixLetters(canvas, latex) {
  const tokens = String(latex).match(/\\[A-Za-z]+|\s+|./g) || [];
  if (!tokens.some(t => t === 'b' || t === 'd' || t === 'e' || t === 'c' || t === '8')) return { latex, changed: 0, seen: '' };
  const { bd, ec } = letterShapes(canvas);
  const nBD = tokens.filter(t => t === 'b' || t === 'd').length;
  let useBD = bd.filter(s => s.hole);                                  // closed bowls first (h, k have none)
  if (useBD.length !== nBD) useBD = bd;
  const changed = setLetters(tokens, ['b', 'd'], useBD) + setLetters(tokens, ['e', 'c'], ec) + fixExponentEights(canvas, tokens);
  return { latex: tokens.join(''), changed, seen: useBD.concat(ec).map(s => s.letter).join('') };
}


