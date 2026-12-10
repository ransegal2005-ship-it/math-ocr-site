// js/ocr/latex-to-expression.js
// המרת LaTeX (הפלט של המודל) לביטוי רגיל שמערכת השרטוט מבינה, למשל:
//   "y = 2 x ^ { 2 } - 3 x + 1"      -> "y = 2x^(2) - 3x + 1"
//   "f ( x ) = \frac { 1 } { x - 2 }"  -> "f(x) = ((1)/(x-2))"
// The result goes through the normalizer in index.html (NZ.normalize), exactly like typed input,
// and then through tidyParens() for a clean display ("1/(x - 2)").
//
// The LATEX converter below is the one that lived in api/analyze.js (unchanged), so expressions
// read from images look the same as before. Only cleanModelLatex() is new: it undoes the way this
// model writes its answer (one token per space) and fixes its most frequent misreads.

/**
 * Model output -> tidy LaTeX.
 *   "s i n ( b x )"          -> "sin(bx)"        (the model puts a space between every token)
 *   "\sin x"                 -> "\sin x"         (a space after a command is kept: "\sinx" would break)
 *   "y = x + I"              -> "y = x+1"        (a printed/italic 1 is often read as a capital I)
 *   "1 O x" / "x ^ { O }"    -> "10x" / "x^{0}"  (letter O next to a digit, or alone -> zero)
 *   two lines "a \\ b"       -> the line that contains x
 */
export function cleanModelLatex(raw) {
  let s = String(raw == null ? '' : raw).trim();
  s = s.replace(/^\$+|\$+$/g, '').replace(/^(?:\\\[\s*)+|(?:\s*\\\])+$/g, '').replace(/^\\\(|\\\)$/g, '').trim();   // TexTeller: "\[ … \]" 

  // a fraction written as a small table ("\begin{tabular}{c} a x + b \\ \hline x ^ 2 - 1 \end{tabular}") -> \frac
  s = stackToFrac(s);

  // several lines: keep the first one that has an x (or the first one)
  if (/\\\\/.test(s) && !/\\begin\{/.test(s)) {
    const lines = s.split(/\\\\/).map(t => t.trim()).filter(Boolean);
    s = lines.find(t => /x/.test(t.replace(/\\[a-zA-Z]+/g, ''))) || lines[0] || '';
  }

  // join the tokens; keep one space after a \command that is followed by a letter
  s = s.replace(/(\\[a-zA-Z]+)\s+(?=[A-Za-z])/g, '$1\u0001')
       .replace(/\s+/g, '')
       .replace(/\u0001/g, ' ');

  s = s.replace(/\\operatorname\*/g, '\\operatorname');

  s = fixHeader(s);
  s = fixLookalikes(s);

  // frequent misreads in a function of x
  s = s.replace(/(^|[^A-Za-z\\])I(?![A-Za-z])/g, '$11');           // I -> 1
  s = s.replace(/(\d)O/g, '$10').replace(/O(\d)/g, '0$1');           // 1O -> 10, O5 -> 05
  s = s.replace(/(^|[^A-Za-z\\])O(?![A-Za-z])/g, '$10');            // a lone O -> 0

  // trailing punctuation / spacing commands: "x+1." , "x+1,\quad"
  s = s.replace(/(?:\\[,;:!]|\\q?quad|[.,;:])+$/g, '');
  return s.trim();
}

/**
 * The name of the function on the left of "=" is small and often read as junk: "f^{\\frac{\\otimes}{2}}",
 * "f_{\\Delta}", "f(\\times)". It does not change the graph, so a left side that starts with f, g, h or y
 * (and is short) becomes plain "f(x)" / "y". Works on the model's spaced LaTeX and on joined LaTeX.
 *   "f ^ { \\frac { \\alpha } { 2 } } = \\frac { 1 } { 3 }" -> "f(x)= \\frac { 1 } { 3 }"
 */
export function fixHeader(latex) {
  const s = String(latex);
  // the first "=" outside braces
  let depth = 0, eq = -1;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '{') depth++;
    else if (s[i] === '}') depth--;
    else if (s[i] === '=' && depth === 0) { eq = i; break; }
  }
  if (eq < 0) return s;
  const lhs = s.slice(0, eq).trim();
  const m = /^(?:\\mathrm\s*\{\s*)?([fghyFY])(?![A-Za-z])/.exec(lhs);
  if (!m || lhs.length > 60) return s;
  const name = m[1].toLowerCase();
  const head = name === 'y' ? 'y' : `${name}(x)`;
  // already plain ("f(x)", "f ( x )", "y"): leave it
  if (lhs.replace(/\s+/g, '') === head) return s;
  // "f(t)" / "g(a)": a real other variable name, keep it
  if (/^[fgh]\(\s*[a-wyzA-WYZ]\s*\)$/.test(lhs.replace(/\s+/g, ''))) return s;
  return `${head}=${s.slice(eq + 1)}`;
}

