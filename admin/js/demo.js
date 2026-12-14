// admin/js/demo.js
// נתוני דוגמה (admin/?demo): לראות את הפאנל בלי מפתח ובלי לגעת בנתונים האמיתיים.
// Same shapes as the GoatCounter API answers; every refresh adds a few made-up visits,
// so the "new activity" toast and the live feed can be seen working.

const PATHS = [
  { path: '/', title: 'כניסה לאתר', event: false, w: 1 },
  { path: '/app', title: 'פתיחה מהאפליקציה המותקנת', event: false, w: 0.18 },
  { path: 'photo-camera', title: 'צילום במצלמה', event: true, w: 0.42 },
  { path: 'photo-upload', title: 'העלאה מהגלריה', event: true, w: 0.2 },
  { path: 'photo-paste', title: 'הדבקת תמונה', event: true, w: 0.03 },
  { path: 'photo-cancelled', title: 'ביטול בחירת האזור', event: true, w: 0.05 },
  { path: 'ocr-success', title: 'זיהוי הצליח', event: true, w: 0.5 },
  { path: 'ocr-failed', title: 'זיהוי נכשל', event: true, w: 0.09 },
  { path: 'plot-as-recognized', title: 'שורטט בלי תיקון', event: true, w: 0.36 },
  { path: 'plot-after-fix', title: 'שורטט אחרי תיקון של המשתמש', event: true, w: 0.1 },
  { path: 'install-button', title: 'לחיצה על כפתור ההתקנה', event: true, w: 0.04 },
  { path: 'app-installed', title: 'האתר הותקן כאפליקציה', event: true, w: 0.025 },
];

// school-day shape: lessons in the morning, homework in the evening
const HOUR_SHAPE = [0, 0, 0, 0, 0, 0, 0.1, 0.4, 1.2, 1.5, 1.3, 1.1, 0.9, 0.7, 0.5, 0.6, 0.8, 1, 1.1, 1.2, 1.1, 0.7, 0.3, 0.1];

