// admin/js/charts.js
// גרפים קטנים בלי ספריות: עמודות לאורך זמן (SVG), עמודות אופקיות לקטגוריות, ומשפך.
// Everything is drawn with textContent / createElementNS, never innerHTML: path names and titles
// come from GoatCounter, and anyone can send a made-up path to it, so they are treated as untrusted.

const SVG = 'http://www.w3.org/2000/svg';
const nf = new Intl.NumberFormat('he-IL');
export const fmt = (n) => nf.format(Math.round(n || 0));

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}
function svgEl(tag, attrs = {}) {
  const e = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  return e;
}

// one shared tooltip for the whole page
let tip;
function tooltip() {
  if (!tip) { tip = el('div', 'tip'); tip.setAttribute('role', 'status'); document.body.append(tip); }
  return tip;
}
function showTip(evt, lines) {
  const t = tooltip();
  t.replaceChildren(...lines.map((s, i) => el('div', i === 0 ? 'tip-head' : 'tip-row', s)));
  t.hidden = false;
  const r = t.getBoundingClientRect();
  let x = evt.clientX - r.width / 2;
  x = Math.max(8, Math.min(window.innerWidth - r.width - 8, x));
  let y = evt.clientY - r.height - 14;
  if (y < 8) y = evt.clientY + 18;
  t.style.transform = `translate(${x}px, ${y}px)`;
}
function hideTip() { if (tip) tip.hidden = true; }

function niceMax(v) {
  if (v <= 4) return 4;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

/**
 * Vertical bars over time (left to right, like every time axis).
 * @param {HTMLElement} box
 * @param {{labels:string[], values:number[], tipTitle:(i:number)=>string, tickEvery?:number, unit:string, emptyText:string}} o
 */
export function timeBars(box, o) {
  const W = Math.max(280, box.clientWidth || 600);
  const H = 200;
  const pad = { t: 14, r: 8, b: 26, l: 34 };
  const n = o.values.length;
  const max = niceMax(Math.max(1, ...o.values));
  const iw = W - pad.l - pad.r;
  const ih = H - pad.t - pad.b;
  const step = iw / n;
  const bw = Math.max(2, Math.min(28, step - 2));       // 2px surface gap between bars

  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: 'img', direction: 'ltr' });
  svg.setAttribute('aria-label', o.ariaLabel || '');

  // recessive grid: 0, half, max
  for (const f of [0.5, 1]) {
    const y = pad.t + ih - ih * f;
    svg.append(svgEl('line', { x1: pad.l, x2: W - pad.r, y1: y, y2: y, class: 'grid' }));
    const t = svgEl('text', { x: pad.l - 6, y: y + 4, class: 'tick', 'text-anchor': 'end' });
    t.textContent = fmt(max * f);
    svg.append(t);
  }
  svg.append(svgEl('line', { x1: pad.l, x2: W - pad.r, y1: pad.t + ih, y2: pad.t + ih, class: 'axis' }));

  const every = Math.max(o.tickEvery || 1, Math.ceil(46 / step), Math.ceil(n / 12)); // labels never collide
  o.values.forEach((v, i) => {
    const cx = pad.l + step * i + step / 2;
    const h = v > 0 ? Math.max(3, (v / max) * ih) : 0;
    const y = pad.t + ih - h;
    if (h > 0) {
      // rounded data-end, square at the baseline
      const r = Math.min(4, bw / 2, h);
      const x0 = cx - bw / 2, x1 = cx + bw / 2, yb = pad.t + ih;
      svg.append(svgEl('path', {
        class: 'bar',
        d: `M${x0},${yb} V${y + r} Q${x0},${y} ${x0 + r},${y} H${x1 - r} Q${x1},${y} ${x1},${y + r} V${yb} Z`,
      }));
    }
    if (i % every === 0) {
      const t = svgEl('text', { x: cx, y: H - 8, class: 'tick', 'text-anchor': 'middle' });
      t.textContent = o.labels[i];
      svg.append(t);
    }
    // hit target: the whole column, bigger than the bar
    const hit = svgEl('rect', { x: pad.l + step * i, y: pad.t, width: step, height: ih, class: 'hit' });
    hit.addEventListener('pointermove', (e) => showTip(e, [o.tipTitle(i), `${fmt(v)} ${o.unit}`]));
    hit.addEventListener('pointerleave', hideTip);
    svg.append(hit);
  });

  box.replaceChildren(svg);
  if (!o.values.some((v) => v > 0)) box.append(el('div', 'empty-note', o.emptyText));
}

