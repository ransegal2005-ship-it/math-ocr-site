// admin/js/api.js
// גישה ל-API של GoatCounter: קריאה בלבד, עם המפתח של בעל האתר.
//
// The key is sent only to GoatCounter (Authorization: Bearer) and is kept only on this device.
// GoatCounter limits API use to 4 requests a second and 500 an hour, so the dashboard asks for the
// cheap "hits" list often and the breakdowns (devices, systems, referrers) rarely: see dashboard.js.

export const SITE_CODE = 'math-graph';
const BASE = `https://${SITE_CODE}.goatcounter.com/api/v0`;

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

export function createApi(token) {
  async function get(path, params = {}) {
    const url = new URL(BASE + path);
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, v instanceof Date ? hourISO(v) : String(v));
    }
    let res;
    try {
      res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' });
    } catch (_) {
      throw new ApiError(0, 'אין חיבור לאינטרנט או ש-GoatCounter לא זמין.');
    }
    if (res.status === 401 || res.status === 403) throw new ApiError(res.status, 'המפתח לא נכון, בוטל, או שאין לו הרשאת "Read statistics".');
    if (res.status === 429) throw new ApiError(429, 'יותר מדי בקשות ל-GoatCounter. ננסה שוב בעוד דקה.');
    if (!res.ok) throw new ApiError(res.status, `GoatCounter החזיר שגיאה ${res.status}.`);
    return res.json();
  }

  return {
    // every path (page views and events) with its count and per-day/hour numbers
    hits: (start, end) => get('/stats/hits', { start, end, limit: 100, group: 'day' }),
    // browsers | systems | sizes | toprefs | locations | languages | campaigns
    breakdown: (page, start, end, limit = 8) => get(`/stats/${page}`, { start, end, limit }),
  };
}
