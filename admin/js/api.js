// admin/js/api.js
// גישה ל-API של GoatCounter: קריאה בלבד, עם המפתח של בעל האתר.
//
// The key is sent only to GoatCounter (Authorization: Bearer) and is kept only on this device.
// GoatCounter allows 4 API requests a second and 500 an hour. Requests are therefore sent one at a
// time with a short gap (never a burst), and one that is refused for load is tried once more.
// The dashboard asks for the cheap "hits" list often and the breakdowns rarely: see dashboard.js.

export const SITE_CODE = 'math-graph';
const BASE = `https://${SITE_CODE}.goatcounter.com/api/v0`;
const GAP_MS = 350;          // at most ~3 requests a second
const RETRY_MS = 1500;

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// GoatCounter wants times rounded to the hour, as RFC 3339
function hourISO(date) {
  const d = new Date(date);
  d.setMinutes(0, 0, 0);
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// one queue for the whole page: requests leave one after another
let queue = Promise.resolve();
let lastSent = 0;
function enqueue(task) {
  const run = queue.then(async () => {
    const wait = lastSent + GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastSent = Date.now();
    return task();
  });
  queue = run.catch(() => {});
  return run;
}

export function createApi(token) {
  async function once(url) {
    let res;
    try {
      res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
    } catch (_) {
      // the browser hides the reason; offline, or a refused request without CORS headers
      throw new ApiError(0, navigator.onLine ? 'בקשה ל-GoatCounter לא הצליחה. ננסה שוב בעדכון הבא.' : 'אין חיבור לאינטרנט.');
    }
    if (res.status === 401) throw new ApiError(401, 'המפתח לא נכון או שבוטל.');
    if (res.status === 403) throw new ApiError(403, 'למפתח אין הרשאת "Read statistics". צור מפתח חדש עם ההרשאה הזו.');
    if (res.status === 429) throw new ApiError(429, 'יותר מדי בקשות ל-GoatCounter. ננסה שוב בעדכון הבא.');
    if (!res.ok) throw new ApiError(res.status, `GoatCounter החזיר שגיאה ${res.status}.`);
    return res.json();
  }

  function get(path, params = {}) {
    const url = new URL(BASE + path);
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, v instanceof Date ? hourISO(v) : String(v));
    }
    return enqueue(async () => {
      try {
        return await once(url);
      } catch (err) {
        if (!(err instanceof ApiError) || !(err.status === 0 || err.status === 429) || !navigator.onLine) throw err;
        await sleep(RETRY_MS);
        lastSent = Date.now();
        return once(url);
      }
    });
  }

  return {
    // every path (page views and events) with its count and per-day/hour numbers
    hits: (start, end) => get('/stats/hits', { start, end, limit: 100, group: 'day' }),
    // browsers | systems | sizes | toprefs | locations | languages | campaigns
    breakdown: (page, start, end, limit = 8) => get(`/stats/${page}`, { start, end, limit }),
  };
}