/**
 * The model sometimes writes a fraction as a one-column table: top row, a line (\hline), bottom row.
 * On squared paper it may also wrap stray grid marks ("{ | }") in cells. Each \begin{…}…\end{…} is
 * turned into: 2 rows -> \frac{top}{bottom}, 1 row -> that row. Anything else is left as it is
 * (and then reported as "several rows", which makes recognize() try another cleaning).
 *   "\begin{tabular}{c}{ax+b}\\ \hline {x^2-3x-4}\\ \end{tabular}" -> "\frac{ax+b}{x^2-3x-4}"
 */
export function stackToFrac(latex) {
  const ENV = /\\begin\s*\{\s*(tabular|array|matrix|[pbvBV]?matrix|aligned|gathered|split|cases)\s*\}((?:\s*\{[lcr|\s]*\})?)([\s\S]*?)\\end\s*\{\s*\1\s*\}/;
  let s = latex, guard = 0, m;
  while ((m = ENV.exec(s)) && guard++ < 5) {
    const rows = m[3]
      .replace(/\\hline|\\cline\s*\{[^{}]*\}/g, ' ')
      .split(/\\\\/)
      .map(row => row.split('&')
        .map(cell => cell.trim())
        .filter(cell => /[0-9A-Za-z]/.test(cell.replace(/\\(?:mathrm|text|q?quad)\b/g, '')))   // drop empty / "{ | }" cells
        .join(' '))
      .filter(Boolean);
    let rep;
    if (rows.length === 2) rep = `\\frac{${rows[0]}}{${rows[1]}}`;
    else if (rows.length === 1) rep = rows[0];
    else break;
    s = s.slice(0, m.index) + rep + s.slice(m.index + m[0].length);
  }
  return s;
}

/**
 * Handwriting look-alikes, fixed by their place in a school function (LaTeX already joined, no spaces).
 *   function names:  eos(x) -> \cos(x)   s1n x -> \sin x   1n(x) / In(x) -> \ln(x)   1og(x) -> \log(x)
 *   context:         c^{x}, c^{-x}, c^{kx} -> e^… (c^{2} stays)   b(x)= at the start -> f(x)=
 *   by position:     \times with no x in the formula, or before ^ -> x  ("2\times^{2}" -> "2x^{2}")
 *                    a lone l or | next to digits / signs -> 1        ("x+l" -> "x+1")
 *                    z next to digits or x, or as an exponent -> 2     ("zx" -> "2x", "x^{z}" -> "x^{2}")
 *                    s next to digits, or as an exponent -> 5          ("3s2" -> "352", "x^{s}" -> "x^{5}")
 *                    b between digits -> 6                             ("1b" stays, "1b2" -> "162")
 *                    × where no sign can stand -> x                   ("a\times+b" -> "ax+b")
 *                    x read small and low as a subscript -> x         ("a_{X}+b" -> "ax+b")
 *                    a lone t (or X) in a function of x -> x          ("at+b" -> "ax+b"; "f(t)=t+1" stays)
 *   parameter order: a, b, c, d, e in reading order decide a b/d or c/e  (fixParameterOrder below)
 * b/d and c/e as parameters cannot be decided from the text alone: the picture decides them
 * (letter-check in preprocess.js), and the person confirms them on the screen before plotting.
 */
