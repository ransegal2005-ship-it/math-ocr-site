// tests/error-logger.test.mjs
// בדיקות למעקב התקלות (js/errors/error-logger.js + translate-he.js). הרצה: node tests/error-logger.test.mjs
// Both files run in a vm context with a fake window, fetch and localStorage: no browser, no dependencies.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const TRANSLATE = read('js/errors/translate-he.js');
const LOGGER = read('js/errors/error-logger.js');

const ORIGIN = 'https://teacher.github.io';
const ROOT = `${ORIGIN}/graph/`;
const CONFIG = { url: 'https://abcd.supabase.co', anonKey: 'anon-key-123', table: 'error_logs' };

let passed = 0, failed = 0;
function check(name, cond, info) {
  if (cond) { passed++; return; }
  failed++;
  console.log(`FAIL ${name}${info !== undefined ? `\n     got: ${typeof info === 'string' ? info : JSON.stringify(info)}` : ''}`);
}
const tick = () => new Promise((r) => setTimeout(r, 0));

/** a fresh page: both scripts loaded into a new context */
function page({ config = CONFIG, search = '', hash = '', online = true, fetchImpl } = {}) {
  const listeners = {};
  const store = new Map();
  const calls = [];
  const logs = { error: [], warn: [], info: [], log: [] };
  const ctx = {
    console: {
      error: (...a) => logs.error.push(a), warn: (...a) => logs.warn.push(a),
      info: (...a) => logs.info.push(a), log: (...a) => logs.log.push(a),
    },
    URL, URLSearchParams, setTimeout, clearTimeout, Promise, Uint8Array,
    crypto: globalThis.crypto,
    ErrorLogConfig: config,
    location: { origin: ORIGIN, pathname: '/graph/', search, hash, href: `${ROOT}${search}${hash}` },
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/604.1', onLine: online },
    document: {
      readyState: 'loading',
      currentScript: { src: `${ROOT}js/errors/error-logger.js?v=20261214a` },
      querySelector: (sel) => (/math-ocr/.test(sel) ? { getAttribute: () => './js/ocr/math-ocr.js?v=20261214a' } : null),
    },
    localStorage: {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    },
    history: { replaced: null, replaceState(_s, _t, url) { this.replaced = url; } },
    alerts: [],
    alert(m) { ctx.alerts.push(m); },
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); },
    fetch: fetchImpl || ((url, opts) => {
      calls.push({ url, opts, body: JSON.parse(opts.body) });
      return Promise.resolve({ ok: true, status: 201, text: () => Promise.resolve('') });
    }),
  };
  ctx.self = ctx; ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(TRANSLATE, ctx, { filename: `${ROOT}js/errors/translate-he.js` });
  vm.runInContext(LOGGER, ctx, { filename: `${ROOT}js/errors/error-logger.js` });
  const fire = (type, ev) => (listeners[type] || []).forEach(fn => fn(ev));
  return { ctx, calls, logs, store, fire, log: ctx.ErrorLog, I: ctx.ErrorLog._internals, tr: ctx.ErrorTranslateHe };
}

// an Error-like object with a given stack (as the browsers write it)
const errWith = (name, message, stack, more = {}) => ({ name, message, stack, ...more });

