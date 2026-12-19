// js/analytics.js
// סטטיסטיקת שימוש אנונימית (GoatCounter): כמה נכנסו, כמה צילומים הועלו, כמה זוהו, כמה התקינו.
//
// Privacy: only counts leave the device. No image, no recognized formula, no cookie, no name.
// GoatCounter itself keeps no personal data (it counts unique visitors from a daily hash that it
// throws away), so there is nothing to ask the students to agree to.
//
// How to turn it on: put the code of your GoatCounter site below (the part before .goatcounter.com).
// Empty = off: nothing is sent and every call here does nothing.
//
// Use from the page:   window.Stats.event('photo-camera', 'צילום במצלמה')
// Owner's own visits:  open the site once with #nostats at the end of the address (again to undo).

const GOATCOUNTER_CODE = 'math-graph';

(() => {
  const endpoint = GOATCOUNTER_CODE ? `https://${GOATCOUNTER_CODE}.goatcounter.com/count` : '';
  const QUEUE_KEY = 'stats-queue';           // events from offline use, sent when the network is back
  const QUEUE_MAX = 40;

  // localStorage can be blocked (private browsing, some in-app browsers): then it reads as empty and
  // writes are dropped, and the page goes on as usual
  const getLS = (k) => { try { return localStorage.getItem(k); } catch (_) { return null; } };
  const setLS = (k, v) => { try { localStorage.setItem(k, v); return true; } catch (_) { return false; } };
  const delLS = (k) => { try { localStorage.removeItem(k); return true; } catch (_) { return false; } };

  // the owner can exclude his own devices: site.../#nostats toggles it on this browser
  if (location.hash === '#nostats') {
    const off = getLS('stats-off') === '1';
    const saved = off ? delLS('stats-off') : setLS('stats-off', '1');
    history.replaceState(null, '', location.pathname + location.search);
    const msg = !saved ? 'הדפדפן הזה לא מאפשר לשמור הגדרות (למשל בגלישה פרטית), ולכן אי אפשר להחריג אותו מהסטטיסטיקה.'
      : off ? 'הסטטיסטיקה הופעלה שוב בדפדפן הזה.' : 'הכניסות שלך מהדפדפן הזה לא ייספרו בסטטיסטיקה.';
    setTimeout(() => alert(msg), 300);
  }

  function disabled() {
    if (!endpoint) return true;
    if (getLS('stats-off') === '1') return true;
    if (location.protocol === 'file:') return true;
    if (/^(localhost|127\.|10\.|192\.168\.|0\.0\.0\.0)/.test(location.hostname)) return true;
    if (navigator.webdriver) return true;    // automated test browsers
    return false;
  }

  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

  function urlFor(hit) {
    const q = new URLSearchParams({
      p: hit.p,
      t: hit.t || '',
      r: hit.r || '',
      e: hit.e ? 'true' : 'false',
      s: String(screen.width || ''),
      rnd: Math.random().toString(36).slice(2, 7),
    });
    return `${endpoint}?${q}`;
  }

  function send(hit) {
    const url = urlFor(hit);
    try { if (navigator.sendBeacon && navigator.sendBeacon(url)) return true; } catch (_) { /* fall back */ }
    const img = new Image();
    img.referrerPolicy = 'no-referrer-when-downgrade';
    img.src = url;
    return true;
  }

  function readQueue() {
    try { return JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]'); } catch (_) { return []; }
  }
  function writeQueue(list) {
    try {
      if (list.length) localStorage.setItem(QUEUE_KEY, JSON.stringify(list.slice(-QUEUE_MAX)));
      else localStorage.removeItem(QUEUE_KEY);
    } catch (_) { /* storage full or blocked: drop it */ }
  }
  function flush() {
    if (disabled() || !navigator.onLine) return;
    const list = readQueue();
    if (!list.length) return;
    writeQueue([]);
    for (const hit of list) send(hit);
  }

  function hit(h) {
    if (disabled()) return;
    if (!navigator.onLine) { writeQueue([...readQueue(), h]); return; }
    send(h);
  }

  // name: short English id (shown as the "path" in GoatCounter), title: Hebrew label shown next to it
  function event(name, title) {
    hit({ p: name, t: title || name, e: true });
  }

  // one page view per opening of the site; an installed app is counted as its own "page"
  function pageview() {
    const inApp = standalone();
    hit({
      p: inApp ? '/app' : '/',
      t: inApp ? 'פתיחה מהאפליקציה המותקנת' : 'כניסה לאתר',
      r: inApp ? '' : document.referrer,
    });
  }

  window.Stats = { event, enabled: () => !disabled() };
  window.addEventListener('online', flush);
  if (document.readyState === 'complete') { pageview(); flush(); }
  else window.addEventListener('load', () => { pageview(); flush(); });
})();
