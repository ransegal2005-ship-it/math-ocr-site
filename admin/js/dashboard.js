// admin/js/dashboard.js
// הפאנל הפרטי: מנעול במפתח, משיכת נתונים מ-GoatCounter, ציור, ורענון אוטומטי עם התראה על פעילות חדשה.
//
// Request budget (GoatCounter allows 500 an hour): the hits list every 30 s = 120/h,
// the 3 breakdowns and the 30-day list every 5 min = 48/h (requests leave one at a time, see api.js), and nothing at all while the tab is hidden.

import { createApi, ApiError, SITE_CODE } from './api.js';
import { createDemoApi } from './demo.js';
import { timeBars, hbars, funnel, table, fmt } from './charts.js';
import { initErrorsPanel } from './errors-panel.js';

const LIVE_MS = 30_000;
const SLOW_MS = 5 * 60_000;
const TOKEN_KEY = 'admin:goatcounter-token';
const PREFS_KEY = 'admin:prefs';

// names the site sends (js/analytics.js, index.html) and what they mean on this page
const ENTRY = ['/', '/app'];
const PHOTO = ['photo-camera', 'photo-upload', 'photo-drop', 'photo-paste'];
const LABELS = {
  '/': 'כניסה לאתר',
  '/app': 'פתיחה מהאפליקציה המותקנת',
  'photo-camera': 'צילום במצלמה',
  'photo-upload': 'העלאה מהגלריה',
  'photo-drop': 'גרירת תמונה',
  'photo-paste': 'הדבקת תמונה',
  'photo-cancelled': 'ביטול בחירת האזור',
  'ocr-success': 'זיהוי הצליח',
  'ocr-failed': 'זיהוי נכשל',
  'plot-as-recognized': 'שורטט בלי תיקון',
  'plot-after-fix': 'שורטט אחרי תיקון',
  'install-button': 'לחיצה על "התקנה"',
  'app-installed': 'האתר הותקן כאפליקציה',
};
const SIZES = { phone: 'טלפון', tablet: 'טאבלט / טלפון גדול', desktop: 'מחשב', desktophd: 'מסך גדול', unknown: 'לא ידוע' };
const RANGES = {
  today: { days: 1, label: 'היום' },
  '7d': { days: 7, label: '7 ימים' },
  '30d': { days: 30, label: '30 ימים' },
};

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const DEMO = params.has('demo');

const state = {
  api: null,
  range: 'today',
  hits: null,            // last /stats/hits answer
  hits30: null,          // last 30 days, for the hour-of-day chart
  prevTodayByPath: null, // today's count per path at the last refresh, to spot new activity
  feed: [],
  liveTimer: 0,
  slowTimer: 0,
  lastSlow: 0,
  newSinceFocus: 0,
  busy: false,
};