/* ---------- stack parsing ---------- */
{
  const { I } = page();
  const chrome = [
    "TypeError: Cannot read properties of undefined (reading 'width')",
    '    at Object.cleanPhoto (https://teacher.github.io/graph/js/ocr/preprocess.js?v=20261214a:120:33)',
    '    at async recognize (https://teacher.github.io/graph/js/ocr/math-ocr.js?v=20261214a:410:17)',
  ].join('\n');
  const f = I.parseStack(chrome);
  check('chrome: two frames', f.length === 2, f);
  check('chrome: function', f[0].fn === 'cleanPhoto', f[0]);
  check('chrome: line/col', f[0].line === 120 && f[0].col === 33, f[0]);
  check('chrome: async frame', f[1].fn === 'recognize' && f[1].line === 410, f[1]);

  const anon = I.parseStack('Error: x\n    at https://teacher.github.io/graph/?errtest:3001:9');
  check('chrome: frame without function', anon.length === 1 && anon[0].line === 3001 && anon[0].fn === '', anon);
  check('chrome: <anonymous> frames skipped', I.parseStack('Error\n    at Array.map (<anonymous>)').length === 0);

  const safari = [
    'cleanPhoto@https://teacher.github.io/graph/js/ocr/preprocess.js?v=20261214a:120:33',
    'recognize@https://teacher.github.io/graph/js/ocr/math-ocr.js?v=20261214a:410:17',
    'global code@https://teacher.github.io/graph/:3200:5',
  ].join('\n');
  const s = I.parseStack(safari);
  check('safari: three frames', s.length === 3, s);
  check('safari: function + line', s[0].fn === 'cleanPhoto' && s[0].line === 120 && s[0].col === 33, s[0]);
  check('safari: global code', s[2].fn === 'global code' && s[2].line === 3200, s[2]);

  const ff = I.parseStack('handleImage/<@https://teacher.github.io/graph/:2950:17\nasync*@https://teacher.github.io/graph/:3001:3');
  check('firefox: frames', ff.length === 2 && ff[0].fn === 'handleImage/<' && ff[1].line === 3001, ff);

  // the worker's details: first 3 stack lines joined with " | "
  const details = "Cannot read properties of undefined (reading 'generate') | TypeError: Cannot read properties of undefined (reading 'generate') | at recognize (https://teacher.github.io/graph/js/ocr/ocr-worker.js?v=20261214a:111:30) | at async https://teacher.github.io/graph/js/ocr/ocr-worker.js?v=20261214a:131:40";
  const w = I.parseStack(details);
  check('worker details: frames', w.length === 2 && w[0].fn === 'recognize' && w[0].line === 111 && w[1].line === 131, w);

  // picking: the first frame on the site, the logger itself skipped
  const pick = I.pickFrame(I.parseStack([
    'Error: boom',
    '    at capture (https://teacher.github.io/graph/js/errors/error-logger.js?v=1:300:5)',
    '    at Object.react (https://cdn.jsdelivr.net/npm/plotly.js-dist-min@3.7.0/plotly.min.js:8:12345)',
    '    at render (https://teacher.github.io/graph/:1912:12)',
  ].join('\n')));
  check('pick: first own frame, logger skipped', pick && pick.line === 1912 && pick.fn === 'render', pick);
  const pickCdn = I.pickFrame(I.parseStack('Error\n    at a (https://cdn.jsdelivr.net/npm/plotly.js-dist-min@3.7.0/plotly.min.js:8:1)'));
  check('pick: else the first frame', pickCdn && pickCdn.line === 8, pickCdn);

  // file paths
  check('relFile: module', I.relFile(`${ROOT}js/ocr/math-ocr.js?v=20261214a`) === 'js/ocr/math-ocr.js');
  check('relFile: page root', I.relFile(`${ROOT}?errtest#x`) === 'index.html');
  check('relFile: page file', I.relFile(`${ROOT}index.html?x=1`) === 'index.html');
  check('relFile: CDN keeps its address', I.relFile('https://cdn.jsdelivr.net/npm/mathjs@15.3.0/lib/browser/math.js') === 'https://cdn.jsdelivr.net/npm/mathjs@15.3.0/lib/browser/math.js');
  check('site root from the script tag', I.SITE_ROOT === ROOT, I.SITE_ROOT);
}

/* ---------- stage inference ---------- */
{
  const { I } = page();
  const cases = [
    ['js/ocr/preprocess.js', 'preprocess'], ['js/ocr/ocr-worker.js', 'ocr'], ['js/ocr/math-ocr.js', 'ocr'],
    ['js/ocr/remote-engine.js', 'ocr'], ['js/ocr/latex-to-expression.js', 'parse'], ['js/ocr/fraction-split.js', 'parse'],
    ['https://cdn.jsdelivr.net/npm/plotly.js-dist-min@3.7.0/plotly.min.js', 'plot'], ['index.html', 'app'], ['', 'app'],
  ];
  for (const [file, want] of cases) check(`inferStage ${file || '(none)'}`, I.inferStage(file) === want, I.inferStage(file));
}

