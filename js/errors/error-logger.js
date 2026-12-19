// js/errors/error-logger.js
// מעקב תקלות: קריסות קוד, זיהוי שנכשל ונוסחה שהמשתמש תיקן – נשלחים לטבלת error_logs ב-Supabase.
//
// Loaded first in <head> (after js/errors/config.js and js/errors/translate-he.js), so it also catches
// errors of the scripts that come after it. Classic script, no dependencies.
//
//   ErrorLog.capture(err, { stage?, extra? })                   -> type 'crash'
//   ErrorLog.ocrFail({ message_he?, raw_message?, stage?, recognized_text?, latex?, engine?, error? })
//                                                               -> type 'ocr_fail'
//   ErrorLog.ocrCorrected({ recognized_text, corrected_text, engine? })   -> type 'ocr_corrected'
//   ErrorLog.test()                                             -> a deliberate crash row with is_test = true
//                                                                  (resolves with { ok, status?, reason?, row })
//   Uncaught errors, failed <script>/<link> loads and unhandled promise rejections are caught by themselves.
//   Owner's check from a phone: open the site with ?errtest (or #errtest) at the end of the address.
//
// Privacy: no picture, canvas or data: URL is ever sent (data: URLs are cut out of every text), and no
// query string or hash of any address. A visit is grouped by a random id that lives only in memory.
// Every call is safe: the logger never throws and never logs its own failures (no loops).

