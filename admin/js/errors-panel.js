// admin/js/errors-panel.js
// התראות תקלה חיות: קריסות קוד, זיהוי שנכשל ונוסחאות שתוקנו ידנית, ישר מ-Supabase ובזמן אמת.
//
// Source: the Supabase table error_logs (supabase/error_logs.sql), connection details in js/errors/config.js
// (loaded as a classic script, sets self.ErrorLogConfig) and the vendored supabase-js (global `supabase`).
// The admin signs in here with a Supabase Auth user (email + password), separately from the GoatCounter key;
// supabase-js keeps that session in localStorage. Row Level Security lets only emails listed in
// error_log_admins read, mark as handled or delete, and Realtime applies the same rules.
//
// Rows are written by the public site with a public key, so every value in them is untrusted:
// everything is rendered with textContent / attributes, never as HTML.

import { createDemoErrors } from './demo.js';

const LIMIT = 50;
const TICK_MS = 30_000;            // how often "לפני 3 דקות" and the 24-hour summary are refreshed
const AUTH_KEY = 'admin:supabase-auth';
const FILTER_KEY = 'admin:errors-filter';

const TYPES = {
  crash: { label: 'קריסת קוד', toast: 'קריסת קוד חדשה', one: 'קריסה', many: 'קריסות' },
  ocr_fail: { label: 'זיהוי נכשל', toast: 'זיהוי נכשל', one: 'זיהוי שנכשל', many: 'זיהויים שנכשלו' },
  ocr_corrected: { label: 'תוקן ידנית', toast: 'נוסחה תוקנה ידנית', one: 'תיקון ידני', many: 'תיקונים ידניים' },
};
const STAGES = {
  image: 'פתיחת התמונה',
  engine: 'טעינת מנוע הזיהוי',
  preprocess: 'ניקוי התמונה',
  ocr: 'זיהוי הנוסחה',
  parse: 'המרת הנוסחה',
  plot: 'שרטוט הגרף',
  app: 'כללי',
};
const LIVE_TEXT = { connecting: 'מתחבר…', live: 'מחובר', retry: 'מתחבר מחדש…', off: 'מנותק' };

const $ = (id) => document.getElementById(id);

/* ---------- small DOM helper: text only, never HTML ---------- */
function el(tag, attrs = {}, ...children) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) if (c != null && c !== false) e.append(c);
  return e;
}