/* ---------- translation ---------- */
{
  const { tr } = page();
  const has = (name, out, ...words) => check(`translate: ${name}`, words.every(w => out.includes(w)) && /[֐-׿]/.test(out) && out.length <= 500, out);
  has('TypeError reading', tr({ name: 'TypeError', message: "Cannot read properties of undefined (reading 'width')" }), 'width', 'undefined');
  has('TypeError setting null', tr({ name: 'TypeError', message: "Cannot set properties of null (setting 'textContent')" }), 'textContent', 'null');
  has('TypeError not a function', tr({ name: 'TypeError', message: 'ocr.tidyParens is not a function' }), 'ocr.tidyParens');
  has('TypeError safari', tr({ name: 'TypeError', message: "undefined is not an object (evaluating 'result.latex.slice')" }), 'result.latex.slice');
  has('TypeError firefox', tr({ name: 'TypeError', message: 'fn.el is null' }), 'fn.el');
  has('ReferenceError', tr({ name: 'ReferenceError', message: 'plotGraph is not defined' }), 'plotGraph');
  has('ReferenceError safari', tr({ name: 'ReferenceError', message: "Can't find variable: Plotly" }), 'Plotly');
  has('ReferenceError TDZ', tr({ name: 'ReferenceError', message: "Cannot access 'state' before initialization" }), 'state');
  has('SyntaxError JSON', tr({ name: 'SyntaxError', message: 'Unexpected token < in JSON at position 0' }), 'JSON');
  has('math.js parse', tr({ name: 'SyntaxError', message: 'Value expected (char 3)' }), 'math.js', '3');
  has('RangeError stack', tr({ name: 'RangeError', message: 'Maximum call stack size exceeded' }), 'רקורסיה');
  has('RangeError array', tr({ name: 'RangeError', message: 'Invalid array length' }), 'מערך');
  has('out of memory', tr({ name: 'RangeError', message: 'Array buffer allocation failed' }), 'זיכרון');
  has('network', tr({ name: 'TypeError', message: 'Failed to fetch' }), 'רשת');
  has('network safari', tr({ name: 'TypeError', message: 'Load failed' }), 'רשת');
  has('404', tr({ name: 'Error', message: 'Could not locate file: "https://huggingface.co/x/resolve/main/model.onnx" 404' }), '404');
  has('onnx', tr({ name: 'Error', message: 'no available backend found. ERR: [wasm] RuntimeError: Aborted()' }), 'ONNX');
  has('timeout', tr({ name: 'Error', message: 'timeout 90000ms' }), 'timeout', '90000');
  has('worker', tr({ name: 'Error', message: 'worker error' }), 'Worker');
  has('script error', tr({ name: '', message: 'Script error.' }), 'CDN');
  has('quota', tr({ name: 'QuotaExceededError', message: "Failed to execute 'setItem' on 'Storage'" }), 'localStorage');
  has('abort', tr({ name: 'AbortError', message: 'signal is aborted without reason' }), 'AbortError');
  has('unhandled rejection', tr({ name: 'UnhandledRejection', message: 'oops' }), 'oops', 'catch');
  has('image decode', tr({ name: 'EncodingError', message: 'The source image cannot be decoded.' }), 'תמונה');
  has('resource', tr({ name: 'ResourceError', message: 'failed to load <script>: js/ocr/math-ocr.js' }), 'js/ocr/math-ocr.js');
  has('plotly by stack', tr({ name: 'TypeError', message: 'x is undefined', stack: 'f@https://cdn.jsdelivr.net/npm/plotly.js-dist-min@3.7.0/plotly.min.js:8:1' }), 'Plotly');
  has('plain string', tr('something odd'), 'something odd');
  has('default with stage', tr({ name: 'Error', message: 'weird thing' }, 'preprocess'), 'weird thing', 'ניקוי התמונה');
  check('translate: Hebrew message kept', tr({ name: 'Error', message: 'לא נמצא כתב בתמונה.' }) === 'לא נמצא כתב בתמונה.');
  check('translate: never throws', typeof tr({ get message() { throw new Error('x'); } }) === 'string');
  check('translate: long message cut to 500', tr({ name: 'Error', message: 'x'.repeat(3000) }).length <= 500);
  check('stage labels', ['image', 'engine', 'preprocess', 'ocr', 'parse', 'plot', 'app'].every(k => /[֐-׿]/.test(tr.stageLabel[k] || '')));
}