function seeded(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

export function createDemoApi() {
  // fixed history for the past 60 days, generated once
  const rnd = seeded(20261212);
  const history = new Map();               // day -> path -> hourly[24]
  const today = new Date(); today.setHours(0, 0, 0, 0);
  for (let back = 60; back >= 0; back--) {
    const d = new Date(today); d.setDate(d.getDate() - back);
    const weekend = d.getDay() === 5 || d.getDay() === 6;
    const base = (weekend ? 9 : 26) * (0.7 + rnd() * 0.6) * (1 + (60 - back) / 90);
    const perPath = new Map();
    for (const p of PATHS) {
      const hourly = HOUR_SHAPE.map((h, hr) => {
        if (back === 0 && hr > new Date().getHours()) return 0;
        const mean = (base * p.w * h) / 12;
        return Math.max(0, Math.round(mean + (rnd() - 0.5) * mean * 1.2));
      });
      perPath.set(p.path, hourly);
    }
    // keep the funnel believable: recognitions <= photos, plots <= successful recognitions
    for (let hr = 0; hr < 24; hr++) {
      const g = (k) => perPath.get(k)[hr];
      const set = (k, v) => { perPath.get(k)[hr] = v; };
      const photos = g('photo-camera') + g('photo-upload') + g('photo-paste');
      set('ocr-success', Math.min(g('ocr-success'), Math.round(photos * 0.85)));
      set('ocr-failed', Math.min(g('ocr-failed'), photos - g('ocr-success')));
      set('plot-as-recognized', Math.min(g('plot-as-recognized'), g('ocr-success')));
      set('plot-after-fix', Math.min(g('plot-after-fix'), g('ocr-success') - g('plot-as-recognized')));
      set('/', Math.max(g('/'), photos));
    }
    history.set(dayKey(d), perPath);
  }

  // live: each refresh adds a visit or two to today, sometimes with a photo
  function tick() {
    const t = history.get(dayKey(new Date()));
    if (!t) return;
    const hr = new Date().getHours();
    const add = (path, n = 1) => { t.get(path)[hr] += n; };
    if (Math.random() < 0.85) add('/');
    if (Math.random() < 0.55) {
      add(Math.random() < 0.7 ? 'photo-camera' : 'photo-upload');
      if (Math.random() < 0.85) { add('ocr-success'); add(Math.random() < 0.8 ? 'plot-as-recognized' : 'plot-after-fix'); } else add('ocr-failed');
    }
    if (Math.random() < 0.08) add('app-installed');
  }

  function daysIn(start, end) {
    const out = [];
    const d = new Date(start); d.setHours(0, 0, 0, 0);
    while (d < end) { out.push(dayKey(d)); d.setDate(d.getDate() + 1); }
    return out;
  }

  const wait = (v) => new Promise((r) => setTimeout(() => r(v), 120));

  return {
    demo: true,
    async hits(start, end) {
      tick();
      const days = daysIn(start, end);
      const hits = PATHS.map((p, i) => {
        const stats = days.map((day) => {
          const hourly = (history.get(day)?.get(p.path) || new Array(24).fill(0)).slice();
          return { day, hourly, daily: hourly.reduce((a, b) => a + b, 0) };
        });
        return {
          path_id: i + 1, path: p.path, title: p.title, event: p.event,
          count: stats.reduce((a, s) => a + s.daily, 0), max: Math.max(...stats.map((s) => s.daily)), stats,
        };
      }).sort((a, b) => b.count - a.count);
      return wait({ hits, total: hits[0].count, more: false });
    },
    async breakdown(page, start, end) {
      const days = Math.max(1, daysIn(start, end).length);
      const k = days * 22;
      const sets = {
        sizes: [['phone', 0.64], ['tablet', 0.06], ['desktop', 0.27], ['desktophd', 0.02], ['unknown', 0.01]],
        systems: [['Android', 0.41], ['iOS', 0.27], ['Windows', 0.22], ['Chrome OS', 0.06], ['macOS', 0.04]],
        toprefs: [['', 0.55], ['WhatsApp', 0.21], ['Google', 0.12], ['classroom.google.com', 0.08], ['facebook.com', 0.04]],
        browsers: [['Chrome', 0.62], ['Safari', 0.26], ['Edge', 0.08], ['Firefox', 0.04]],
      };
      const stats = (sets[page] || []).map(([name, w]) => ({ id: name, name, count: Math.round(k * w) }));
      return wait({ stats, more: false });
    },
  };
}

/* ---------- error alerts (the "התראות תקלה חיות" card) ---------- */
// Same row shape as the Supabase table error_logs (supabase/error_logs.sql), and the same interface as
// the Supabase source in errors-panel.js. Every ~25 s a made-up alert "arrives", so the entry animation,
// the badge and the toast can be seen without a database.

const UA = {
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  android: 'Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  windows: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  chromebook: 'Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
  ipad: 'Mozilla/5.0 (iPad; CPU OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.6778.73 Mobile/15E148 Safari/604.1',
};
const SITE = 'https://example.github.io/math-ocr-site/';
const sid = () => Math.random().toString(36).slice(2, 12);

const ERROR_SAMPLES = [
  {
    type: 'crash', stage: 'preprocess', message_he: 'הקוד קרס בזמן ניקוי התמונה: ניסה לקרוא נתון שלא קיים',
    raw_message: "TypeError: Cannot read properties of undefined (reading 'length')",
    stack: "TypeError: Cannot read properties of undefined (reading 'length')\n    at otsuThreshold (js/ocr/preprocess.js:412:23)\n    at binarize (js/ocr/preprocess.js:377:15)\n    at preprocess (js/ocr/preprocess.js:96:9)\n    at runModel (js/ocr/math-ocr.js:241:18)\n    at async recognize (js/ocr/math-ocr.js:402:20)",
    file: 'js/ocr/preprocess.js', line: 412, col: 23, function_name: 'otsuThreshold', engine: 'texteller', user_agent: UA.iphone,
  },
  {
    type: 'crash', stage: 'engine', message_he: 'הורדת מנוע הזיהוי נכשלה: אין חיבור לאינטרנט או שהחיבור נקטע',
    raw_message: 'TypeError: Failed to fetch',
    stack: 'TypeError: Failed to fetch\n    at load (js/ocr/ocr-worker.js:52:28)\n    at async onmessage (js/ocr/ocr-worker.js:140:7)',
    file: 'js/ocr/ocr-worker.js', line: 52, col: 28, function_name: 'load', engine: 'texteller', user_agent: UA.android,
  },
  {
    type: 'ocr_fail', stage: 'ocr', message_he: 'לא זוהתה נוסחה בתמונה',
    raw_message: 'empty result from model', recognized_text: '', latex: '', engine: 'pix2text', user_agent: UA.chromebook,
  },
  {
    type: 'ocr_corrected', stage: 'parse', message_he: 'המשתמש תיקן את הנוסחה שזוהתה לפני השרטוט',
    recognized_text: 'y=cx^2', corrected_text: 'y=ex^2', latex: 'y=c x^{2}', engine: 'texteller', user_agent: UA.windows,
  },
  {
    type: 'crash', stage: 'parse', message_he: 'המרת הנוסחה לביטוי נכשלה: סוגריים לא מאוזנים',
    raw_message: "SyntaxError: Unexpected token ')' at position 7",
    stack: "SyntaxError: Unexpected token ')' at position 7\n    at readGroup (js/ocr/latex-to-expression.js:188:11)\n    at latexToExpression (js/ocr/latex-to-expression.js:61:14)",
    file: 'js/ocr/latex-to-expression.js', line: 188, col: 11, function_name: 'readGroup', latex: '\\frac{1}{x})+2', engine: 'pix2text', user_agent: UA.ipad,
  },
  {
    type: 'ocr_fail', stage: 'image', message_he: 'התמונה גדולה מדי לפתיחה במכשיר הזה',
    raw_message: 'EncodingError: The source image cannot be decoded.', user_agent: UA.iphone,
  },
  {
    type: 'ocr_corrected', stage: 'parse', message_he: 'המשתמש תיקן את הנוסחה שזוהתה לפני השרטוט',
    recognized_text: 'y=2x+l', corrected_text: 'y=2x+1', latex: 'y=2x+l', engine: 'texteller', user_agent: UA.android,
  },
  {
    type: 'crash', stage: 'plot', message_he: 'שרטוט הגרף נעצר: חישוב אינסופי בנקודה קרובה לאפס',
    raw_message: 'RangeError: Maximum call stack size exceeded',
    stack: 'RangeError: Maximum call stack size exceeded\n    at refine (index.html:1184:17)\n    at refine (index.html:1191:9)\n    at refine (index.html:1191:9)',
    file: 'index.html', line: 1184, col: 17, function_name: 'refine', user_agent: UA.windows,
  },
];

export function createDemoErrors() {
  let nextId = 1000;
  const now = Date.now();
  const ago = [2, 9, 38, 130, 300, 545, 1210, 2950];          // minutes
  let rows = ERROR_SAMPLES.map((s, i) => row(s, now - ago[i] * 60_000, { resolved: i === 6 }));
  // one old test row, as the owner would have after trying the test button
  rows.push(row({ type: 'crash', stage: 'app', message_he: 'תקלת בדיקה מפאנל הניהול', user_agent: UA.windows }, now - 3 * 86_400_000, { is_test: true, resolved: true }));
  rows.sort((a, b) => b.created_at.localeCompare(a.created_at));

  function row(s, at, extra = {}) {
    return {
      id: nextId++, created_at: new Date(at).toISOString(), stage: null, raw_message: null, stack: null, file: null, line: null, col: null,
      function_name: null, recognized_text: null, corrected_text: null, latex: null, engine: null, app_version: '2026.12.1',
      session_id: sid(), page_url: SITE, is_test: false, resolved: false, ...s, ...extra,
    };
  }

  let listener = null;
  let timer = 0;
  const emit = (e) => listener?.onEvent(e);
  const wait = (v) => new Promise((r) => setTimeout(() => r(v), 150));

  return {
    demo: true,
    async session() { return { user: { email: 'demo@example.com' } }; },
    async signIn() {}, async signOut() {},
    async isAdmin() { return true; },
    async list(limit) { return wait(rows.slice(0, limit).map((r) => ({ ...r }))); },
    subscribe(handlers) {
      listener = handlers;
      setTimeout(() => handlers.onStatus('live'), 300);
      let k = 0;
      timer = setInterval(() => {
        const s = ERROR_SAMPLES[[0, 3, 2, 1, 4][k++ % 5]];
        const r = row(s, Date.now(), { session_id: sid() });
        rows.unshift(r);
        emit({ type: 'INSERT', row: { ...r } });
      }, 25_000);
      return () => { clearInterval(timer); listener = null; };
    },
    async setResolved(id, resolved) {
      const r = rows.find((x) => x.id === id);
      if (r) { r.resolved = resolved; setTimeout(() => emit({ type: 'UPDATE', row: { ...r } }), 200); }
      return wait();
    },
    async remove(id) {
      rows = rows.filter((x) => x.id !== id);
      setTimeout(() => emit({ type: 'DELETE', old: { id } }), 200);
      return wait();
    },
    async insertTest(fields) {
      const r = row(fields, Date.now());
      rows.unshift(r);
      setTimeout(() => emit({ type: 'INSERT', row: { ...r } }), 400);   // like the round trip through Realtime
      return wait();
    },
  };
}