/* ---------- prefs ---------- */
function prefs() { try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'); } catch (_) { return {}; } }
function savePrefs(p) { try { localStorage.setItem(PREFS_KEY, JSON.stringify({ ...prefs(), ...p })); } catch (_) { /* ignore */ } }

/* ---------- lock ---------- */
function storedToken() { return localStorage.getItem(TOKEN_KEY) || sessionStorage.getItem(TOKEN_KEY) || ''; }
function forgetToken() { localStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(TOKEN_KEY); }

function showLock(message = '') {
  stopTimers();
  document.body.dataset.view = 'lock';
  $('lock-error').textContent = message;
  $('lock-error').hidden = !message;
  $('token').value = '';
  setTimeout(() => $('token').focus(), 50);
}

async function unlock(token, remember) {
  const api = createApi(token);
  const { start, end } = rangeDates('today');
  await api.hits(start, end);                // throws if the key is wrong
  forgetToken();
  (remember ? localStorage : sessionStorage).setItem(TOKEN_KEY, token);
  start_(api);
}

function start_(api) {
  state.api = api;
  state.prevTodayByPath = null;
  document.body.dataset.view = 'dash';
  $('demo-badge').hidden = !api.demo;
  errorsPanel.start();
  refresh({ slow: true });
  scheduleTimers();
}

/* ---------- dates ---------- */
function rangeDates(key) {
  const end = new Date(); end.setHours(24, 0, 0, 0);          // tomorrow 00:00
  const start = new Date(end); start.setDate(start.getDate() - RANGES[key].days);
  return { start, end };
}
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const dayFmt = new Intl.DateTimeFormat('he-IL', { day: 'numeric', month: 'numeric' });
const dayLong = new Intl.DateTimeFormat('he-IL', { weekday: 'long', day: 'numeric', month: 'long' });
const timeFmt = new Intl.DateTimeFormat('he-IL', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const parseDay = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };

/* ---------- numbers from the hits list ---------- */
function byPath(hits) {
  const m = new Map();
  for (const h of hits) m.set(h.path, h);
  return m;
}
const countOf = (m, paths) => paths.reduce((s, p) => s + (m.get(p)?.count || 0), 0);

function todayCounts(hits) {
  const today = dayKey(new Date());
  const out = new Map();
  for (const h of hits) out.set(h.path, h.stats?.find((s) => s.day === today)?.daily || 0);
  return out;
}

// per day (or per hour of today) for a set of paths
function series(hits, paths, key) {
  const m = byPath(hits);
  const { start } = rangeDates(key);
  if (key === 'today') {
    const today = dayKey(new Date());
    const vals = new Array(24).fill(0);
    for (const p of paths) {
      const st = m.get(p)?.stats?.find((s) => s.day === today);
      st?.hourly?.forEach((v, i) => { vals[i] += v; });
    }
    return { labels: vals.map((_, i) => `${i}:00`), values: vals, tip: (i) => `היום ${i}:00–${i + 1}:00`, every: 3 };
  }
  const days = [];
  for (let i = 0; i < RANGES[key].days; i++) { const d = new Date(start); d.setDate(d.getDate() + i); days.push(d); }
  const values = days.map((d) => {
    const k = dayKey(d);
    return paths.reduce((s, p) => s + (m.get(p)?.stats?.find((x) => x.day === k)?.daily || 0), 0);
  });
  return { labels: days.map((d) => dayFmt.format(d)), values, tip: (i) => dayLong.format(days[i]), every: key === '7d' ? 1 : 5 };
}

function hourProfile(hits, paths) {
  const m = byPath(hits);
  const vals = new Array(24).fill(0);
  for (const p of paths) for (const st of m.get(p)?.stats || []) st.hourly?.forEach((v, i) => { vals[i] += v; });
  return vals;
}

/* ---------- render ---------- */
function setTile(id, value, sub) {
  $(id).textContent = value;
  if (sub !== undefined) $(`${id}-sub`).textContent = sub;
}
const pct = (a, b) => (b ? `${Math.round((a / b) * 100)}%` : '—');

function renderMain() {
  const hits = state.hits?.hits || [];
  const m = byPath(hits);
  const entries = countOf(m, ENTRY);
  const photos = countOf(m, PHOTO);
  const ok = countOf(m, ['ocr-success']);
  const fail = countOf(m, ['ocr-failed']);
  const plotted = countOf(m, ['plot-as-recognized', 'plot-after-fix']);
  const asIs = countOf(m, ['plot-as-recognized']);
  const installs = countOf(m, ['app-installed']);
  const inApp = countOf(m, ['/app']);
  const label = RANGES[state.range].label;

  setTile('k-entries', fmt(entries), inApp ? `${fmt(inApp)} מהן מהאפליקציה המותקנת` : 'כניסות מהדפדפן ומהאפליקציה');
  setTile('k-photos', fmt(photos), entries ? `${pct(photos, entries)} מהנכנסים צילמו או העלו תרגיל` : 'אין עדיין כניסות');
  setTile('k-ocr', pct(ok, ok + fail), ok + fail ? `${fmt(ok)} הצליחו, ${fmt(fail)} נכשלו` : 'אין עדיין זיהויים');
  setTile('k-accuracy', pct(asIs, plotted), plotted ? `${fmt(asIs)} מתוך ${fmt(plotted)} שורטטו בלי לתקן` : 'אין עדיין שרטוטים מתמונה');
  setTile('k-installs', fmt(installs), `${fmt(countOf(m, ['install-button']))} לחצו על "התקנה"`);
  document.querySelectorAll('[data-range-label]').forEach((e) => { e.textContent = label; });

  funnel($('funnel'), [
    { label: 'נכנסו לאתר', value: entries, note: 'כל פתיחה של האתר או של האפליקציה' },
    { label: 'צילמו או העלו תרגיל', value: photos, note: 'מצלמה, גלריה, גרירה או הדבקה' },
    { label: 'הזיהוי הצליח', value: ok, note: 'נמצאה פונקציה בתמונה' },
    { label: 'שורטט גרף', value: plotted, note: 'הגיעו עד הגרף' },
  ]);

  const s = series(hits, ENTRY, state.range);
  timeBars($('chart-entries'), {
    labels: s.labels, values: s.values, tipTitle: s.tip, tickEvery: s.every, unit: 'כניסות',
    ariaLabel: `כניסות ${label}`, emptyText: 'אין כניסות בטווח הזה',
  });
  $('chart-entries-title').textContent = state.range === 'today' ? 'כניסות היום לפי שעה' : `כניסות לפי יום, ${label}`;

  table($('events-table'), ['פעולה', 'שם באתר', 'כמה'],
    hits.map((h) => [LABELS[h.path] || h.title || h.path, h.path, h.count]));
}

// "when do they use it": always the last 30 days, so a quiet today still shows the pattern
function renderHours(hits30) {
  const prof = hourProfile(hits30, ENTRY);
  const peak = prof.indexOf(Math.max(...prof));
  timeBars($('chart-hours'), {
    labels: prof.map((_, i) => `${i}`), values: prof, tipTitle: (i) => `בין ${i}:00 ל-${i + 1}:00`, tickEvery: 3, unit: 'כניסות',
    ariaLabel: 'שעות שימוש ב-30 הימים האחרונים', emptyText: 'אין נתונים',
  });
  $('hours-note').textContent = prof[peak] ? `שעת השיא: ${peak}:00–${peak + 1}:00. בבוקר זה לרוב שיעור בכיתה, ובערב שיעורי בית.` : '';
}

function renderSlow(sizes, systems, refs) {
  hbars($('devices'), {
    rows: (sizes?.stats || []).map((r) => ({ label: SIZES[r.id] || SIZES[r.name] || r.name, value: r.count })),
    emptyText: 'אין נתונים',
  });
  hbars($('systems'), { rows: (systems?.stats || []).map((r) => ({ label: r.name || 'לא ידוע', value: r.count })), emptyText: 'אין נתונים' });
  hbars($('refs'), {
    rows: (refs?.stats || []).map((r) => ({ label: r.name ? r.name : 'כניסה ישירה (קישור שמור, וואטסאפ באפליקציה, QR)', value: r.count })),
    emptyText: 'אין נתונים',
  });
}

/* ---------- live activity ---------- */
function diffActivity(hits) {
  const now = todayCounts(hits);
  const prev = state.prevTodayByPath;
  state.prevTodayByPath = now;
  if (!prev) return;
  const parts = [];
  let entriesNew = 0;
  for (const [path, n] of now) {
    const d = n - (prev.get(path) || 0);
    if (d <= 0) continue;
    if (ENTRY.includes(path)) entriesNew += d;
    parts.push(`${d > 1 ? `${d}× ` : ''}${LABELS[path] || path}`);
  }
  if (!parts.length) return;
  const item = { at: new Date(), text: parts.join(' · ') };
  state.feed.unshift(item);
  state.feed = state.feed.slice(0, 30);
  renderFeed();
  toast(entriesNew ? `${entriesNew > 1 ? `${entriesNew} משתמשים חדשים נכנסו` : 'משתמש חדש נכנס'}` : 'פעילות חדשה באתר', item.text);
  if (document.hidden) {
    state.newSinceFocus += parts.length;
    document.title = `(${state.newSinceFocus}) פאנל ניהול`;
    notify(item.text);
  }
}

function renderFeed() {
  const list = $('feed');
  if (!state.feed.length) {
    list.replaceChildren(Object.assign(document.createElement('li'), { className: 'empty', textContent: 'עדיין אין פעילות חדשה מאז שהפאנל נפתח. כל כניסה או צילום יופיעו כאן.' }));
    return;
  }
  list.replaceChildren(...state.feed.map((f) => {
    const li = document.createElement('li');
    const t = document.createElement('time');
    t.textContent = timeFmt.format(f.at);
    const span = document.createElement('span');
    span.textContent = f.text;
    li.append(t, span);
    return li;
  }));
}

let toastTimer = 0;
function toast(title, text) {
  const t = $('toast');
  $('toast-title').textContent = title;
  $('toast-text').textContent = text;
  t.hidden = false;
  t.classList.remove('show'); void t.offsetWidth; t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 6000);
}