/* ---------- the row that is sent ---------- */
const LIMITS = { message_he: 500, raw_message: 2000, stack: 4000, file: 300, function_name: 200, recognized_text: 500, corrected_text: 500, latex: 1000, engine: 80, app_version: 40, session_id: 40, user_agent: 400, page_url: 500 };
const COLUMNS = ['type', 'stage', 'message_he', 'raw_message', 'stack', 'file', 'line', 'col', 'function_name', 'recognized_text', 'corrected_text', 'latex', 'engine', 'app_version', 'session_id', 'user_agent', 'page_url', 'is_test'];
function rowOk(name, row) {
  check(`${name}: same columns as the table`, JSON.stringify(Object.keys(row).sort()) === JSON.stringify(COLUMNS.slice().sort()), Object.keys(row));
  check(`${name}: no id/created_at/resolved`, !('id' in row) && !('created_at' in row) && !('resolved' in row));
  check(`${name}: lengths`, Object.entries(LIMITS).every(([k, n]) => row[k] == null || (typeof row[k] === 'string' && row[k].length <= n)),
    Object.fromEntries(Object.entries(LIMITS).map(([k]) => [k, row[k] && row[k].length])));
  check(`${name}: message_he 1..500`, typeof row.message_he === 'string' && row.message_he.length >= 1 && row.message_he.length <= 500);
  check(`${name}: type/stage allowed`, ['crash', 'ocr_fail', 'ocr_corrected'].includes(row.type) && (row.stage === null || ['image', 'engine', 'preprocess', 'ocr', 'parse', 'plot', 'app'].includes(row.stage)), row);
  check(`${name}: line/col`, (row.line === null || (Number.isInteger(row.line) && row.line >= 0)) && (row.col === null || (Number.isInteger(row.col) && row.col >= 0)));
  check(`${name}: is_test boolean`, typeof row.is_test === 'boolean');
  check(`${name}: no data: URL`, !/data:image|base64,/.test(JSON.stringify(row)));
}

{
  const { log, calls } = page({ search: '?secret=1' });
  const big = `bad picture data:image/png;base64,${'A'.repeat(6000)} end ${'y'.repeat(3000)}`;
  log.capture(errWith('TypeError', big, `TypeError: x\n    at cleanPhoto (${ROOT}js/ocr/preprocess.js?v=20261214a:120:33)\n${'    at f (https://teacher.github.io/graph/:1:1)\n'.repeat(200)}`));
  await tick();
  check('capture: one POST', calls.length === 1, calls.length);
  const c = calls[0];
  check('POST: url', c.url === 'https://abcd.supabase.co/rest/v1/error_logs', c.url);
  check('POST: method + keepalive', c.opts.method === 'POST' && c.opts.keepalive === true);
  const h = c.opts.headers;
  check('POST: headers', h.apikey === 'anon-key-123' && h.Authorization === 'Bearer anon-key-123' && h['Content-Type'] === 'application/json' && h.Prefer === 'return=minimal', h);
  const row = c.body;
  rowOk('crash row', row);
  check('crash row: type', row.type === 'crash');
  check('crash row: file + line + function', row.file === 'js/ocr/preprocess.js' && row.line === 120 && row.col === 33 && row.function_name === 'cleanPhoto', row);
  check('crash row: stage from file', row.stage === 'preprocess', row.stage);
  check('crash row: page_url without query', row.page_url === ROOT, row.page_url);
  check('crash row: no query anywhere', !JSON.stringify(row).includes('secret=1'));
  check('crash row: app_version', row.app_version === '20261214a', row.app_version);
  check('crash row: session id', /^[0-9a-f]{18}$/.test(row.session_id), row.session_id);
  check('crash row: stack paths short, no ?v=', row.stack.includes('js/ocr/preprocess.js:120:33') && !row.stack.includes('?v='), row.stack.slice(0, 200));
  check('crash row: raw_message has name', row.raw_message.startsWith('TypeError: '), row.raw_message.slice(0, 40));
}