/* ---------- time, in Israel ---------- */
const TZ = 'Asia/Jerusalem';
const clockFmt = new Intl.DateTimeFormat('he-IL', { timeZone: TZ, hour: '2-digit', minute: '2-digit' });
const dateClockFmt = new Intl.DateTimeFormat('he-IL', { timeZone: TZ, day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
const fullFmt = new Intl.DateTimeFormat('he-IL', { timeZone: TZ, dateStyle: 'full', timeStyle: 'medium' });
const dayOf = new Intl.DateTimeFormat('en-CA', { timeZone: TZ });          // YYYY-MM-DD, to compare days
const rtf = new Intl.RelativeTimeFormat('he', { numeric: 'auto' });

function relative(ts) {
  const s = Math.round((ts - Date.now()) / 1000);
  const a = Math.abs(s);
  if (a < 45) return 'עכשיו';
  // ICU's Hebrew dual forms come out as "לפני שעתיים (2)": drop the number in brackets
  const f = (v, u) => rtf.format(v, u).replace(/\s*\(\d+\)$/, '');
  if (a < 3600) return f(Math.round(s / 60), 'minute');
  if (a < 86_400) return f(Math.round(s / 3600), 'hour');
  return f(Math.round(s / 86_400), 'day');
}
function clock(ts) {
  return dayOf.format(ts) === dayOf.format(Date.now()) ? clockFmt.format(ts) : dateClockFmt.format(ts);
}

/* ---------- device from the user agent ---------- */
export function deviceOf(ua = '') {
  if (!ua) return '';
  const os = /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) ? 'iPad'
      : /Android/.test(ua) ? 'Android'
        : /CrOS/.test(ua) ? 'Chromebook'
          : /Windows/.test(ua) ? 'Windows'
            : /Macintosh|Mac OS X/.test(ua) ? 'Mac'
              : /Linux/.test(ua) ? 'Linux' : '';
  const browser = /Edg(A|iOS)?\//.test(ua) ? 'Edge'
    : /SamsungBrowser\//.test(ua) ? 'Samsung Internet'
      : /OPR\/|Opera/.test(ua) ? 'Opera'
        : /Firefox\/|FxiOS\//.test(ua) ? 'Firefox'
          : /CriOS\/|Chrome\//.test(ua) ? 'Chrome'
            : /Safari\//.test(ua) ? 'Safari' : '';
  return [os, browser].filter(Boolean).join(' · ') || 'לא ידוע';
}

/* ---------- the Supabase source (same interface as createDemoErrors in demo.js) ---------- */
function createSupabaseSource(cfg) {
  const client = self.supabase.createClient(cfg.url, cfg.anonKey, {
    auth: { persistSession: true, autoRefreshToken: true, storageKey: AUTH_KEY },
  });
  const table = cfg.table || 'error_logs';
  const check = ({ data, error }) => { if (error) throw error; return data; };

  return {
    demo: false,
    async session() { return (await client.auth.getSession()).data.session; },
    async signIn(email, password) { check(await client.auth.signInWithPassword({ email, password })); },
    async signOut() { await client.auth.signOut({ scope: 'local' }); },
    // true / false, or null when the check itself is not available (then the select decides)
    async isAdmin() {
      const { data, error } = await client.rpc('is_error_admin');
      return error ? null : data === true;
    },
    async list(limit) {
      return check(await client.from(table).select('*').order('created_at', { ascending: false }).limit(limit));
    },
    subscribe({ onEvent, onStatus }) {
      let closing = false;
      const ch = client.channel(`admin-${table}`)
        .on('postgres_changes', { event: '*', schema: 'public', table }, (p) => onEvent({ type: p.eventType, row: p.new, old: p.old }))
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') onStatus('live');
          else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') onStatus('retry');   // supabase-js rejoins by itself
          else if (status === 'CLOSED' && !closing) onStatus('off');
        });
      return () => { closing = true; client.removeChannel(ch); };
    },
    async setResolved(id, resolved) { check(await client.from(table).update({ resolved }).eq('id', id)); },
    async remove(id) { check(await client.from(table).delete().eq('id', id)); },
    async insertTest(fields) { check(await client.from(table).insert(fields)); },
  };
}

/* ---------- Hebrew messages for what can go wrong ---------- */
function explain(err) {
  const code = err?.code || '';
  const msg = String(err?.message || '');
  if (code === 'invalid_credentials' || /invalid login credentials/i.test(msg)) return 'המייל או הסיסמה לא נכונים.';
  if (code === 'email_not_confirmed' || /email not confirmed/i.test(msg)) return 'המייל של המשתמש הזה עוד לא אושר. ב-Supabase → Authentication → Users אפשר לאשר אותו.';
  if (/rate limit|too many/i.test(msg) || err?.status === 429) return 'יותר מדי ניסיונות. מחכים דקה ומנסים שוב.';
  if (code === '42501' || /permission denied|row-level security/i.test(msg)) return 'למשתמש הזה אין הרשאה לטבלת התקלות.';
  if (code === '42P01' || code === 'PGRST205' || /does not exist|could not find the table/i.test(msg)) return 'הטבלה error_logs לא נמצאה. צריך להריץ את supabase/error_logs.sql ב-SQL Editor.';
  if (/fetch|network|load failed/i.test(msg) || err?.name === 'AuthRetryableFetchError' || err?.status === 0) return 'אין חיבור ל-Supabase. בודקים את האינטרנט ואת הכתובת ב-js/errors/config.js.';
  return msg ? `משהו השתבש: ${msg}` : 'משהו השתבש. מנסים שוב.';
}