/**
 * Horizontal bars for categories (devices, systems, referrers, events).
 * @param {HTMLElement} box
 * @param {{rows:{label:string, value:number, hint?:string}[], total?:number, emptyText:string}} o
 */
export function hbars(box, o) {
  const rows = o.rows.filter((r) => r.value > 0);
  if (!rows.length) { box.replaceChildren(el('div', 'empty', o.emptyText)); return; }
  const max = Math.max(...rows.map((r) => r.value));
  const total = o.total || rows.reduce((s, r) => s + r.value, 0);
  const list = el('ul', 'hbars');
  for (const r of rows) {
    const li = el('li', 'hbar');
    const top = el('div', 'hbar-top');
    top.append(el('span', 'hbar-label', r.label));
    const val = el('span', 'hbar-value', fmt(r.value));
    if (total) val.append(el('span', 'hbar-pct', ` · ${Math.round((r.value / total) * 100)}%`));
    top.append(val);
    const track = el('div', 'hbar-track');
    const fill = el('div', 'hbar-fill');
    fill.style.inlineSize = `${Math.max(1.5, (r.value / max) * 100)}%`;
    track.append(fill);
    li.append(top, track);
    if (r.hint) li.title = r.hint;
    list.append(li);
  }
  box.replaceChildren(list);
}

/**
 * Funnel: each step's share of the step before and of the first step.
 * @param {HTMLElement} box
 * @param {{label:string, value:number, note:string}[]} steps
 */
export function funnel(box, steps) {
  const first = steps[0].value || 0;
  const list = el('ol', 'funnel');
  steps.forEach((s, i) => {
    const li = el('li', `fstep fstep-${i + 1}`);
    const head = el('div', 'fstep-head');
    head.append(el('span', 'fstep-label', s.label), el('span', 'fstep-value', fmt(s.value)));
    const track = el('div', 'fstep-track');
    const fill = el('div', 'fstep-fill');
    fill.style.inlineSize = first ? `${Math.max(1.5, Math.min(100, (s.value / first) * 100))}%` : '0';
    track.append(fill);
    li.append(head, track);
    if (i > 0) {
      const prev = steps[i - 1].value;
      const pct = prev ? Math.round((s.value / prev) * 100) : 0;
      li.append(el('div', 'fstep-note', prev ? `${pct}% מהשלב הקודם · ${s.note}` : s.note));
    } else {
      li.append(el('div', 'fstep-note', s.note));
    }
    list.append(li);
  });
  box.replaceChildren(list);
}

/** Plain table: the accessible view of every number on the page. */
export function table(box, head, rows) {
  const t = el('table', 'data');
  const thead = el('thead');
  const tr = el('tr');
  head.forEach((h) => tr.append(el('th', null, h)));
  thead.append(tr);
  const tbody = el('tbody');
  for (const r of rows) {
    const row = el('tr');
    r.forEach((c, i) => {
      const td = el('td', i === r.length - 1 ? 'num' : null, typeof c === 'number' ? fmt(c) : c);
      if (i === 1 && typeof c === 'string') td.dir = 'ltr';
      row.append(td);
    });
    tbody.append(row);
  }
  t.append(thead, tbody);
  box.replaceChildren(t);
}