{
  // engine failure from the worker: math-ocr.js's userError with the worker's stack in .details
  const { log, calls } = page();
  const details = "Cannot read properties of undefined (reading 'generate') | TypeError: Cannot read properties of undefined (reading 'generate') | at recognize (https://teacher.github.io/graph/js/ocr/ocr-worker.js?v=20261214a:111:30) | at async https://teacher.github.io/graph/js/ocr/ocr-worker.js?v=20261214a:131:40";
  const engineErr = errWith('Error', 'מנוע הזיהוי נתקל בשגיאה. נסו שוב.', `Error: x\n    at explain (${ROOT}js/ocr/math-ocr.js?v=20261214a:95:10)`, { details, userFacing: true, kind: 'engine', stage: 'ocr' });
  const wrapped = errWith('Error', 'מנוע הזיהוי נתקל בשגיאה. נסו שוב.', `Error: y\n    at handleImage (${ROOT}:2970:19)`, { details, cause: engineErr });
  log.ocrFail({ message_he: wrapped.message, error: wrapped, engine: 'TexTeller', latex: 'x^{2}', recognized_text: 'x^2' });
  await tick();
  const row = calls[0] && calls[0].body;
  rowOk('ocr_fail row', row);
  check('ocr_fail: type + stage', row.type === 'ocr_fail' && row.stage === 'ocr', row);
  check('ocr_fail: place from the worker stack', row.file === 'js/ocr/ocr-worker.js' && row.line === 111 && row.function_name === 'recognize', row);
  check('ocr_fail: message as the user saw it', row.message_he === 'מנוע הזיהוי נתקל בשגיאה. נסו שוב.');
  check('ocr_fail: texts', row.engine === 'TexTeller' && row.latex === 'x^{2}' && row.recognized_text === 'x^2');
  check('ocr_fail: raw message with cause', row.raw_message.includes('caused by:') && row.raw_message.includes('reading \'generate\''), row.raw_message);

  log.ocrCorrected({ recognized_text: 'y=ax+d', corrected_text: 'y=ax+b', engine: 'TexTeller' });
  await tick();
  const fix = calls[1] && calls[1].body;
  rowOk('ocr_corrected row', fix);
  check('ocr_corrected: fields', fix.type === 'ocr_corrected' && fix.recognized_text === 'y=ax+d' && fix.corrected_text === 'y=ax+b' && fix.engine === 'TexTeller', fix);
}

/* ---------- dedupe, limit ---------- */
{
  const { log, calls } = page();
  const e = errWith('TypeError', 'same', `TypeError: same\n    at f (${ROOT}:10:1)`);
  log.capture(e); log.capture(e); log.capture(e);
  await tick();
  check('dedupe: same error once', calls.length === 1, calls.length);
  for (let i = 0; i < 40; i++) log.capture(errWith('Error', `different ${i}`, `Error\n    at f (${ROOT}:${i + 20}:1)`));
  await tick();
  check('limit: at most 25 rows per page', calls.length === 25, calls.length);
  log.test();
  await tick();
  check('test(): sent even after the limit', calls.length === 26 && calls[25].body.is_test === true, calls.length);
}

/* ---------- config empty: nothing sent ---------- */
{
  const { log, calls, logs } = page({ config: { url: '', anonKey: '', table: 'error_logs' } });
  log.capture(new Error('nothing to send'));
  const r = await log.test();
  await tick();
  check('config empty: no fetch', calls.length === 0, calls.length);
  check('config empty: console.warn', logs.warn.some(a => String(a[0]).includes('[ErrorLog]')));
  check('config empty: console.error still', logs.error.some(a => String(a[0]).startsWith('[ErrorLog]')));
  check('config empty: test() says so', r.ok === false && r.reason === 'not configured', r);
}

/* ---------- offline queue ---------- */
{
  const p = page({ online: false });
  p.log.capture(new Error('offline one'));
  p.log.capture(new Error('offline two'));
  await tick();
  check('offline: nothing sent', p.calls.length === 0);
  check('offline: queued', JSON.parse(p.store.get('errorlog-queue') || '[]').length === 2);
  p.ctx.navigator.onLine = true;
  p.fire('online', {});
  await tick();
  check('online: queue sent as one batch', p.calls.length === 1 && Array.isArray(p.calls[0].body) && p.calls[0].body.length === 2, p.calls.length);
  check('online: queue emptied', !p.store.has('errorlog-queue'));

  // a network failure queues the row; the queue keeps at most 30
  const q = page({ fetchImpl: () => Promise.reject(new TypeError('Failed to fetch')) });
  for (let i = 0; i < 20; i++) q.log.capture(new Error(`net ${i}`));
  await tick(); await tick();
  check('network failure: queued', JSON.parse(q.store.get('errorlog-queue') || '[]').length === 20);
  const r = page({ online: false });
  for (let i = 0; i < 25; i++) r.log.capture(new Error(`a ${i}`));
  r.log.test(); r.log.test(); r.log.test(); r.log.test(); r.log.test(); r.log.test();
  await tick();
  check('queue: at most 30', JSON.parse(r.store.get('errorlog-queue')).length === 30);
}

