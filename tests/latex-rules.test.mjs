// tests/latex-rules.test.mjs
// בדיקות לשכבת התיקון לפי הקשר (latex-to-expression.js). הרצה: node tests/latex-rules.test.mjs
// Context rules on the model's LaTeX: readings seen on real handwritten photos -> the expected expression.
import { latexToExpression } from '../js/ocr/latex-to-expression.js';

const CASES = [
  // (ax+b)/(cx²+dx+e) on orange paper (tests/fixtures/rational-ax+b-over-cx2+dx+e.png)
  ['f ( x ) = \\frac { a x + b } { c x ^ { 2 } + b x + e }', 'f(x)=((ax+b)/(cx^(2)+dx+e))'],      // d read as b
  ['f ( x ) = \\frac { a x + d } { c x ^ { 2 } + b x + e }', 'f(x)=((ax+b)/(cx^(2)+dx+e))'],      // b and d exchanged
  ['f ( x ) = \\frac { a \\times + b } { c x ^ { 2 } + d x + e }', 'f(x)=((ax+b)/(cx^(2)+dx+e))'], // x read as ×
  ['f ( x ) = \\frac { a t + b } { c x ^ { 2 } + d x + e }', 'f(x)=((ax+b)/(cx^(2)+dx+e))'],      // x read as t
  ['\\frac { a _ { X } + b } { c x + d }', '((ax+b)/(cx+d))'],                                    // x read as a subscript
  ['f ^ { \\frac { \\otimes } { 2 } } = \\frac { a x + b } { c x ^ { 2 } + d x + e }', 'f(x)=((ax+b)/(cx^(2)+dx+e))'],
  ['f _ { \\Delta } = \\frac { \\cdot a x + b } { c x ^ { 2 } + d x + e }', 'f(x)=((ax+b)/(cx^(2)+dx+e))'],
  ['y = a x ^ { 3 } + b x ^ { 2 } + c x + c', 'y=ax^(3)+bx^(2)+cx+e'],                             // e read as c
  // a round x ")(" and × next to numbers / powers
  ['y = 2 ) ( ^ { 2 } + 1', 'y=2x^(2)+1'],
  ['y = 3 ) ( + 2', 'y=3x+2'],
  ['y = 2 \\times ^ { 2 } - 3 \\times + 1', 'y=2x^(2)-3x+1'],
  ['y = c ^ { - x }', 'y=e^(-x)'],
  ['y = c ^ { k x }', 'y=e^(kx)'],
  ['f ( x ) = \\frac { a x + b } { e x ^ { 2 } + b x + e }', 'f(x)=((ax+b)/(cx^(2)+dx+e))'],      // c->e and d->b together
  ['f ( x ) = \\frac { a x ^ { 2 } + b x + C } { a x ^ { 2 } + d x + e }', 'f(x)=((ax^(2)+bx+c)/(ax^(2)+dx+e))'],  // big c read as C
  // TexTeller writes compact LaTeX inside \[ … \] (sometimes twice)
  ['\\[y=\\frac{x^{2}+4}{2^{x}}\\]', 'y=((x^(2)+4)/(2^(x)))'],
  ['\\[\\[f(x)= \\frac{ax+b}{cx^{2}+bx+e}\\]', 'f(x)=((ax+b)/(cx^(2)+dx+e))'],
  // must stay as they are
  ['y = A \\sin ( x )', 'y=A sin (x)'],
  ['y = ( x + 1 ) ( x - 2 )', 'y=(x+1)(x-2)'],
  ['y = c ^ { 2 } + x', 'y=c^(2)+x'],
  ['\\frac { a x ^ { 2 } + b x + c } { a x ^ { 2 } + b x + c }', '((ax^(2)+bx+c)/(ax^(2)+bx+c))'],
  ['y = e ^ { x } + a x + b', 'y=e^(x)+ax+b'],
  ['y = 2 \\times 3 x', 'y=2*3x'],
  ['f ( t ) = t ^ { 2 }', 'f(t)=t^(2)'],
  ['y = d x + b', 'y=dx+b'],
  ['y = a x ^ { 2 } + d x + c + 1', 'y=ax^(2)+dx+c+1'],
  ['y = a x ^ { 2 } + d x + c', 'y=ax^(2)+dx+c'],
  ['y = \\tan ( x ) + 1', 'y= tan (x)+1'],
  // older rules
  ['y = e o s ( x )', 'y= cos (x)'],
  ['y = c ^ { x }', 'y=e^(x)'],
  ['y = x ^ { z } + l', 'y=x^(2)+1'],
];

let failed = 0;
for (const [latex, want] of CASES) {
  let got;
  try { got = latexToExpression(latex).plain; } catch (e) { got = 'ERROR ' + e.message; }
  const ok = got === want;
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${latex}\n      -> ${got}${ok ? '' : `   (expected ${want})`}`);
}
console.log(failed ? `\n${failed} of ${CASES.length} failed` : `\nall ${CASES.length} passed`);
process.exit(failed ? 1 : 0);