/* ---------- the panel ---------- */
export function initErrorsPanel({ toast, notify, demo }) {
  const card = $('errors');
  const list = $('errors-list');
  const cfg = self.ErrorLogConfig || {};
  const st = {
    src: null, rows: [], nodes: new Map(), filter: 'all', hideResolved: false,
    unsub: null, live: 'off', wasLive: false, unseen: 0, inView: false, started: false, email: '',
  };
  try { Object.assign(st, JSON.parse(localStorage.getItem(FILTER_KEY) || '{}')); } catch (_) { /* ignore */ }

  const setState = (s) => { card.dataset.state = s; };
  const showMsg = (text) => { $('errors-msg').textContent = text; $('errors-msg').hidden = !text; };

  function setLive(s) {
    st.live = s;
    $('errors-live').dataset.state = s;
    $('errors-live-text').textContent = LIVE_TEXT[s];
  }

  /* ----- unseen badge: counts alerts that came in while the card was not in sight ----- */
  function setUnseen(n) {
    st.unseen = n;
    const b = $('errors-new');
    b.hidden = !n;
    b.textContent = n === 1 ? 'התראה חדשה' : `${n} חדשות`;
  }
  const seen = () => { if (st.unseen) setUnseen(0); };
  let seenTimer = 0;
  new IntersectionObserver(([e]) => {
    st.inView = e.isIntersecting;
    clearTimeout(seenTimer);
    if (st.inView && !document.hidden) seenTimer = setTimeout(seen, 1200);
  }, { threshold: 0.25 }).observe(card);
  card.addEventListener('pointerdown', seen);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && st.inView) seenTimer = setTimeout(seen, 1200); });

  /* ----- rows ----- */
  function rowNode(r) {
    const type = TYPES[r.type] ? r.type : 'crash';
    const ts = Date.parse(r.created_at) || Date.now();
    const top = el('div', { class: 'err-top' },
      el('span', { class: `err-type t-${type}`, text: TYPES[type].label }),
      r.stage ? el('span', { class: 'err-stage', text: STAGES[r.stage] || r.stage }) : null,
      r.is_test ? el('span', { class: 'err-flag test', text: 'בדיקה' }) : null,
      r.resolved ? el('span', { class: 'err-flag done', text: 'טופל' }) : null,
      el('time', { class: 'err-time', datetime: new Date(ts).toISOString(), title: fullFmt.format(ts), 'data-ts': ts },
        el('span', { class: 'err-rel', text: relative(ts) }), el('span', { class: 'err-clock', text: ` · ${clock(ts)}` })),
    );
    const where = r.file ? `${r.file}${r.line != null ? `:${r.line}` : ''}${r.col != null ? `:${r.col}` : ''}` : '';
    const loc = (where || r.function_name)
      ? el('div', { class: 'err-loc', dir: 'ltr' },
        where ? el('bdi', { text: where }) : null,
        r.function_name ? el('bdi', { class: 'fn', text: `${r.function_name}()` }) : null)
      : null;
    const summary = el('summary', {}, top, el('div', { class: 'err-msg', text: r.message_he || '(בלי הסבר)' }), loc);

    const details = el('details', {}, summary, detailsBody(r));
    const li = el('li', { class: `err${r.resolved ? ' is-resolved' : ''}`, 'data-id': r.id, 'data-type': type }, details);
    return li;
  }

  function detailsBody(r) {
    const body = el('div', { class: 'err-body' });
    if (r.type === 'ocr_corrected' || r.recognized_text || r.corrected_text) {
      body.append(el('div', { class: 'err-compare' },
        el('div', {}, el('span', { class: 'k', text: 'זוהה' }), el('code', { dir: 'ltr', text: r.recognized_text || '(ריק)' })),
        el('span', { class: 'arrow', 'aria-hidden': 'true', text: '←' }),
        el('div', {}, el('span', { class: 'k', text: 'תוקן ל' }), el('code', { dir: 'ltr', text: r.corrected_text || '—' })),
      ));
    }
    const dl = el('dl', { class: 'err-dl' });
    const add = (k, v, { ltr = true, title = null } = {}) => {
      if (v == null || v === '') return;
      dl.append(el('dt', { text: k }), el('dd', { dir: ltr ? 'ltr' : null, title, text: String(v) }));
    };
    add('הודעת השגיאה', r.raw_message);
    add('LaTeX מהמנוע', r.latex);
    add('מנוע', r.engine);
    add('גרסה', r.app_version);
    add('מכשיר', deviceOf(r.user_agent), { ltr: false, title: r.user_agent });
    add('דף', r.page_url);
    add('ביקור', r.session_id ? String(r.session_id).slice(0, 8) : '', { title: r.session_id });
    add('מזהה', r.id);
    if (dl.childElementCount) body.append(dl);
    if (r.stack) body.append(el('div', { class: 'err-stack-k', text: 'Stack' }), el('pre', { class: 'err-stack', dir: 'ltr', tabindex: '0', text: r.stack }));
    body.append(actions(r));
    return body;
  }

  function actions(r) {
    const box = el('div', { class: 'err-actions' });
    const normal = () => {
      const done = el('button', { type: 'button', class: 'btn small', 'aria-pressed': String(!!r.resolved), text: r.resolved ? 'סומן כטופל ✓' : 'סימון כטופל' });
      const del = el('button', { type: 'button', class: 'btn small ghost danger', text: 'מחיקה' });
      done.addEventListener('click', () => run(done, () => st.src.setResolved(r.id, !r.resolved), () => patch({ ...r, resolved: !r.resolved })));
      del.addEventListener('click', () => confirmDelete());
      box.replaceChildren(done, del);
    };
    const confirmDelete = () => {
      const yes = el('button', { type: 'button', class: 'btn small danger-solid', text: 'כן, למחוק' });
      const no = el('button', { type: 'button', class: 'btn small ghost', text: 'ביטול' });
      yes.addEventListener('click', () => run(yes, () => st.src.remove(r.id), () => drop(r.id)));
      no.addEventListener('click', normal);
      box.replaceChildren(el('span', { class: 'confirm-q', text: 'למחוק את התקלה לצמיתות?' }), yes, no);
      no.focus();
    };
    normal();
    return box;
  }

  async function run(btn, op, after) {
    btn.disabled = true;
    try { await op(); after(); } catch (err) { toast('הפעולה לא הצליחה', explain(err)); btn.disabled = false; }
  }

  // replace one row's node, keeping it open if it was open
  function patch(r) {
    const i = st.rows.findIndex((x) => x.id === r.id);
    if (i < 0) return;
    st.rows[i] = { ...st.rows[i], ...r };
    const old = st.nodes.get(r.id);
    const node = rowNode(st.rows[i]);
    if (old?.querySelector('details')?.open) node.querySelector('details').open = true;
    st.nodes.set(r.id, node);
    old?.replaceWith(node);
    render();
  }
  function drop(id) {
    st.rows = st.rows.filter((x) => x.id !== id);
    st.nodes.get(id)?.remove();
    st.nodes.delete(id);
    render();
  }

  function visible(r) {
    if (st.hideResolved && r.resolved) return false;
    if (st.filter === 'crash') return r.type === 'crash';
    if (st.filter === 'ocr_fail') return r.type === 'ocr_fail';
    if (st.filter === 'ocr_corrected') return r.type === 'ocr_corrected';
    return true;
  }

  function render() {
    const rows = st.rows.filter(visible);
    if (!rows.length) {
      const text = st.rows.length ? 'אין תקלות שמתאימות לסינון הזה.' : 'אין תקלות. הכל עובד כמו שצריך.';
      list.replaceChildren(el('li', { class: 'err-empty' }, el('strong', { text }),
        el('span', { text: 'כל קריסה, זיהוי שנכשל או נוסחה שתוקנה יופיעו כאן ברגע שהם קורים.' })));
    } else {
      list.replaceChildren(...rows.map((r) => {
        if (!st.nodes.has(r.id)) st.nodes.set(r.id, rowNode(r));
        return st.nodes.get(r.id);
      }));
    }
    summary();
  }

  function summary() {
    const since = Date.now() - 86_400_000;
    const n = { crash: 0, ocr_fail: 0, ocr_corrected: 0 };
    for (const r of st.rows) if (!r.is_test && Date.parse(r.created_at) >= since && n[r.type] != null) n[r.type]++;
    const parts = Object.entries(n).filter(([, v]) => v).map(([k, v]) => `${v} ${v === 1 ? TYPES[k].one : TYPES[k].many}`);
    $('errors-summary').textContent = parts.length ? `ב-24 השעות האחרונות: ${parts.join(' · ')}` : 'ב-24 השעות האחרונות לא היו תקלות.';
  }

  function tick() {
    list.querySelectorAll('time[data-ts]').forEach((t) => {
      const ts = Number(t.dataset.ts);
      t.querySelector('.err-rel').textContent = relative(ts);
      t.querySelector('.err-clock').textContent = ` · ${clock(ts)}`;
    });
    if (st.started) summary();
  }
  setInterval(() => { if (!document.hidden) tick(); }, TICK_MS);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });

  /* ----- live events ----- */
  function onEvent(e) {
    if (e.type === 'INSERT' && e.row?.id != null) {
      if (st.rows.some((x) => x.id === e.row.id)) return;
      st.rows.unshift(e.row);
      st.rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
      const node = rowNode(e.row);
      node.classList.add('arrive');
      node.addEventListener('animationend', () => node.classList.remove('arrive'), { once: true });
      st.nodes.set(e.row.id, node);
      render();
      const t = TYPES[e.row.type] || TYPES.crash;
      const text = `${e.row.message_he || ''}${e.row.is_test ? ' (בדיקה)' : ''}`;
      toast(t.toast, text);
      if (document.hidden || !document.hasFocus()) notify(text, t.toast, 'error-log');
      if (!st.inView || document.hidden) setUnseen(st.unseen + 1);
    } else if (e.type === 'UPDATE' && e.row?.id != null) {
      patch(e.row);
    } else if (e.type === 'DELETE' && e.old?.id != null) {
      drop(e.old.id);
    }
  }

  function onStatus(s) {
    const was = st.live;
    setLive(s);
    // after a drop, fetch the newest rows again: anything sent while disconnected was not pushed
    if (s === 'live' && st.wasLive && was !== 'live') load({ quiet: true });
    if (s === 'live') st.wasLive = true;
  }
  window.addEventListener('online', () => { if (st.started && st.live !== 'live') load({ quiet: true }); });
  window.addEventListener('offline', () => { if (st.started) setLive('off'); });

  /* ----- loading ----- */
  // true when the list was loaded
  async function load({ quiet = false } = {}) {
    if (!quiet) {
      setState('ready');
      list.replaceChildren(el('li', { class: 'err-empty' }, el('span', { text: 'טוען תקלות…' })));
    }
    try {
      const rows = await st.src.list(LIMIT);
      // keep the nodes of rows that are still there, so open rows stay open
      const ids = new Set(rows.map((r) => r.id));
      for (const id of [...st.nodes.keys()]) if (!ids.has(id)) st.nodes.delete(id);
      for (const r of rows) {
        const old = st.rows.find((x) => x.id === r.id);
        if (old && (old.resolved !== r.resolved)) st.nodes.delete(r.id);
      }
      st.rows = rows;
      showMsg('');
      setState('ready');
      render();
      return true;
    } catch (err) {
      if (quiet) return false;
      if (err?.code === '42501') { denied(); return false; }
      setState('ready');
      list.replaceChildren();
      showMsg(explain(err));
      return false;
    }
  }

  function denied() {
    stopLive();
    setState('denied');
    $('errors-denied-text').textContent = `נכנסת בתור ${st.email || 'משתמש'}, אבל המייל הזה לא ברשימת המנהלים, ולכן אין גישה לתקלות.`;
  }

  function stopLive() {
    st.unsub?.(); st.unsub = null;
    st.wasLive = false;
    setLive('off');
  }

  async function enter() {
    const session = await st.src.session().catch(() => null);
    if (!session) { setState('signin'); $('errors-signout').hidden = true; $('errors-test').hidden = true; return; }
    st.email = session.user?.email || '';
    $('errors-signout').hidden = st.src.demo;
    $('errors-who').textContent = st.src.demo ? '' : st.email;
    if (await st.src.isAdmin().catch(() => null) === false) { $('errors-signout').hidden = false; denied(); return; }
    $('errors-test').hidden = false;
    setLive('connecting');
    if (!await load()) { setLive('off'); return; }
    st.unsub?.();
    st.unsub = st.src.subscribe({ onEvent, onStatus });
  }

  /* ----- controls ----- */
  $('errors-signin').addEventListener('submit', async (e) => {
    e.preventDefault();
    const email = $('errors-email').value.trim();
    const pw = $('errors-password').value;
    if (!email || !pw) return;
    const btn = $('errors-signin-btn');
    btn.disabled = true; btn.textContent = 'נכנס…';
    $('errors-signin-error').hidden = true;
    try {
      await st.src.signIn(email, pw);
      $('errors-password').value = '';
      await enter();
    } catch (err) {
      $('errors-signin-error').textContent = explain(err);
      $('errors-signin-error').hidden = false;
    } finally {
      btn.disabled = false; btn.textContent = 'כניסה';
    }
  });

  $('errors-signout').addEventListener('click', () => signOut());

  $('errors-test').addEventListener('click', async () => {
    const btn = $('errors-test');
    btn.disabled = true;
    try {
      await st.src.insertTest({
        type: 'crash', stage: 'app', message_he: 'תקלת בדיקה מפאנל הניהול', is_test: true,
        raw_message: 'Test alert sent from the admin page', app_version: 'admin',
        user_agent: navigator.userAgent.slice(0, 400), page_url: location.origin + location.pathname,
      });
      if (st.live !== 'live') { toast('תקלת הבדיקה נשלחה', 'החיבור החי לא פעיל כרגע, אז הרשימה נטענת מחדש.'); setTimeout(() => load({ quiet: true }), 800); }
    } catch (err) {
      toast('שליחת הבדיקה נכשלה', explain(err));
    } finally {
      setTimeout(() => { btn.disabled = false; }, 1500);
    }
  });

  const segs = card.querySelectorAll('[data-filter]');
  const syncFilter = () => {
    segs.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.filter === st.filter)));
    $('errors-hide-resolved').checked = st.hideResolved;
  };
  const saveFilter = () => { try { localStorage.setItem(FILTER_KEY, JSON.stringify({ filter: st.filter, hideResolved: st.hideResolved })); } catch (_) { /* ignore */ } };
  segs.forEach((b) => b.addEventListener('click', () => { st.filter = b.dataset.filter; syncFilter(); saveFilter(); render(); }));
  $('errors-hide-resolved').addEventListener('change', (e) => { st.hideResolved = e.target.checked; saveFilter(); render(); });
  syncFilter();

  /* ----- public ----- */
  async function start() {
    if (st.started) return;
    st.started = true;
    if (st.src) { /* again after a lock: same client, so supabase-js keeps one auth instance */ }
    else if (demo) st.src = createDemoErrors();
    else if (!cfg.url || !cfg.anonKey) { setState('off'); return; }
    else if (!self.supabase?.createClient) { setState('ready'); list.replaceChildren(); showMsg('הספרייה של Supabase (admin/vendor/supabase.js) לא נטענה.'); return; }
    else {
      try { st.src = createSupabaseSource(cfg); } catch (err) { setState('ready'); showMsg(explain(err)); return; }
    }
    await enter();
  }

  async function signOut() {
    stopLive();
    st.rows = []; st.nodes.clear(); setUnseen(0);
    $('errors-signout').hidden = true; $('errors-test').hidden = true;
    if (st.src && !st.src.demo) { try { await st.src.signOut(); } catch (_) { /* the local session is gone anyway */ } }
    if (st.src) { setState('signin'); $('errors-who').textContent = ''; }
  }

  // the dashboard's "נעילה": leave Supabase too, and start fresh on the next unlock
  async function lock() {
    await signOut();
    st.started = false;
  }

  return { start, lock };
}