/* ---------- automatic capture: error events, rejections ---------- */
{
  const p = page();
  const err = errWith('ReferenceError', 'plotGraph is not defined', `ReferenceError: plotGraph is not defined\n    at render (${ROOT}:1912:12)`);
  p.fire('error', { target: p.ctx, error: err, message: 'Uncaught ReferenceError: plotGraph is not defined', filename: ROOT, lineno: 1912, colno: 12 });
  p.fire('error', { target: p.ctx, error: null, message: 'Script error.', filename: '', lineno: 0, colno: 0 });
  p.fire('error', { target: { tagName: 'SCRIPT', src: `${ROOT}js/ocr/math-ocr.js?v=20261214a` } });
  p.fire('error', { target: { tagName: 'IMG', src: 'blob:x' } });
  p.fire('unhandledrejection', { reason: 'just a string' });
  p.fire('unhandledrejection', { reason: errWith('Error', 'from a promise', `Error: from a promise\n    at load (${ROOT}js/ocr/math-ocr.js?v=20261214a:250:9)`) });
  p.fire('error', { target: p.ctx, error: errWith('Error', 'ext', 'Error\n    at x (chrome-extension://abc/content.js:1:1)') });
  await tick();
  const rows = p.calls.map(c => c.body);
  check('events: 5 rows (image + extension ignored)', rows.length === 5, rows.map(r => r.raw_message));
  check('error event: file/line', rows[0].file === 'index.html' && rows[0].line === 1912 && rows[0].message_he.includes('plotGraph'), rows[0]);
  check('error event: Script error.', rows[1].message_he.includes('CDN') && rows[1].file === null, rows[1]);
  check('resource error: file + stage', rows[2].file === 'js/ocr/math-ocr.js' && rows[2].stage === 'ocr' && rows[2].message_he.includes('js/ocr/math-ocr.js'), rows[2]);
  check('rejection: non-Error value', rows[3].raw_message === 'UnhandledRejection: just a string' && rows[3].type === 'crash', rows[3]);
  check('rejection: Error', rows[4].file === 'js/ocr/math-ocr.js' && rows[4].line === 250, rows[4]);
  rows.forEach((r, i) => rowOk(`event row ${i}`, r));
}

/* ---------- ?errtest ---------- */
{
  const p = page({ search: '?errtest' });
  p.fire('load', {});
  await tick(); await tick();
  check('errtest: one test row', p.calls.length === 1 && p.calls[0].body.is_test === true && p.calls[0].body.type === 'crash', p.calls.map(c => c.body));
  check('errtest: address cleaned', p.ctx.history.replaced === '/graph/', p.ctx.history.replaced);
  check('errtest: console.log of what was sent', p.logs.log.some(a => String(a[0]).includes('test row sent')));
  rowOk('test row', p.calls[0].body);
  await new Promise(r => setTimeout(r, 350));
  check('errtest: alert for the phone', p.ctx.alerts.length === 1 && p.ctx.alerts[0].includes('✓'), p.ctx.alerts);

  const h = page({ hash: '#errtest', search: '?a=1' });
  h.fire('load', {});
  await tick();
  check('#errtest: test row + address keeps other params', h.calls.length === 1 && h.ctx.history.replaced === '/graph/?a=1', h.ctx.history.replaced);
  const none = page();
  none.fire('load', {});
  await tick();
  check('no errtest: nothing sent on load', none.calls.length === 0);
}

/* ---------- the logger never throws ---------- */
{
  const p = page({ fetchImpl: () => { throw new Error('fetch is broken'); } });
  let threw = false;
  try {
    p.log.capture(new Error('a'));
    p.log.capture(null);
    p.log.capture(undefined);
    p.log.capture(42);
    p.log.capture({ get name() { throw new Error('getter'); } });
    p.log.ocrFail(null);
    p.log.ocrFail({ error: 'string error' });
    p.log.ocrCorrected();
    p.fire('error', null);
    p.fire('unhandledrejection', null);
  } catch (_) { threw = true; }
  await tick();
  check('never throws', !threw);
}

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
