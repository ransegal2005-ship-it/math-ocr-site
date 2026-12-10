// js/ocr/fraction-split.js
// קריאת מונה ומכנה בנפרד, בשבר גדול.
//
// Why: the model reads the whole picture in one pass and writes its answer left to right. In a big
// fraction whose top and bottom look alike (ax²+bx+c over ax²+dx+e) it tends to "copy" the numerator
// into the denominator (d -> b, e -> c) and to drop small exponents. Reading the numerator and the
// denominator as two separate small pictures removes that bias.
//
//   fractionParts(canvas)                 -> { top, bottom } (two canvases) or null when there is no big fraction bar
//   fractionParts(canvas).rightInk        -> true when there is writing to the right of the bar
//   mainFrac(latex)                       -> { start, end, top, bottom } of the biggest \frac, or null
//   replaceMainFrac(latex, topTex, botTex) -> the latex with the arguments of its biggest \frac replaced

const INK = 160;          // a pixel darker than this (0..255) is ink, in the cleaned picture
const MIN_BAR = 0.3;      // a main fraction bar spans at least 30% of the width of the writing

function inkMask(canvas) {
  const w = canvas.width, h = canvas.height;
  const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) mask[i] = d[4 * i] < INK ? 1 : 0;
  return { mask, w, h };
}

// connected pieces of ink, with their boxes
function pieces(mask, w, h) {
  const seen = new Uint8Array(w * h), stack = new Int32Array(w * h), out = [];
  for (let s = 0; s < mask.length; s++) {
    if (!mask[s] || seen[s]) continue;
    let top = 0, n = 0, x0 = w, x1 = -1, y0 = h, y1 = -1;
    stack[top++] = s; seen[s] = 1;
    while (top) {
      const p = stack[--top]; n++;
      const x = p % w, y = (p - x) / w;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
        const q = yy * w + xx;
        if (mask[q] && !seen[q]) { seen[q] = 1; stack[top++] = q; }
      }
    }
    out.push({ n, x0, x1, y0, y1 });
  }
  return out;
}

function inkBox(mask, w, h, bx0, by0, bx1, by1) {
  let x0 = bx1, y0 = by1, x1 = bx0 - 1, y1 = by0 - 1, n = 0;
  for (let y = by0; y <= by1; y++) for (let x = bx0; x <= bx1; x++) if (mask[y * w + x]) {
    n++; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return n ? { x0, y0, x1, y1, n } : null;
}

/** The main fraction bar: a long, thin, flat stroke with writing above and below it. */
export function findFractionBar(canvas) {
  const { mask, w, h } = inkMask(canvas);
  const all = inkBox(mask, w, h, 0, 0, w - 1, h - 1);
  if (!all) return null;
  const inkW = all.x1 - all.x0 + 1;

  // flat, thin pieces (a bar may be drawn in two strokes, or slightly broken: join pieces on one line)
  const flat = pieces(mask, w, h)
    .map(p => ({ ...p, bw: p.x1 - p.x0 + 1, bh: p.y1 - p.y0 + 1 }))
    .filter(p => p.bw >= inkW * 0.05 && p.bw >= p.bh * 4 && p.n <= p.bw * Math.max(3, p.bh) )
    .sort((a, b) => a.x0 - b.x0);
  const bars = [];
  for (const p of flat) {
    const yc = (p.y0 + p.y1) / 2;
    const last = bars.find(b => p.x0 - b.x1 <= inkW * 0.08 && Math.abs(yc - (b.y0 + b.y1) / 2) <= Math.max(8, b.y1 - b.y0));
    if (last) { last.x1 = Math.max(last.x1, p.x1); last.y0 = Math.min(last.y0, p.y0); last.y1 = Math.max(last.y1, p.y1); }
    else bars.push({ x0: p.x0, x1: p.x1, y0: p.y0, y1: p.y1 });
  }
  let best = null;
  for (const b of bars) {
    const bw = b.x1 - b.x0 + 1;
    if (bw < inkW * MIN_BAR || b.y1 - b.y0 + 1 > Math.max(14, bw * 0.12)) continue;
    const thick = b.y1 - b.y0 + 1;
    const above = inkBox(mask, w, h, b.x0, 0, b.x1, Math.max(0, b.y0 - 2));
    const below = inkBox(mask, w, h, b.x0, Math.min(h - 1, b.y1 + 2), b.x1, h - 1);
    if (!above || !below || above.y1 - above.y0 < thick * 2 || below.y1 - below.y0 < thick * 2) continue;
    if (!best || bw > best.x1 - best.x0) best = b;
  }
  return best;
}

// a part of the picture, trimmed to its ink, on a white margin
function cropPart(canvas, mask, w, h, bx0, by0, bx1, by1) {
  const box = inkBox(mask, w, h, bx0, by0, bx1, by1);
  if (!box) return null;
  const bw = box.x1 - box.x0 + 1, bh = box.y1 - box.y0 + 1;
  const m = Math.max(10, Math.round(Math.max(bw, bh) * 0.08));
  const c = document.createElement('canvas');
  c.width = bw + 2 * m; c.height = bh + 2 * m;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(canvas, box.x0, box.y0, bw, bh, m, m, bw, bh);
  return c;
}

/** Numerator and denominator of the main fraction, as two pictures (or null). */
export function fractionParts(canvas) {
  const bar = findFractionBar(canvas);
  if (!bar) return null;
  const { mask, w, h } = inkMask(canvas);
  const pad = Math.round((bar.x1 - bar.x0) * 0.04);
  const x0 = Math.max(0, bar.x0 - pad), x1 = Math.min(w - 1, bar.x1 + pad);
  const top = cropPart(canvas, mask, w, h, x0, 0, x1, Math.max(0, bar.y0 - 2));
  const bottom = cropPart(canvas, mask, w, h, x0, Math.min(h - 1, bar.y1 + 2), x1, h - 1);
  // writing to the right of the bar ("…/(x-1) + 3", an exponent): the fraction is not the end of the formula
  const right = x1 + 1 < w ? inkBox(mask, w, h, x1 + 1, 0, w - 1, h - 1) : null;
  const rightInk = !!right && right.n >= 30;
  return top && bottom ? { top, bottom, bar, rightInk } : null;
}

// "{...}" starting at i (spaces before it are skipped) -> [inside, index after it]
function braceGroup(s, i) {
  while (s[i] === ' ') i++;
  if (s[i] !== '{') return null;
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === '\\') { j++; continue; }
    if (s[j] === '{') depth++;
    else if (s[j] === '}' && --depth === 0) return [s.slice(i + 1, j), j + 1];
  }
  return null;
}

/** The biggest \frac (or \dfrac) in the model's LaTeX: { start, end, top, bottom }, or null. */
export function mainFrac(latex) {
  const re = /\\d?frac/g;
  let m, best = null;
  while ((m = re.exec(latex))) {
    const a = braceGroup(latex, m.index + m[0].length);
    const b = a && braceGroup(latex, a[1]);
    if (!b) continue;
    const size = a[0].length + b[0].length;
    if (!best || size > best.size) best = { start: m.index, end: b[1], size, top: a[0].trim(), bottom: b[0].trim() };
  }
  return best;
}

/** Replace the arguments of the biggest \frac (or \dfrac) in the model's LaTeX. Null when there is none. */
export function replaceMainFrac(latex, topTex, bottomTex) {
  const best = mainFrac(latex);
  if (!best) return null;
  return `${latex.slice(0, best.start)}\\frac { ${topTex} } { ${bottomTex} }${latex.slice(best.end)}`;
}