function notify(text, title = 'פעילות חדשה במחשבון הגרפי', tag = 'site-activity') {
  if (!prefs().notify || !('Notification' in window) || Notification.permission !== 'granted') return;
  try { new Notification(title, { body: text, tag, icon: './icons/icon-192.png' }); } catch (_) { /* some browsers only allow it from a service worker */ }
}

// the live error alerts card shares the toast and the browser notifications
const errorsPanel = initErrorsPanel({ toast, notify, demo: DEMO });

/* ---------- refresh loop ---------- */
async function refresh({ slow = false } = {}) {
  if (!state.api || state.busy) return;
  state.busy = true;
  $('status').dataset.state = 'loading';
  $('status-text').textContent = 'מעדכן…';
  try {
    const { start, end } = rangeDates(state.range);
    // today's numbers are needed for "new activity" whatever range is shown
    const [hits, todayHits] = await Promise.all([
      state.api.hits(start, end),
      state.range === 'today' ? null : state.api.hits(...Object.values(rangeDates('today'))),
    ]);
    state.hits = hits;
    renderMain();
    diffActivity((todayHits || hits).hits || []);

    let partial = '';
    if (slow || Date.now() - state.lastSlow > SLOW_MS) {
      // the breakdowns are extras: if they fail, the main numbers stay and they are retried next time
      try {
        const opt = [start, end];
        const [sizes, systems, refs, hits30] = await Promise.all([
          state.api.breakdown('sizes', ...opt),
          state.api.breakdown('systems', ...opt),
          state.api.breakdown('toprefs', ...opt),
          state.range === '30d' ? hits : state.api.hits(...Object.values(rangeDates('30d'))),
        ]);
        renderSlow(sizes, systems, refs);
        state.hits30 = hits30.hits || [];
        renderHours(state.hits30);
        state.lastSlow = Date.now();
      } catch (err) {
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) throw err;
        state.lastSlow = 0;
        partial = ' · חלק מהגרפים ייטענו בעדכון הבא';
      }
    }
    $('status').dataset.state = 'live';
    $('status-text').textContent = `מעודכן · ${timeFmt.format(new Date())}${partial}`;
  } catch (err) {
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      forgetToken();
      showLock(err.message);
    } else {
      $('status').dataset.state = 'error';
      $('status-text').textContent = err.message || 'שגיאה בעדכון';
    }
  } finally {
    state.busy = false;
  }
}

