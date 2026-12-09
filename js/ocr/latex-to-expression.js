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
  s = s.replace(/^\$+|\$+$/g, '').replace(/^\\\[|\\\]$/g, '').replace(/^\\\(|\\\)$/g, '').trim();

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

  // frequent misreads in a function of x
  s = s.replace(/(^|[^A-Za-z\\])I(?![A-Za-z])/g, '$11');           // I -> 1
  s = s.replace(/(\d)O/g, '$10').replace(/O(\d)/g, '0$1');           // 1O -> 10, O5 -> 05
  s = s.replace(/(^|[^A-Za-z\\])O(?![A-Za-z])/g, '$10');            // a lone O -> 0

  // trailing punctuation / spacing commands: "x+1." , "x+1,\quad"
  s = s.replace(/(?:\\[,;:!]|\\q?quad|[.,;:])+$/g, '');
  return s.trim();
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
