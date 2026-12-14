// js/errors/translate-he.js
// מתרגם שגיאת JavaScript להסבר קצר בעברית לבעל האתר (לא לתלמיד): מה נשבר ואיפה.
//
// self.ErrorTranslateHe(err, stage) -> string (at most 500 characters)
//   err   = an Error, or any { name, message, stack, details }, or a plain string
//   stage = optional: image | engine | preprocess | ocr | parse | plot | app
// self.ErrorTranslateHe.stageLabel = { image: 'פתיחת התמונה', ... }
//
// Plain classic script, no DOM: also loaded by the admin panel (and by the Node tests).

(() => {
  'use strict';

  const STAGE_LABEL = {
    image: 'פתיחת התמונה',
    engine: 'טעינת מנוע הזיהוי',
    preprocess: 'ניקוי התמונה',
    ocr: 'זיהוי הנוסחה',
    parse: 'המרת הנוסחה לביטוי',
    plot: 'שרטוט הגרף',
    app: 'האתר',
  };

  const MAX = 500;
  const HEBREW = /[֐-׿]/;

  // a name from the message, shown left-to-right inside the Hebrew text
  const q = (s) => `"${String(s).slice(0, 80)}"`;

  function parts(err) {
    if (err == null) return { name: '', message: '', stack: '', details: '', text: '' };
    if (typeof err !== 'object') return { name: '', message: String(err), stack: '', details: '', text: String(err) };
    let name = '', message = '', stack = '', details = '';
    try { name = String(err.name || ''); } catch (_) { /* getter threw */ }
    try { message = String(err.message != null ? err.message : ''); } catch (_) { /* getter threw */ }
    try { stack = String(err.stack || ''); } catch (_) { /* getter threw */ }
    try { details = String(err.details || ''); } catch (_) { /* getter threw */ }
    if (!message && !name) { try { message = String(err); } catch (_) { message = ''; } }
    if (message === '[object Object]') message = '';
    // "Uncaught TypeError: x" (some browsers put the name into the message of an error event)
    const m = /^(?:Uncaught\s+)?((?:[A-Z][A-Za-z]*)?(?:Error|Exception)):\s*([\s\S]*)$/.exec(message);
    if (m && (!name || name === 'Error')) { name = m[1]; message = m[2]; }
    else message = message.replace(/^Uncaught\s+/, '');
    return { name, message, stack, details, text: `${name}: ${message} ${details}` };
  }

  // the first quoted / leading identifier of a message
  function ident(message, re) {
    const m = re.exec(message);
    return m ? m[1] : '';
  }

  function stageNote(stage) {
    return stage && STAGE_LABEL[stage] && stage !== 'app' ? ` (בשלב ${STAGE_LABEL[stage]})` : '';
  }

  function typeError(msg) {
    let m;
    // Chrome: Cannot read properties of undefined (reading 'foo')
    if ((m = /Cannot (read|set) propert(?:y|ies) (?:'([^']*)' )?of (undefined|null)(?: \((?:reading|setting) '([^']*)'\))?/i.exec(msg))) {
      const prop = m[4] || m[2] || '';
      const act = m[1].toLowerCase() === 'set' ? 'לכתוב' : 'לקרוא';
      return `הקוד ניסה ${act} את המאפיין ${q(prop)} מתוך ערך ${m[3]} – משתנה או אובייקט שלא קיבל ערך (אולי אלמנט שלא נמצא בעמוד, או תשובה שחסר בה שדה).`;
    }
    // Firefox: can't access property "foo", x is undefined
    if ((m = /can't access property "([^"]*)",? (.+?) is (undefined|null)/i.exec(msg))) {
      return `הקוד ניסה לקרוא את ${q(m[1])} מתוך ${q(m[2])}, אבל ${q(m[2])} הוא ${m[3]} – משתנה שלא קיבל ערך.`;
    }
    // Safari: undefined is not an object (evaluating 'a.b.c')
    if ((m = /(undefined|null) is not an object \(evaluating '([^']*)'\)/i.exec(msg))) {
      return `הקוד ניסה להשתמש ב-${q(m[2])}, אבל חלק ממנו הוא ${m[1]} – משתנה או אובייקט שלא קיבל ערך.`;
    }
    // Safari: x is not a function. (In 'x()', 'x' is undefined)
    if ((m = /^(.+?) is not a function/i.exec(msg)) || (m = /'([^']+)' is not a function/i.exec(msg))) {
      const name = m[1].replace(/^\(?(?:intermediate value|evaluating)\)?\.?/, '').trim() || m[1];
      return `הקוד קרא ל-${q(name)} כאילו היא פונקציה, אבל היא לא (לא קיימת, או שנדרסה בערך אחר). אולי ספרייה (math.js / Plotly) לא נטענה או שגרסתה השתנתה.`;
    }
    if ((m = /^(.+?) is not a constructor/i.exec(msg))) {
      return `הקוד ניסה ליצור אובייקט עם new ${q(m[1])}, אבל זה לא מחלקה – כנראה ספרייה שלא נטענה או בגרסה אחרת.`;
    }
    if ((m = /^(.+?) is not iterable/i.exec(msg))) {
      return `הקוד ניסה לעבור בלולאה על ${q(m[1])}, אבל זה לא מערך או רשימה (אולי undefined).`;
    }
    // Firefox: x is undefined / x is null / x has no properties
    if ((m = /^(.+?) (?:is (undefined|null)|has no properties)$/i.exec(msg))) {
      return `המשתנה ${q(m[1])} הוא ${m[2] || 'ריק'} – הקוד השתמש בו לפני שקיבל ערך.`;
    }
    if (/Assignment to constant variable|invalid assignment to const/i.test(msg)) {
      const v = ident(msg, /const ['"]?([\w$]+)/i);
      return `הקוד ניסה לשנות משתנה שהוגדר כ-const${v ? ` (${q(v)})` : ''} – באג בקוד.`;
    }
    if (/Cannot convert undefined or null to object|can't convert (undefined|null) to object/i.test(msg)) {
      return 'הקוד העביר undefined או null לפונקציה שמצפה לאובייקט (למשל Object.keys) – נתון חסר.';
    }
    if (/Failed to fetch|NetworkError|Load failed|network/i.test(msg)) return null;   // handled as network
    return `שגיאת טיפוס (TypeError): הקוד השתמש בערך מסוג לא נכון – ${q(msg)}.`;
  }

  function translate(err, stage) {
    const { name, message, stack, text } = parts(err);
    const msg = message.trim();
    const all = `${text}`;
    let note = stageNote(stage);
    let out = null;
    // a real bug in code (not a failure of the network, the device or the picture)
    const bug = /^(TypeError|ReferenceError|SyntaxError|RangeError|InternalError)$/.test(name);
    // which library the code was in when it broke (first frame of the stack)
    const top = (stack.split('\n').find(l => /:\d+:\d+/.test(l)) || '');
    if (/plotly/i.test(top)) note += ' (בתוך הספרייה Plotly – ציור הגרף)';
    else if (/mathjs|math\.js/i.test(top)) note += ' (בתוך הספרייה math.js)';
    else if (/transformers|onnxruntime|ort[.-]/i.test(top)) note += ' (בתוך מנוע הזיהוי – Transformers.js / ONNX)';

    // our own messages are already Hebrew (what the user saw): keep them
    if (HEBREW.test(msg)) out = msg;

    else if (name === 'ErrorLogTest') out = 'בדיקה: שגיאה מכוונת ששלח בעל האתר כדי לוודא שהדיווח עובד. אפשר למחוק.';

    else if (/^Script error\.?$/i.test(msg)) {
      out = 'שגיאה בסקריפט מאתר אחר (למשל ספרייה מ-CDN). הדפדפן מסתיר את הפרטים מטעמי אבטחה, ולכן אין קובץ ושורה. אם זה חוזר – לבדוק את math.js / Plotly / מנוע הזיהוי.';
    }

    else if (name === 'ResourceError') {
      const f = ident(msg, /(?:load|נטען)[^:]*:\s*(\S+)/i) || msg;
      out = `הקובץ ${q(f)} לא נטען – חסר בשרת, נחסם, או שאין אינטרנט. בלעדיו חלק מהאתר לא עובד.`;
    }

    else if (name === 'UnhandledRejection') {
      out = `Promise נדחה ואף אחד לא טיפל בו, והערך שנזרק אינו אובייקט שגיאה: ${q(msg || '(ריק)')}. צריך לחפש איפה חסר catch.`;
    }

    else if (name === 'QuotaExceededError' || /quota|exceeded the quota|NS_ERROR_DOM_QUOTA/i.test(all)) {
      out = 'האחסון של הדפדפן מלא (localStorage / Cache) – לא ניתן היה לשמור נתונים. אצל המשתמש: מקום פנוי במכשיר, או גלישה בסתר.';
    }

    else if (name === 'AbortError' || /operation was aborted|signal is aborted|user aborted a request/i.test(msg)) {
      out = 'פעולה בוטלה באמצע (AbortError) – בדרך כלל בקשת רשת שנעצרה בגלל זמן קצוב או מעבר לדף אחר.';
    }

    // memory first: "Array buffer allocation failed" is a RangeError, "Out of memory" may mention wasm
    else if (/out of memory|\bOOM\b|allocation failed|Array buffer allocation|Cannot allocate|bad_alloc|could not allocate|memory limit/i.test(all)) {
      out = 'אין מספיק זיכרון במכשיר (out of memory) – בדרך כלל מנוע הזיהוי בטלפון חלש או עם הרבה לשוניות פתוחות.';
    }

    else if (!bug && /timed? ?out|timeout|took too long/i.test(msg)) {
      out = `פעולה לקחה יותר מדי זמן ונעצרה (timeout)${/\d+\s*ms/.test(msg) ? ` – ${msg.match(/\d+\s*ms/)[0]}` : ''}. מכשיר איטי, תמונה גדולה, או רשת איטית.`;
    }

    else if (/CORS|Access-Control-Allow-Origin|cross-origin request|blocked by CORS/i.test(all)) {
      out = 'בקשת רשת נחסמה על ידי הדפדפן (CORS) – השרת בצד השני לא מרשה לאתר לקרוא ממנו.';
    }

    else if (!bug && /\b404\b|Not Found|Could not locate file/i.test(msg)) {
      const f = ident(msg, /(https?:\/\/\S+|[\w./-]+\.(?:js|json|onnx|wasm))/i);
      out = `קובץ לא נמצא בשרת (404)${f ? `: ${q(f)}` : ''}. אולי לא הועלה, או שהכתובת / הגרסה השתנו.`;
    }
    else if (!bug && /\b403\b|Forbidden/i.test(msg)) out = 'השרת סירב לתת קובץ (403 – אין הרשאה).';
    else if (!bug && /\b5\d\d\b|Internal Server Error|Bad Gateway|Service Unavailable/i.test(msg)) {
      out = `שגיאה בשרת בצד השני (${(msg.match(/\b5\d\d\b/) || ['5xx'])[0]}) – בדרך כלל זמני.`;
    }

    else if (/Failed to fetch|NetworkError|Load failed|network error|ERR_(?:NETWORK|INTERNET|CONNECTION|NAME_NOT_RESOLVED)|net::|fetch failed|Failed to load/i.test(all)) {
      out = 'בקשת רשת נכשלה – אין אינטרנט, החיבור נקטע, או שהשרת לא זמין (Failed to fetch / Load failed).';
    }

    else if (!bug && /onnx|ort-wasm|InferenceSession|WebAssembly|\bwasm\b|WebGPU|transformers/i.test(all)) {
      out = 'מנוע הזיהוי (ONNX Runtime / WebAssembly) לא הצליח לעלות או לרוץ – דפדפן ישן, מכשיר חלש, או קובץ מודל פגום.';
    }

    else if (!bug && /worker/i.test(all)) {
      out = 'ה-Web Worker של מנוע הזיהוי קרס או לא הצליח לעלות (אולי זיכרון, או שקובץ ocr-worker.js לא נטען).';
    }

    else if (!bug && (name === 'EncodingError' || /source image|(?:cannot|could not) be decoded|createImageBitmap|image.*decod|decod.*image|HEIC|unsupported image/i.test(all))) {
      out = 'הדפדפן לא הצליח לפענח את התמונה (פורמט לא נתמך כמו HEIC, קובץ פגום, או תמונה גדולה מדי).';
    }

    else if (name === 'SecurityError' || /tainted|insecure operation/i.test(msg)) {
      out = 'הדפדפן חסם פעולה מטעמי אבטחה (SecurityError) – למשל קריאת תמונה מאתר אחר מתוך canvas, או אחסון חסום.';
    }

    else if (!bug && (/plotly/i.test(all) || stage === 'plot')) {
      out = `שגיאה בציור הגרף (Plotly): ${q(msg)}.`;
    }

    // math.js parse errors: "Unexpected end of expression (char 5)", "Value expected (char 3)"
    else if ((!bug || name === 'SyntaxError') && /\(char \d+\)|Undefined symbol|Unexpected (?:end of expression|operator|type)|Parenthesis .* expected|Value expected/i.test(msg)) {
      const pos = (msg.match(/\(char (\d+)\)/) || [])[1];
      const sym = ident(msg, /Undefined symbol ([\w$]+)/i);
      out = `math.js לא הצליח לפרש את הביטוי${pos ? ` (בתו ${pos})` : ''}${sym ? ` – סמל לא מוכר ${q(sym)}` : ''}: ${q(msg)}.`;
    }

    else if (name === 'TypeError') out = typeError(msg);

    else if (name === 'ReferenceError') {
      let v;
      if ((v = ident(msg, /^([\w$.]+) is not defined/) || ident(msg, /Can't find variable: ([\w$]+)/i))) {
        out = `הקוד השתמש במשתנה או פונקציה ${q(v)} שלא קיימים – שגיאת כתיב, או קובץ/ספרייה שלא נטענו.`;
      } else if ((v = ident(msg, /(?:Cannot access|can't access lexical declaration) '?"?([\w$]+)/i))) {
        out = `הקוד השתמש במשתנה ${q(v)} לפני השורה שמגדירה אותו (סדר שגוי בקוד).`;
      } else out = `הפניה לשם שלא קיים (ReferenceError): ${q(msg)}.`;
    }

    else if (name === 'SyntaxError') {
      if (/JSON/i.test(msg)) out = 'קריאת JSON נכשלה – הנתונים השמורים או התשובה מהשרת אינם JSON תקין (אולי דף שגיאה HTML במקום קובץ).';
      else if (/import|export|module/i.test(msg)) out = `שגיאה בטעינת מודול JavaScript (import/export): ${q(msg)}. אולי קובץ ישן מעורבב עם חדש.`;
      else out = `שגיאת תחביר בקובץ JavaScript – הקובץ פגום או הועלה חלקית: ${q(msg)}.`;
    }

    else if (name === 'RangeError' || name === 'InternalError') {
      if (/call stack|too much recursion/i.test(msg)) out = 'רקורסיה אינסופית: פונקציה קוראת לעצמה בלי סוף (Maximum call stack size exceeded).';
      else if (/array length/i.test(msg)) out = 'ניסיון ליצור מערך באורך לא חוקי (שלילי או ענק) – כנראה חישוב גודל שהשתבש (למשל תמונה בגודל 0).';
      else if (/toFixed|precision|digits/i.test(msg)) out = 'מספר ספרות לא חוקי בעיגול מספר (toFixed / toPrecision).';
      else out = `ערך מחוץ לטווח המותר (RangeError): ${q(msg)}.`;
    }

    else if (name === 'NotAllowedError') out = 'הדפדפן לא התיר את הפעולה (NotAllowedError) – למשל הרשאה למצלמה או ללוח שנדחתה.';

    if (!out) {
      const where = stage && STAGE_LABEL[stage] && stage !== 'app' ? `בשלב ${STAGE_LABEL[stage]}` : 'באתר';
      out = msg || name
        ? `שגיאה לא צפויה ${where}: ${name ? `${name} – ` : ''}${q(msg || name)}.`
        : `שגיאה לא צפויה ${where}, בלי הודעה.`;
    } else if (!HEBREW.test(msg)) out += note;

    return out.length > MAX ? `${out.slice(0, MAX - 1)}…` : out;
  }

  // never throws: a translation bug must not hide the original error
  function safeTranslate(err, stage) {
    try { return translate(err, stage); }
    catch (_) { return 'שגיאה באתר (לא ניתן היה לתרגם את ההודעה).'; }
  }

  safeTranslate.stageLabel = STAGE_LABEL;
  self.ErrorTranslateHe = safeTranslate;
})();