export function fixLookalikes(latex) {
  let s = String(latex);
  const NOT_WORD = '(?<![\\\\A-Za-z])';                               // not inside a \command or a word
  const ARG = '(?=\\s*(?:\\(|\\\\left|\\{|x|\\\\))';                   // followed by its argument
  const fn = (spellings, name) => { s = s.replace(new RegExp(`${NOT_WORD}(?:${spellings})${ARG}`, 'g'), `\\${name} `); };
  fn('eos|e0s|c0s|eo5|co5|cas', 'cos');
  fn('s1n|5in|sln|5ln|s\\|n|s1h', 'sin');
  fn('t4n|lan|fan', 'tan');
  fn('1og|l0g|Iog|1o9|lo9', 'log');
  fn('1n|In|\\|n', 'ln');
  s = s.replace(/\\(cos|sin|tan|log|ln) (?=[^A-Za-z])/g, '\\$1');    // "\cos (x)" -> "\cos(x)"

  // c raised to a power that is not just a number is e (e^x, e^{2x}, e^{-x}, e^{kx});
  // c^{2} / c^{-1} (a parameter squared / inverted) stay
  s = s.replace(new RegExp(`${NOT_WORD}c(?=\\^)`, 'g'), (m, at) => {
    const exp = readPower(s, at + 1);
    return /^-?\d+(?:\.\d+)?$/.test(exp) ? 'c' : 'e';
  });

  // "b(x) =" (or any other single letter) at the start: the name of the function is f
  s = s.replace(/^((?:\\mathrm\{)?)\s*(?![fghy])[A-Za-z]\s*\(\s*x\s*\)\s*=/, '$1f(x)=');

  // x written small and low, read as a subscript ("a_{X}+b" would lose its x: subscripts are dropped)
  s = s.replace(/_\{?\s*(?:x|X|\\times|\\chi)\s*\}?/g, 'x');
  // a capital X in a function of x is that x (not inside a \command)
  s = s.replace(/(?<![\\A-Za-z])X(?![A-Za-z])/g, 'x');
  // a capital A–E standing alone, in a formula whose parameters are small letters: the small letter
  // (a big handwritten c is read as C)
  if (/(?<![\\A-Za-z])[a-e](?![A-Za-z])|(?<![\\A-Za-z])[a-e]x/.test(s)) {
    s = s.replace(/(?<![\\A-Za-z])([A-E])(?![A-Za-z])/g, (m, L) => L.toLowerCase());
  }
  // a dot where nothing is multiplied yet (start, after "=", "{" or "("): a speck, not a sign ("\cdot ax+b")
  s = s.replace(/^\s*(?:\\cdot(?![A-Za-z])|\.)\s*/, '').replace(/([=({])\s*\\cdot(?![A-Za-z])\s*/g, '$1');

  // a round handwritten x ")(" (two half circles back to back) read as a stray ")(" that closes and
  // opens nothing: "2)(^{2}+1" -> "2x^{2}+1". Real products of brackets "(x+1)(x-2)" are kept.
  s = strayParensToX(s);

  // × (or ·) written for x
  // - before ^, or with no x anywhere in the formula
  // - (× only) where a multiplication sign cannot stand: right after "(", "=", "+", "-" or "{", or right before
  //   "+", "-", "=", ")", "}" or the end ("ax+b" read as "a\times+b" would lose its x: a*+b -> a+b)
  s = s.replace(/\\(?:times|cdot)(?=\s*\^)/g, 'x');
  s = s.replace(/([(=+\-{])\s*\\times(?![A-Za-z])/g, '$1x');
  s = s.replace(/\\times(?![A-Za-z])\s*(?=[+\-=)}\]]|$)/g, 'x');
  const hasX = /x/.test(s.replace(/\\[A-Za-z]+/g, ' '));
  if (!hasX) s = s.replace(/\\times/g, 'x');

  // a handwritten x read as t: in a function of x ("f(x) =", or x elsewhere) a lone t is that x
  if (/x/.test(s.replace(/\\[A-Za-z]+/g, ' ')) && !/^(?:\\mathrm\{)?\s*[A-Za-z]\s*\(\s*t\s*\)/.test(s)) {
    // (a run of letters is a product of one-letter names, "at" = a·t, unless it is a function word)
    s = s.replace(/(?<![\\A-Za-z])[A-Za-z]+/g, run => (/sin|cos|tan|cot|log|ln|exp|sqrt|abs|text|left|right/.test(run) ? run : run.replace(/t/g, 'x')));
  }

  // l and | standing alone (not a word, not |x| absolute value pairs) -> 1
  s = s.replace(new RegExp(`${NOT_WORD}l(?![A-Za-z])`, 'g'), '1');
  if ((s.match(/\|/g) || []).length % 2 === 1) s = s.replace(/\|(?=\d)|(?<=\d)\|/, '1');

  if (hasX) {
    // z and s as exponents, or glued to digits / x -> 2 and 5
    s = s.replace(/\^\{?z\}?/g, '^{2}').replace(/\^\{?s\}?/g, '^{5}');
    s = s.replace(new RegExp(`${NOT_WORD}z(?=\\d|x)`, 'g'), '2').replace(/(?<=\d)z(?![A-Za-z])/g, '2');
  }
  s = s.replace(new RegExp(`(?<=\\d)s(?![A-Za-z])|${NOT_WORD}s(?=\\d)`, 'g'), '5');
  s = s.replace(/(?<=\d)b(?=\d)/g, '6');
  return fixParameterOrder(s);
}

// the exponent after the "^" at index i (no spaces): "{2x}" -> "2x", "x" -> "x"
function readPower(s, i) {
  let j = i + 1;
  while (s[j] === ' ') j++;
  if (s[j] !== '{') return s[j] === '\\' ? (/^\\[A-Za-z]+/.exec(s.slice(j)) || [''])[0] : (s[j] || '');
  let depth = 0;
  for (let k = j; k < s.length; k++) {
    if (s[k] === '{') depth++;
    else if (s[k] === '}' && --depth === 0) return s.slice(j + 1, k).replace(/\s+/g, '');
  }
  return s.slice(j + 1).replace(/\s+/g, '');
}

// ")(" where the ")" closes nothing and the "(" is never closed -> x
function strayParensToX(s) {
  const open = [], partner = new Map();
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(' && s[i - 1] !== '\\') open.push(i);
    else if (s[i] === ')' && s[i - 1] !== '\\' && open.length) { const j = open.pop(); partner.set(i, j); partner.set(j, i); }
  }
  let out = s;
  const re = /\)\s*\(/g;
  let m;
  const hits = [];
  while ((m = re.exec(s))) {
    const close = m.index, op = m.index + m[0].length - 1;
    if (!partner.has(close) && !partner.has(op) && !/\\(?:left|right)\s*$/.test(s.slice(0, close))) hits.push([close, op]);
  }
  for (const [a, b] of hits.reverse()) out = out.slice(0, a) + 'x' + out.slice(b + 1);
  return out;
}

/**
 * Parameters are named in alphabetical order, each once: a, b, c, d, e. When the reading has one of
 * them twice and its look-alike is missing, and swapping that one letter makes the whole row of
 * parameters run a, b, c, d, e in reading order, it is the look-alike:
 *   \frac{ax+b}{cx^{2}+bx+e}   (a b c b e)  -> \frac{ax+b}{cx^{2}+dx+e}   (a b c d e)
 *   ax^{2}+bx+c+dx^{3}... unchanged when the order does not say anything (a numerator and a
 *   denominator with the same letters, e^{x}, a single repeated letter with no free look-alike).
 */
export function fixParameterOrder(latex) {
  const s = String(latex);
  const SWAP = { b: 'd', d: 'b', c: 'e', e: 'c' };
  const plain = s.replace(/\\[A-Za-z]+/g, m => ' '.repeat(m.length));   // \frac, \cdot … out of the way
  const params = [];
  const re = /[a-z]+/g;
  let m;
  while ((m = re.exec(plain))) {
    // a run of letters is a product of one-letter names (ax, bx), unless it holds a function word
    if (/sin|cos|tan|cot|log|ln|exp|sqrt|abs/.test(m[0])) continue;
    for (let k = 0; k < m[0].length; k++) {
      const ch = m[0][k], at = m.index + k;
      if (ch < 'a' || ch > 'e') continue;
      if (ch === 'e' && /^\s*\^/.test(s.slice(at + 1))) continue;       // e^{…} is Euler's number
      params.push({ ch, at });
    }
  }
  if (params.length < 3) return s;
  const letters = params.map(p => p.ch);
  const increasing = (arr) => arr.every((c, i) => i === 0 || c > arr[i - 1]);
  if (increasing(letters)) return s;
  // the fewest look-alike swaps (1 or 2) that make the row run a, b, c, d, e; used only when that
  // fewest number of swaps can be made in exactly one way
  const can = letters.map((c, i) => (SWAP[c] ? i : -1)).filter(i => i >= 0);
  for (const swaps of [1, 2]) {
    const found = [];
    const tryIt = (list) => {
      const trial = letters.slice();
      for (const i of list) trial[i] = SWAP[trial[i]];
      // a letter is changed only where it is doubtful: it appears twice, or it is exchanged with its look-alike
      const doubtful = list.every(i => letters.filter(c => c === letters[i]).length > 1 ||
        list.some(k => k !== i && letters[k] === SWAP[letters[i]]));
      if (doubtful && increasing(trial)) found.push(list);
    };
    if (swaps === 1) for (const i of can) tryIt([i]);
    else for (let x = 0; x < can.length; x++) for (let y = x + 1; y < can.length; y++) tryIt([can[x], can[y]]);
    if (found.length > 1) return s;                                   // two ways: unsure, leave it
    if (found.length === 1) {
      const out = s.split('');
      for (const i of found[0]) out[params[i].at] = SWAP[letters[i]];
      return out.join('');
    }
  }
  return s;
}

/**
 * Letters on the screen that are often mixed up in handwriting, for one-tap swap buttons.
 * @param {string} expr  the expression as shown ("a*x^2 + b*x + c")
 * @returns {{ index: number, from: string, to: string, nth: number, of: number, same?: boolean }[]}  at most 6
 *          same: true = a letter of a denominator that came out exactly like its numerator (suspicious)
 */
export function lookalikeSuggestions(expr) {
  const SWAP = { b: 'd', d: 'b', c: 'e', e: 'c' };
  const s = String(expr || '');
  const found = [];
  const re = /(?<![A-Za-z])([bcde])(?![A-Za-z])/g;
  let m;
  while ((m = re.exec(s))) found.push({ index: m.index, from: m[1], to: SWAP[m[1]] });
  // e^x is (almost always) Euler's number: no button for it
  let out = found.filter(f => !(f.from === 'e' && s[f.index + 1] === '^'));
  const count = {};
  for (const f of out) count[f.from] = (count[f.from] || 0) + 1;
  const seen = {};
  out = out.map(f => ({ ...f, nth: (seen[f.from] = (seen[f.from] || 0) + 1), of: count[f.from] }));
  // numerator and denominator exactly alike ((ax^2+bx+c)/(ax^2+bx+c)): the model most likely copied the
  // numerator into the denominator, so the denominator's letters come first
  const slash = sameFractionParts(s);
  if (slash >= 0) {
    out = out.filter(f => f.index > slash).map(f => ({ ...f, same: true })).concat(out.filter(f => f.index < slash));
  }
  return out.slice(0, 6);
}

// index of the "/" of a fraction whose two sides are the same text, or -1
function sameFractionParts(s) {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === '/' && s[i - 1] === ')' && s[i + 1] === '(') {
      // the group just before and the group just after
      let j = i - 1, d = 0;
      for (; j >= 0; j--) { if (s[j] === ')') d++; else if (s[j] === '(' && --d === 0) break; }
      let k = i + 1; d = 0;
      for (; k < s.length; k++) { if (s[k] === '(') d++; else if (s[k] === ')' && --d === 0) break; }
      if (j >= 0 && k < s.length && s.slice(j, i) === s.slice(i + 1, k + 1) && /[A-Za-z]/.test(s.slice(j, i))) return i;
    }
  }
  return -1;
}

/* ---------- LaTeX (from the local model) -> plain expression the normalizer understands ---------- */
const LATEX = (() => {
  const FRACS = new Set(['frac', 'dfrac', 'tfrac', 'cfrac']);
  // commands whose {argument} is kept as plain text: \mathrm{e}, \operatorname{sin}, accents like \bar{3} …
  const KEEP_ARG = new Set(['operatorname', 'mathrm', 'mathit', 'mathbf', 'mathsf', 'mathtt', 'mathnormal', 'text', 'textrm',
    'textit', 'boldsymbol', 'bm', 'bar', 'overline', 'underline', 'hat', 'widehat', 'tilde', 'widetilde', 'vec', 'dot',
    'ddot', 'acute', 'grave', 'check', 'breve', 'mathring', 'pmb']);
  const FUNCS = new Set(['sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan', 'sinh', 'cosh', 'tanh',
    'ln', 'log', 'exp', 'min', 'max']);
  const GREEK = { alpha: 'alpha', beta: 'beta', gamma: 'gamma', delta: 'delta', theta: 'theta', vartheta: 'theta',
    lambda: 'lambda', mu: 'mu', rho: 'rho', sigma: 'sigma', tau: 'tau', phi: 'phi', varphi: 'phi', omega: 'omega' };
  const SYMBOLS = {
    cdot: '*', times: '*', ast: '*', div: '/', pi: ' pi ',
    lvert: '|', rvert: '|', vert: '|', mid: '|', lbrace: '(', rbrace: ')', lbrack: '(', rbrack: ')',
    // frequent misreads of LaTeX-OCR in a function of x: an italic x read as χ, an italic a read as ∂
    chi: ' x ', partial: ' a ',
  };
  const IGNORE = new Set(['left', 'right', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr', 'displaystyle',
    'textstyle', 'scriptstyle', 'scriptscriptstyle', 'limits', 'nolimits', 'quad', 'qquad']);

  const fail = (msg) => { const e = new Error(msg); e.userFacing = true; throw e; };

  function readGroup(s, i) {            // s[i] === '{'  ->  [content, index after the closing brace]
    let depth = 0;
    for (let j = i; j < s.length; j++) {
      if (s[j] === '{') depth++;
      else if (s[j] === '}' && --depth === 0) return [s.slice(i + 1, j), j + 1];
    }
    fail('סוגריים מסולסלים לא מאוזנים בנוסחה');
  }

  function readArg(s, i) {              // {group} | \command | single character
    while (s[i] === ' ') i++;
    if (i >= s.length) fail('חסר ארגומנט בנוסחה');
    if (s[i] === '{') return readGroup(s, i);
    if (s[i] === '\\') {
      const m = /^\\([a-zA-Z]+|.)/.exec(s.slice(i));
      return [m[0], i + m[0].length];
    }
    return [s[i], i + 1];
  }

  function convert(s) {
    let out = '';
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '\\') {
        const m = /^\\([a-zA-Z]+)/.exec(s.slice(i));
        if (!m) {                       // \{ \} \| \, \; \! \  …
          const c = s[i + 1];
          out += c === '{' ? '(' : c === '}' ? ')' : c === '|' ? '|' : ' ';
          i += 2;
          continue;
        }
        const name = m[1];
        i += m[0].length;
        if (FRACS.has(name)) {
          const [a, i1] = readArg(s, i);
          const [b, i2] = readArg(s, i1);
          out += `((${convert(a)})/(${convert(b)}))`;
          i = i2;
        } else if (name === 'sqrt') {
          while (s[i] === ' ') i++;
          let n = null;
          if (s[i] === '[') {
            const j = s.indexOf(']', i);
            if (j < 0) fail('סוגריים מרובעים לא מאוזנים בשורש');
            n = s.slice(i + 1, j).trim();
            i = j + 1;
          }
          const [a, i1] = readArg(s, i);
          i = i1;
          const arg = convert(a);
          out += n === null ? `sqrt(${arg})` : n === '3' ? `cbrt(${arg})` : `nthRoot(${arg}, ${convert(n)})`;
        } else if (KEEP_ARG.has(name)) {
          const [a, i1] = readArg(s, i);
          out += ` ${convert(a)} `;
          i = i1;
        } else if (FUNCS.has(name)) {
          out += ` ${name} `;
        } else if (GREEK[name]) {
          out += ` ${GREEK[name]} `;
        } else if (SYMBOLS[name] !== undefined) {
          out += SYMBOLS[name];
        } else if (IGNORE.has(name)) {
          if ((name === 'left' || name === 'right') && s[i] === '.') i++;   // \left. / \right.
          out += ' ';
        } else if (name === 'begin' || name === 'end') {
          fail('התמונה זוהתה כמבנה של כמה שורות, לא כפונקציה אחת');
        } else {
          fail(`הסימן \\${name} אינו נתמך בשרטוט`);
        }
        continue;
      }
      if (ch === '{') {
        const [a, i1] = readGroup(s, i);
        out += `(${convert(a)})`;
        i = i1;
        continue;
      }
      if (ch === '}') fail('סוגריים מסולסלים לא מאוזנים בנוסחה');
      if (ch === '^') {
        const [a, i1] = readArg(s, i + 1);
        out += `^(${convert(a)})`;
        i = i1;
        continue;
      }
      if (ch === '_') {
        const [a, i1] = readArg(s, i + 1);
        i = i1;
        if (/\blog\s*$/.test(out)) {   // \log_{b} x : base 10 -> log (school convention), other bases -> ln(x)/ln(b)
          const base = convert(a).trim();
          out = out.replace(/\blog\s*$/, '');
          out += base === '10' ? ' log ' : ` (1/ln(${base}))*ln `;
        }
        // other subscripts (x_0, a_1) are dropped
        continue;
      }
      if (ch === '~' || ch === '&') { out += ' '; i++; continue; }
      out += ch;
      i++;
    }
    return out;
  }

  function toPlain(latex) {
    const s = String(latex || '').trim().replace(/^\$+|\$+$/g, '');
    if (!s) return '';
    if (/\\\\/.test(s)) fail('התמונה זוהתה כמבנה של כמה שורות, לא כפונקציה אחת');
    return convert(s).replace(/\s+/g, ' ').trim();
  }

  // ---- remove parentheses that do not change the meaning: x^(2) -> x^2, ((a)/(b)) -> a/b ----
  function matchParens(s) {
    const match = new Array(s.length).fill(-1), stack = [];
    for (let i = 0; i < s.length; i++) {
      if (s[i] === '(') stack.push(i);
      else if (s[i] === ')' && stack.length) { const j = stack.pop(); match[i] = j; match[j] = i; }
    }
    return match;
  }

  function tidyParens(s) {
    for (let guard = 0; guard < 50; guard++) {
      const before = s;
      // (atom) -> atom   (not a function's own parentheses: no letter/digit/')' right before)
      s = s.replace(/(^|[^A-Za-z0-9_.)Ͱ-Ͽ])\(\s*((?:[A-Za-z_Ͱ-Ͽ][A-Za-z0-9_Ͱ-Ͽ]*(?:\([^()]*\))?)|\d+(?:\.\d+)?)\s*\)/g, '$1$2');
      // ((…)) -> (…)
      let m = matchParens(s);
      for (let i = 0; i < s.length - 1; i++) {
        if (s[i] === '(' && s[i + 1] === '(' && m[i + 1] !== -1 && m[i] === m[i + 1] + 1) {
          s = s.slice(0, i) + s.slice(i + 1, m[i]) + s.slice(m[i] + 1);
          m = matchParens(s);
        }
      }
      // a product / quotient in parentheses inside a sum: "((a)/(b)) + 3" -> "(a)/(b) + 3"
      m = matchParens(s);
      for (let i = 0; i < s.length; i++) {
        if (s[i] !== '(' || m[i] === -1) continue;
        const j = m[i];
        const prev = s.slice(0, i).trimEnd().slice(-1), next = s.slice(j + 1).trimStart()[0];
        if (!['', '(', '+', '-', '=', ','].includes(prev) || ![undefined, ')', '+', '-', ','].includes(next)) continue;
        let depth = 0, sum = false;
        for (let k = i + 1; k < j && !sum; k++) {
          if (s[k] === '(') depth++;
          else if (s[k] === ')') depth--;
          else if (depth === 0 && (s[k] === '+' || s[k] === '-')) sum = true;
        }
        if (sum || j === i + 1) continue;
        s = s.slice(0, i) + s.slice(i + 1, j) + s.slice(j + 1);
        m = matchParens(s);
      }
      // (whole expression) -> whole expression
      m = matchParens(s);
      if (s[0] === '(' && m[0] === s.length - 1) s = s.slice(1, -1).trim();
      if (s === before) break;
    }
    return s;
  }

  return { toPlain, tidyParens };
})();


/**
 * Model LaTeX -> plain expression string for NZ.normalize (index.html).
 * Throws an Error with userFacing = true (Hebrew message) when the formula cannot be plotted.
 */
export function latexToExpression(latex) {
  const cleaned = cleanModelLatex(latex);
  return { cleaned, plain: LATEX.toPlain(cleaned) };
}

export const tidyParens = LATEX.tidyParens;
