// js/ocr/remote-engine.js
// מנוע זיהוי בענן (אופציונלי, כבוי כברירת מחדל). מופעל רק כשממלאים remote.url ב-config.js.
// Optional cloud recognizer. Off while OCR_CONFIG.remote.url is empty.
//
// The site is static, so an API key can never sit in it. Put a small proxy of your own between the site
// and the paid service (Mathpix, or any other): the proxy holds the key and answers in this format:
//   POST <remote.url>   body: { "image": "data:image/png;base64,..." }   ->   { "latex": "..." }
// (README.md has a 20-line Cloudflare Worker that does this for Mathpix.)
//
// Every failure (timeout, 4xx/5xx, a broken answer) is thrown as an Error with .remote = true;
// math-ocr.js then falls back to the engines on the device, so the teacher always gets an answer.

/**
 * @param {HTMLCanvasElement} canvas  the cleaned picture
 * @param {{ url: string, timeoutMs: number, retries: number }} cfg
 * @returns {Promise<{ latex: string, ms: number }>}
 */
export async function recognizeRemote(canvas, cfg) {
  const image = canvas.toDataURL('image/png');
  let lastErr = null;
  for (let attempt = 0; attempt <= (cfg.retries || 0); attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs || 8000);
    const t0 = performance.now();
    try {
      const res = await fetch(cfg.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        lastErr = remoteError(`HTTP ${res.status}`);
        if (res.status >= 400 && res.status < 500 && res.status !== 429) break;   // our request is wrong: no retry
        continue;
      }
      const data = await res.json();
      if (!data || typeof data.latex !== 'string' || !data.latex.trim()) { lastErr = remoteError('empty answer'); continue; }
      return { latex: data.latex, ms: Math.round(performance.now() - t0) };
    } catch (e) {
      lastErr = remoteError(e && e.name === 'AbortError' ? `timeout ${cfg.timeoutMs}ms` : (e && e.message) || String(e));
    } finally {
      clearTimeout(timer);
    }
    if (attempt < (cfg.retries || 0)) await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
  }
  throw lastErr || remoteError('failed');
}

function remoteError(details) {
  const e = new Error('remote recognizer failed');
  e.remote = true;
  e.details = details;
  return e;
}