(() => {
  'use strict';
  if (self.ErrorLog) return;

  const QUEUE_KEY = 'errorlog-queue';     // rows from offline use, sent when the network is back
  const QUEUE_MAX = 30;
  const MAX_ROWS = 25;                    // per page load
  const DEDUPE_MS = 60 * 1000;            // the same error at most once a minute
  const STAGES = ['image', 'engine', 'preprocess', 'ocr', 'parse', 'plot', 'app'];
  const TYPES = ['crash', 'ocr_fail', 'ocr_corrected'];
  // column -> max length (supabase/error_logs.sql)
  const LIMIT = {
    message_he: 500, raw_message: 2000, stack: 4000, file: 300, function_name: 200,
    recognized_text: 500, corrected_text: 500, latex: 1000, engine: 80, app_version: 40,
    session_id: 40, user_agent: 400, page_url: 500,
  };
  // every row has every column (PostgREST inserts a batch only when all rows have the same keys)
  const COLUMNS = ['type', 'stage', 'message_he', 'raw_message', 'stack', 'file', 'line', 'col', 'function_name',
    'recognized_text', 'corrected_text', 'latex', 'engine', 'app_version', 'session_id', 'user_agent', 'page_url', 'is_test'];

  const loc = self.location || { origin: '', pathname: '/', search: '', hash: '', href: '' };
  const nav = self.navigator || {};
  const doc = self.document || null;
  const SELF_FILE = 'error-logger.js';

  // the site root = where this file is, two folders up (js/errors/error-logger.js): works on any sub-path
  const SITE_ROOT = (() => {
    try {
      const src = doc && doc.currentScript && doc.currentScript.src;
      if (src) {
        const u = new URL(src);
        return u.origin + u.pathname.replace(/js\/errors\/[^/]*$/, '');
      }
    } catch (_) { /* fall through */ }
    return `${loc.origin}${String(loc.pathname || '/').replace(/[^/]*$/, '')}`;
  })();
  const OWN_VERSION = (() => {
    try { return new URL(doc.currentScript.src).searchParams.get('v') || ''; } catch (_) { return ''; }
  })();

  const SESSION = (() => {
    const a = new Uint8Array(9);
    try { self.crypto.getRandomValues(a); } catch (_) { for (let i = 0; i < a.length; i++) a[i] = Math.floor(Math.random() * 256); }
    return Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
  })();

  let busy = false;          // inside the logger: an error now is the logger's own -> ignored
  let sentCount = 0;
  let warnedOff = false;
  const recent = new Map();  // signature -> time

  const cfg = () => self.ErrorLogConfig || {};
  const enabled = () => { const c = cfg(); return !!(c.url && c.anonKey); };
  const endpoint = () => { const c = cfg(); return `${String(c.url).replace(/\/+$/, '')}/rest/v1/${c.table || 'error_logs'}`; };

  /* ---------- text helpers ---------- */

  function str(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    try { return typeof v === 'object' ? JSON.stringify(v) : String(v); } catch (_) { try { return String(v); } catch (__) { return ''; } }
  }

  // data: URLs (pictures) and the query string / hash of any address are cut out
  const DATA_URL = /\bdata:[a-z]+\/[\w.+-]+[;,][^\s"'`)<>|]*/gi;
  const URL_QUERY = /(https?:\/\/[^\s?#()'"<>|]*)[?#][^\s:()'"<>|]*/gi;
  function sanitize(v, max) {
    let s = str(v).replace(DATA_URL, '[data-url]').replace(URL_QUERY, '$1');
    if (loc.search && loc.search.length > 1) s = s.split(loc.search).join('');
    if (max && s.length > max) s = `${s.slice(0, max - 1)}…`;
    return s;
  }

  /** an address -> the path from the site root, without ?v= / #; other sites keep their full address */
  function relFile(url) {
    let u = str(url).trim();
    if (!u) return '';
    u = u.replace(/^(?:blob:)/, '').replace(/[?#].*$/, '');
    if (SITE_ROOT && u.startsWith(SITE_ROOT)) u = u.slice(SITE_ROOT.length) || 'index.html';
    else if (loc.origin && u.startsWith(`${loc.origin}/`)) u = u.slice(loc.origin.length + 1) || 'index.html';
    return u;
  }
  const sameSite = (url) => !!url && (!!loc.origin && str(url).replace(/^blob:/, '').startsWith(`${loc.origin}/`));

  // every address in a stack -> the short path relFile() gives ("js/ocr/math-ocr.js:12:5")
  const shortUrls = (text) => str(text).replace(/(?:blob:)?(?:https?|file):\/\/[^\s()'"<>|]*?(?=:\d+:\d+|[\s)]|$)/g, (u) => relFile(u));

  /* ---------- stack parsing ---------- */

  // Chrome / Edge:      "    at fn (https://x/js/a.js?v=1:12:5)"   or   "    at https://x/js/a.js:12:5"
  const CHROME = /^\s*at\s+(?:async\s+)?(?:(.*?)\s+\()?((?:https?|blob|file):[^\s()]*?|<anonymous>|[^\s()]+?):(\d+):(\d+)\)?\s*$/;
  // Firefox / Safari:   "fn@https://x/js/a.js:12:5"   "@https://x/a.js:1:2"   "global code@..."
  const GECKO = /^\s*(.*?)@((?:https?|blob|file):.*?|[^@\s]+?):(\d+):(\d+)\s*$/;

  /** stack text (newlines, or the worker's " | " separators) -> [{ fn, url, line, col }] */
  function parseStack(text) {
    const frames = [];
    for (const raw of str(text).split(/\n| \| /)) {
      const l = raw.trim();
      if (!l) continue;
      let m = CHROME.exec(l);
      if (m) { frames.push({ fn: (m[1] || '').replace(/^Object\./, ''), url: m[2], line: +m[3], col: +m[4] }); continue; }
      if (/^\s*at\s/.test(l)) continue;
      m = GECKO.exec(l);
      if (m) frames.push({ fn: m[1].replace(/^async\*/, ''), url: m[2], line: +m[3], col: +m[4] });
    }
    return frames;
  }

  /** the frame to report: the first one in our own files (the logger aside), else the first one */
  function pickFrame(frames) {
    const notSelf = frames.filter(f => !str(f.url).includes(SELF_FILE));
    return notSelf.find(f => sameSite(f.url)) || notSelf[0] || frames[0] || null;
  }

  /** which step of the app a file belongs to */
  function inferStage(file) {
    const f = str(file).toLowerCase();
    if (!f) return 'app';
    if (/preprocess\.js/.test(f)) return 'preprocess';
    if (/ocr-worker\.js|math-ocr\.js|remote-engine\.js/.test(f)) return 'ocr';
    if (/latex-to-expression\.js|fraction-split\.js/.test(f)) return 'parse';
    if (/plotly/.test(f)) return 'plot';
    return 'app';
  }

  // the error and its causes (err.cause), outermost first
  function chainOf(err) {
    const chain = [];
    let e = err;
    while (e && typeof e === 'object' && chain.length < 5 && !chain.includes(e)) {
      chain.push(e);
      try { e = e.cause; } catch (_) { break; }
    }
    return chain;
  }
  const field = (o, k) => { try { return o && o[k]; } catch (_) { return undefined; } };

  /**
   * err -> { name, message, raw_message, stack, file, line, col, function_name, stage }
   * The place is taken from the deepest cause that has one: the worker's stack in .details first
   * (an engine failure), then .stack.
   */
  function describe(err, hint) {
    const chain = chainOf(err);
    const top = chain[0];
    const name = top ? str(field(top, 'name')) : '';
    const message = top ? str(field(top, 'message')) : str(err);

    let frame = null, stackText = '';
    for (const e of chain.slice().reverse()) {
      const details = str(field(e, 'details'));
      const stack = str(field(e, 'stack'));
      const df = parseStack(details), sf = parseStack(stack);
      if (!frame && (df.length || sf.length)) {
        frame = pickFrame(df.length ? df : sf);
        stackText = [df.length ? details.split(' | ').join('\n') : '', stack].filter(Boolean).join('\n--- stack ---\n');
      }
    }
    if (!frame && hint && hint.filename) frame = { url: hint.filename, line: hint.lineno, col: hint.colno, fn: '' };
    if (!stackText) stackText = top ? str(field(top, 'stack')) : '';

    // "TypeError: x | details | caused by: Error: y | details"
    const bits = [];
    chain.forEach((e, i) => {
      const n = str(field(e, 'name')), m = str(field(e, 'message')), d = str(field(e, 'details'));
      bits.push(`${i ? 'caused by: ' : ''}${n ? `${n}: ` : ''}${m}${d && d !== m ? ` | ${d}` : ''}`);
    });
    if (!chain.length) bits.push(`${hint && hint.name ? `${hint.name}: ` : ''}${message}`);

    let stage = null;
    for (const e of chain) { const s = field(e, 'stage'); if (STAGES.includes(s)) { stage = s; break; } }
    const file = frame ? relFile(frame.url) : '';
    return {
      name: name || (hint && hint.name) || '',
      message,
      raw_message: bits.join(' | '),
      stack: shortUrls(stackText),
      file,
      line: frame && typeof frame.line === 'number' && frame.line >= 0 ? Math.floor(frame.line) : null,
      col: frame && typeof frame.col === 'number' && frame.col >= 0 ? Math.floor(frame.col) : null,
      function_name: frame ? str(frame.fn) : '',
      stage: stage || (file ? inferStage(file) : null),
    };
  }

  /* ---------- the row ---------- */

  function appVersion() {
    try {
      const s = doc && doc.querySelector && doc.querySelector('script[src*="math-ocr.js"]');
      const v = s && new URL(s.getAttribute('src'), loc.href).searchParams.get('v');
      if (v) return v;
      if (self.MathOCR && self.MathOCR.version) return self.MathOCR.version;
    } catch (_) { /* below */ }
    return OWN_VERSION;
  }

  const translate = (err, stage) => {
    try { if (typeof self.ErrorTranslateHe === 'function') return self.ErrorTranslateHe(err, stage); } catch (_) { /* below */ }
    return '';
  };

  function buildRow(type, f) {
    const row = {};
    for (const k of COLUMNS) row[k] = null;
    row.type = TYPES.includes(type) ? type : 'crash';
    row.stage = STAGES.includes(f.stage) ? f.stage : (type === 'crash' ? 'app' : null);
    for (const k of Object.keys(LIMIT)) {
      if (f[k] == null || f[k] === '') continue;
      const s = sanitize(f[k], LIMIT[k]);
      row[k] = s || null;
    }
    if (!row.message_he) row.message_he = 'שגיאה לא ידועה';
    for (const k of ['line', 'col']) {
      const n = Number(f[k]);
      row[k] = f[k] != null && Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
    }
    row.app_version = sanitize(appVersion(), LIMIT.app_version) || null;
    row.session_id = SESSION;
    row.user_agent = sanitize(nav.userAgent || '', LIMIT.user_agent) || null;
    row.page_url = sanitize(`${loc.origin || ''}${loc.pathname || ''}`, LIMIT.page_url) || null;
    row.is_test = !!f.is_test;
    return row;
  }

  /* ---------- sending ---------- */

  function readQueue() {
    try { const l = JSON.parse(self.localStorage.getItem(QUEUE_KEY) || '[]'); return Array.isArray(l) ? l : []; } catch (_) { return []; }
  }
  function writeQueue(list) {
    try {
      if (list.length) self.localStorage.setItem(QUEUE_KEY, JSON.stringify(list.slice(-QUEUE_MAX)));
      else self.localStorage.removeItem(QUEUE_KEY);
    } catch (_) { /* storage full or blocked: drop it */ }
  }
  const offline = () => nav.onLine === false;

  /** POST one row or an array of rows; resolves with { ok, status, reason } (never rejects) */
  function post(body) {
    const c = cfg();
    try {
      return self.fetch(endpoint(), {
        method: 'POST',
        headers: {
          apikey: c.anonKey,
          Authorization: `Bearer ${c.anonKey}`,
          'Content-Type': 'application/json',
          Prefer: 'return=minimal',
        },
        body: JSON.stringify(body),
        keepalive: true,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      }).then(
        (res) => res.ok ? { ok: true, status: res.status }
          : res.text().catch(() => '').then(t => ({ ok: false, status: res.status, reason: `HTTP ${res.status} ${str(t).slice(0, 300)}` })),
        (err) => ({ ok: false, status: 0, reason: `network: ${err && err.message || err}`, network: true }),
      );
    } catch (err) {
      return Promise.resolve({ ok: false, status: 0, reason: `fetch threw: ${err && err.message}`, network: true });
    }
  }

  function send(row) {
    if (!enabled()) {
      if (!warnedOff) { warnedOff = true; console.warn('[ErrorLog] js/errors/config.js is empty: errors are written to the console only, nothing is sent.'); }
      return Promise.resolve({ ok: false, reason: 'not configured', row });
    }
    if (offline()) { writeQueue([...readQueue(), row]); return Promise.resolve({ ok: false, reason: 'offline: queued', queued: true, row }); }
    return post(row).then((r) => {
      if (r.network) writeQueue([...readQueue(), row]);         // try again when the network is back
      else if (!r.ok) console.warn('[ErrorLog] the server refused the row:', r.reason);
      return { ...r, row };
    });
  }

  let flushing = false;
  function flush() {
    if (flushing || !enabled() || offline()) return;
    const list = readQueue();
    if (!list.length) return;
    flushing = true;
    writeQueue([]);
    post(list).then((r) => {
      flushing = false;
      if (r.network) writeQueue([...list, ...readQueue()]);
      else if (!r.ok) console.warn('[ErrorLog] queued rows refused:', r.reason);
    });
  }

  /**
   * The one way in: builds the row, prints it, dedupes, limits, sends.
   * @returns {Promise<object>} { ok, reason?, row } – never rejects
   */
  function record(type, fields, opts) {
    if (busy) return Promise.resolve({ ok: false, reason: 'inside the logger' });
    busy = true;
    try {
      const row = buildRow(type, fields);
      const force = opts && opts.force;
      (type === 'ocr_corrected' ? console.info : console.error).call(console, `[ErrorLog] ${row.type}${row.stage ? ` (${row.stage})` : ''}: ${row.message_he}`, row);
      const sig = [row.type, row.message_he, row.raw_message, row.file, row.line, row.recognized_text, row.corrected_text].join('|');
      const now = Date.now();
      if (!force) {
        const last = recent.get(sig);
        if (last && now - last < DEDUPE_MS) return Promise.resolve({ ok: false, reason: 'duplicate', row });
        if (sentCount >= MAX_ROWS) return Promise.resolve({ ok: false, reason: 'limit', row });
      }
      recent.set(sig, now);
      if (enabled()) sentCount++;
      return send(row);
    } catch (err) {
      try { console.warn('[ErrorLog] could not log:', err); } catch (_) { /* nothing left */ }
      return Promise.resolve({ ok: false, reason: 'logger error' });
    } finally {
      busy = false;
    }
  }

  // errors that are not ours: browser extensions, a harmless Chrome notice
  function ignored(d) {
    const t = `${d.raw_message} ${d.stack} ${d.file}`;
    return /(?:chrome|moz|safari(?:-web)?)-extension:\/\//.test(t) || /ResizeObserver loop/.test(d.raw_message);
  }

  /* ---------- public API ---------- */

  function capture(err, opts) {
    try {
      const o = opts || {};
      const d = describe(err, o.hint);
      if (ignored(d)) return Promise.resolve({ ok: false, reason: 'ignored' });
      const stage = STAGES.includes(o.stage) ? o.stage : d.stage;
      const f = { ...d, stage, message_he: translate(err && typeof err === 'object' ? err : { name: d.name, message: d.message }, stage) };
      const extra = o.extra && typeof o.extra === 'object' ? o.extra : null;
      if (extra) {
        const rest = [];
        for (const k of Object.keys(extra)) {
          if (['recognized_text', 'corrected_text', 'latex', 'engine'].includes(k)) f[k] = extra[k];
          else rest.push(`${k}=${str(extra[k]).slice(0, 200)}`);
        }
        if (rest.length) f.raw_message = `${f.raw_message} | ${rest.join(' | ')}`;
      }
      return record('crash', f);
    } catch (_) { return Promise.resolve({ ok: false, reason: 'logger error' }); }
  }

  function ocrFail(info) {
    try {
      const i = info || {};
      const d = i.error ? describe(i.error) : null;
      const stage = STAGES.includes(i.stage) ? i.stage : (d && d.stage) || 'ocr';
      return record('ocr_fail', {
        stage,
        message_he: i.message_he || (i.error ? translate(i.error, stage) : 'הזיהוי נכשל'),
        raw_message: i.raw_message || (d && d.raw_message) || '',
        stack: d && d.stack, file: d && d.file, line: d && d.line, col: d && d.col, function_name: d && d.function_name,
        recognized_text: i.recognized_text, corrected_text: i.corrected_text, latex: i.latex, engine: i.engine,
      });
    } catch (_) { return Promise.resolve({ ok: false, reason: 'logger error' }); }
  }

  function ocrCorrected(info) {
    try {
      const i = info || {};
      return record('ocr_corrected', {
        stage: 'parse',
        message_he: 'המשתמש תיקן את הנוסחה שזוהתה לפני השרטוט.',
        recognized_text: i.recognized_text, corrected_text: i.corrected_text, latex: i.latex, engine: i.engine,
      });
    } catch (_) { return Promise.resolve({ ok: false, reason: 'logger error' }); }
  }

  function test() {
    try {
      let err;
      try { throw Object.assign(new Error('Deliberate test error sent by ErrorLog.test()'), { name: 'ErrorLogTest' }); } catch (e) { err = e; }
      const d = describe(err);
      const row = { ...d, stage: 'app', message_he: translate(err, 'app'), is_test: true };
      const p = record('crash', row, { force: true });
      return p.then((r) => {
        console.log(`[ErrorLog] test row ${r.ok ? 'sent' : `NOT sent (${r.reason})`}:`, r.row);
        return r;
      });
    } catch (_) { return Promise.resolve({ ok: false, reason: 'logger error' }); }
  }

  self.ErrorLog = {
    capture, ocrFail, ocrCorrected, test, flush,
    enabled,
    sessionId: SESSION,
    // for the tests (tests/error-logger.test.mjs)
    _internals: { parseStack, pickFrame, inferStage, relFile, sanitize, describe, buildRow, SITE_ROOT, LIMIT },
  };

  /* ---------- automatic capture ---------- */

  if (typeof self.addEventListener === 'function') {
    // capture phase: failed <script> / <link> loads do not bubble, but they pass through window here
    self.addEventListener('error', (e) => {
      if (busy) return;
      try {
        const t = e && e.target;
        if (t && t !== self && t.tagName) {
          const tag = String(t.tagName).toLowerCase();
          if (tag !== 'script' && !(tag === 'link' && /stylesheet|modulepreload/.test(t.rel || ''))) return;
          const src = t.src || t.href || '';
          if (!src || /^data:/.test(src)) return;
          const file = relFile(src);
          capture({ name: 'ResourceError', message: `failed to load <${tag}>: ${file}`, stack: '' },
            { hint: { filename: src, lineno: null, colno: null } });
          return;
        }
        const err = e.error;
        if (err && typeof err === 'object') capture(err, { hint: { filename: e.filename, lineno: e.lineno, colno: e.colno } });
        else capture({ name: '', message: str(e.message || err || 'Script error.') }, { hint: { filename: e.filename, lineno: e.lineno, colno: e.colno } });
      } catch (_) { /* never break the page */ }
    }, true);

    self.addEventListener('unhandledrejection', (e) => {
      if (busy) return;
      try {
        const r = e && e.reason;
        if (r && typeof r === 'object' && ('message' in r || 'stack' in r)) capture(r);
        else capture({ name: 'UnhandledRejection', message: r === undefined ? '(undefined)' : str(r), stack: '' });
      } catch (_) { /* never break the page */ }
    });

    self.addEventListener('online', flush);

    const onLoad = () => {
      flush();
      // ?errtest or #errtest: one test row, then the address is cleaned (the owner checks the chain from a phone)
      try {
        const params = new URLSearchParams(loc.search || '');
        const inHash = /^#errtest$/i.test(loc.hash || '');
        if (!params.has('errtest') && !inHash) return;
        params.delete('errtest');
        const qs = params.toString();
        if (self.history && self.history.replaceState) self.history.replaceState(null, '', `${loc.pathname}${qs ? `?${qs}` : ''}${inHash ? '' : loc.hash || ''}`);
        test().then((r) => {
          const msg = r.ok ? 'נשלחה שגיאת בדיקה לטבלת התקלות ✓ (היא תופיע בפאנל הניהול, מסומנת כבדיקה).'
            : r.reason === 'not configured' ? 'שגיאת הבדיקה לא נשלחה: הקובץ js/errors/config.js ריק.'
              : `שגיאת הבדיקה לא נשלחה: ${r.reason || 'סיבה לא ידועה'}`;
          if (typeof self.alert === 'function') setTimeout(() => { try { self.alert(msg); } catch (_) { /* blocked */ } }, 300);
        });
      } catch (_) { /* never break the page */ }
    };
    if (doc && doc.readyState === 'complete') setTimeout(onLoad, 0);
    else self.addEventListener('load', onLoad);
  }
})();
