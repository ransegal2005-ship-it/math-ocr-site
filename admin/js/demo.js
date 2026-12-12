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