function stopTimers() { clearInterval(state.liveTimer); state.liveTimer = 0; }
function scheduleTimers() {
  stopTimers();
  state.liveTimer = setInterval(() => { if (!document.hidden) refresh(); }, LIVE_MS);
}
// a hidden tab sends nothing; it catches up the moment it is shown again
document.addEventListener('visibilitychange', () => {
  if (document.hidden || document.body.dataset.view !== 'dash') return;
  state.newSinceFocus = 0;
  document.title = 'פאנל ניהול – מחשבון גרפי';
  refresh();
});
// keep the "new activity" check going in a background tab, but slower (every 2 min)
setInterval(() => { if (document.hidden && document.body.dataset.view === 'dash') refresh(); }, 120_000);

/* ---------- controls ---------- */
function setRange(key) {
  state.range = key;
  savePrefs({ range: key });
  document.querySelectorAll('[data-range]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.range === key)));
  refresh({ slow: true });
}

function wire() {
  $('site-link').textContent = `${SITE_CODE}.goatcounter.com`;
  $('site-link').href = `https://${SITE_CODE}.goatcounter.com`;
  $('token-help-link').href = `https://${SITE_CODE}.goatcounter.com/user/api`;

  $('lock-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const token = $('token').value.trim();
    if (!token) return;
    const btn = $('unlock-btn');
    btn.disabled = true; btn.textContent = 'בודק…';
    try {
      await unlock(token, $('remember').checked);
    } catch (err) {
      $('lock-error').textContent = err.message || 'לא הצלחתי להתחבר.';
      $('lock-error').hidden = false;
    } finally {
      btn.disabled = false; btn.textContent = 'כניסה לפאנל';
    }
  });

  $('lock-btn').addEventListener('click', async () => {
    forgetToken();
    await errorsPanel.lock();             // signs out of Supabase as well
    state.api = null;
    state.feed = [];
    if (DEMO) { location.href = location.pathname; return; }
    showLock('');
  });
  $('refresh-btn').addEventListener('click', () => refresh({ slow: true }));
  document.querySelectorAll('[data-range]').forEach((b) => b.addEventListener('click', () => setRange(b.dataset.range)));

  const nb = $('notify-btn');
  const syncNotify = () => nb.setAttribute('aria-pressed', String(!!prefs().notify && 'Notification' in window && Notification.permission === 'granted'));
  if (!('Notification' in window)) nb.hidden = true;
  nb.addEventListener('click', async () => {
    if (prefs().notify && Notification.permission === 'granted') { savePrefs({ notify: false }); syncNotify(); return; }
    const p = await Notification.requestPermission();
    savePrefs({ notify: p === 'granted' });
    syncNotify();
    if (p !== 'granted') toast('ההתראות חסומות', 'אפשר לאשר אותן בהגדרות האתר בדפדפן.');
  });
  syncNotify();

  let rt = 0;
  window.addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => { if (state.hits) renderMain(); if (state.hits30) renderHours(state.hits30); }, 150); });
  $('toast-close').addEventListener('click', () => { $('toast').hidden = true; });
}

/* ---------- start ---------- */
wire();
renderFeed();
const saved = prefs().range;
if (saved && RANGES[saved]) state.range = saved;
document.querySelectorAll('[data-range]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.range === state.range)));

if (DEMO) start_(createDemoApi());
else if (storedToken()) start_(createApi(storedToken()));
else showLock('');
