<!-- README.md -->
# מחשבון גרפי – זיהוי פונקציה מתמונה על המכשיר

האתר סטטי לגמרי: אין שרת, אין מפתחות API. זיהוי הנוסחה מהתמונה רץ בדפדפן של המשתמש.

## מבנה התיקיות

```
/                         ← שורש האתר (מה שעולה ל-Cloudflare Pages / Vercel)
├── index.html            ← האפליקציה (משתמשת ב-js/ocr במקום /api/analyze)
├── manifest.webmanifest  ← התקנה כאפליקציה (PWA)
├── sw.js                 ← עבודה בלי אינטרנט
├── icons/                ← אייקוני האפליקציה
├── js/analytics.js       ← סטטיסטיקת שימוש אנונימית (GoatCounter), כבויה עד שממלאים קוד
├── README.md
└── js/
    └── ocr/              ← מודול ה-OCR המקומי
        ├── config.js               המנועים וסדר הגיבוי, גרסאות מוצמדות, שירות ענן אופציונלי (כבוי)
        ├── math-ocr.js             נקודת הכניסה (window.MathOCR): בחירת מנוע, גיבוי, מטמון, זיהוי
        ├── ocr-worker.js           Web Worker שמריץ את המנועים בלי לתקוע את הממשק
        ├── remote-engine.js        מנוע ענן אופציונלי: זמן קצוב, ניסיון חוזר, ובכל כשל חזרה למכשיר
        ├── preprocess.js           ניקוי צילום טלפון (צללים, משבצות, קווים דקים וחלשים) + בדיקת צורה של b/d ו-e/c
        ├── latex-to-expression.js  LaTeX ← ביטוי שמערכת השרטוט מבינה
        └── fraction-split.js       שבר גדול: קריאת המונה והמכנה בנפרד (מונע "העתקה" של המונה למכנה)
```

אין צורך להוריד קבצי מודל לריפו. המודל נטען מ-Hugging Face ונשמר במטמון של הדפדפן.

התיקייה `api/` (והקובץ `api/analyze.js`) כבר לא בשימוש, ואפשר למחוק אותה. אפשר גם למחוק את משתני הסביבה
`GEMINI_API_KEY`, `GEMINI_MODEL`, `OCR_API_URL` ו-`OCR_PRIMARY` ב-Vercel.

## התקנה כאפליקציה (PWA) ועבודה בלי אינטרנט

- **Android / Chrome / Edge במחשב:** כפתור "התקנה" מופיע בראש הסרגל כשהדפדפן מאפשר להתקין.
- **iPhone / iPad:** כפתור השיתוף ואז "הוספה למסך הבית" (מופיע גם בטיפים שבכפתור ?).

אחרי ההתקנה המחשבון נפתח במסך מלא עם אייקון משלו. אחרי פתיחה אחת עם אינטרנט וזיהוי אחד (או "הורדה מראש"),
הכול עובד גם בלי אינטרנט: העמוד, הגרף והזיהוי.

| קובץ | מה הוא עושה |
|---|---|
| `manifest.webmanifest` | שם, אייקונים, צבעים, RTL ועברית |
| `sw.js` | Service Worker: העמוד ברשת קודם (עדכון מיידי), הקבצים שלנו מהמטמון, קבצי CDN עם גרסה מהמטמון. קבצי המודל נשמרים ב-`transformers-cache` של Transformers.js ולא מועתקים |
| `icons/` | אייקון רגיל, maskable לאנדרואיד ו-apple-touch-icon |

כששמים גרסה חדשה של `sw.js` מעלים את `VERSION` שבראשו, והמטמונים הישנים נמחקים.

## סטטיסטיקת שימוש (GoatCounter)

`js/analytics.js` סופר כניסות ופעולות ושולח ל-[GoatCounter](https://www.goatcounter.com) (חינמי, בלי עוגיות, בלי מידע אישי).
**לא נשלחים תמונות, נוסחאות או שמות**, רק שם האירוע.

הפעלה: יוצרים חשבון ב-goatcounter.com וכותבים את הקוד שבחרתם (החלק שלפני `.goatcounter.com`) ב-`GOATCOUNTER_CODE` שבראש הקובץ.
כל עוד הקוד ריק, שום דבר לא נשלח.

| אירוע (Path) | מה הוא אומר |
|---|---|
| `/` | כניסה לאתר מהדפדפן |
| `/app` | פתיחה מהאפליקציה המותקנת |
| `photo-camera`, `photo-upload`, `photo-drop`, `photo-paste` | תמונה נבחרה (מצלמה, גלריה, גרירה, הדבקה) |
| `photo-cancelled` | ביטלו בחלון סימון האזור |
| `ocr-success`, `ocr-failed` | הזיהוי הצליח / נכשל |
| `plot-as-recognized`, `plot-after-fix` | שורטט כמו שזוהה / אחרי שהמשתמש תיקן (מדד לדיוק הזיהוי) |
| `install-button`, `app-installed` | לחיצה על "התקנה" / האתר הותקן כאפליקציה |

כדי שהכניסות שלכם לא ייספרו: פותחים פעם אחת את האתר עם `#nostats` בסוף הכתובת (שוב כדי לבטל). כניסות מ-localhost לא נספרות.

## פריסה

- **Cloudflare Pages:** Framework preset = None, בלי Build command, ו-Build output directory = `/` (או התיקייה שבה נמצא index.html).
- **Vercel:** Framework = Other, בלי Build command, ו-Output directory = `.`.

כל הנתיבים יחסיים (`./js/ocr/...`), ולכן האתר עובד גם מתוך תת-תיקייה.

## מנועי הזיהוי

| מנוע | מתי | הורדה חד-פעמית | דיוק בבדיקה (ראו למטה) |
|---|---|---|---|
| **TexTeller 3** (ברירת מחדל, "מנוע מדויק") | כל מכשיר שמצליח לטעון אותו | כ-320MB | 3/4 צילומים אמיתיים, 29/30 כתב יד מדומה |
| **Pix2Text MFR 1.5** ("מנוע קל", וגיבוי) | אם TexTeller לא נטען (זיכרון, דפדפן ישן), אם נכשל באמצע זיהוי, או אם המורה בחר "מנוע קל" | כ-120MB | 2/4, 25/30 |
| שירות ענן (כבוי) | רק אם ממלאים `remote.url` ב-config.js | – | – |

הסדר נקבע ב-`engineOrder` שב-config.js. אם מנוע לא מצליח לרוץ במכשיר בגלל זיכרון או דפדפן, המכשיר זוכר את זה
ומתחיל ישר מהמנוע הבא בפעם הבאה. המורה יכול לבחור "מנוע קל" ליד שורת הסטטוס (נשמר במכשיר).

**דעה שנייה:** כש-TexTeller לא מוצא פונקציה, או שהקריאה שלו נראית חשודה (אות גדולה בביטוי, למשל `V(x+4)` במקום
`√(x+4)`), אותה תמונה נקראת גם ב-Pix2Text, והתשובה שלו נבחרת רק אם היא תקינה ולא חשודה. זה קורה לעתים רחוקות,
ולכן ברוב המקרים יורד ורץ רק מנוע אחד.

### חיבור שירות ענן בתשלום בעתיד (Mathpix או אחר)

אין לשים מפתח API באתר (הקבצים ציבוריים). שמים שרת ביניים קטן שמחזיק את המפתח, וממלאים את הכתובת שלו
ב-`remote.url`. לדוגמה, Cloudflare Worker (יש שכבה חינמית) מול Mathpix:

```js
// worker.js (Cloudflare Workers). משתני סביבה: MATHPIX_APP_ID, MATHPIX_APP_KEY, ALLOWED_ORIGIN
export default {
  async fetch(req, env) {
    const cors = { 'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN, 'Access-Control-Allow-Headers': 'Content-Type' };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    const { image } = await req.json();
    const r = await fetch('https://api.mathpix.com/v3/text', {
      method: 'POST',
      headers: { app_id: env.MATHPIX_APP_ID, app_key: env.MATHPIX_APP_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ src: image, formats: ['latex_styled'] }),
    });
    const data = await r.json();
    return Response.json({ latex: data.latex_styled || '' }, { status: r.ok ? 200 : 502, headers: cors });
  },
};
```

אם השירות איטי (מעל `remote.timeoutMs`) או מחזיר שגיאה, יש ניסיון חוזר אחד, ואחריו הזיהוי עובר למנוע שבמכשיר.

### בדיקת הדיוק

הושוו שני המנועים על אותן תמונות, אחרי אותו ניקוי תמונה (`cleanPhoto`), בהרצה אחת בלי תיקונים נוספים:
4 צילומים אמיתיים (הכתום, המשבצות, הסגול עם 4 שנקרא y, והסגול בלי חיתוך), 30 פונקציות של בית ספר בכתב יד
מדומה על נייר משבצות, שורות וכתום, עם תאורה לא אחידה וטשטוש, ו-70 נוסחאות בכתב יד אמיתי (linxy/LaTeX_OCR).
פונקציה נחשבת נכונה אם הגרף שלה זהה לגרף הנכון.

| | צילומים אמיתיים | כתב יד מדומה | כתב יד אמיתי (70) |
|---|---|---|---|
| Pix2Text (המנוע הקודם) | 2/4 | 25/30 | 62/70 |
| TexTeller 3, uint8 | 3/4 | 29/30 | 70/70 |

ובכל הצינור כמו באתר (כמה ניקויים, פיצול שבר, תיקונים לפי הקשר), בדפדפן Chromium:

| | צילומים אמיתיים | כתב יד מדומה | זמן לתמונה (חציון) |
|---|---|---|---|
| Pix2Text (האתר עד עכשיו) | 3/4 | 23/30 | 1.2 שניות (6.4 כשיש שבר) |
| TexTeller בלבד | 3/4 | 28/30 | 4.9 שניות |
| **TexTeller + דעה שנייה מ-Pix2Text (האתר עכשיו)** | **3/4** | **29/30** | 4.8 שניות |

(ייתכן ש-TexTeller ראה את 70 הנוסחאות האחרונות באימון, ולכן המספר הזה פחות חשוב מהשניים הראשונים.)

## מאיפה נטען מה

| מה | מאיפה | גודל |
|---|---|---|
| Transformers.js 4.3.2 | cdn.jsdelivr.net | ~0.6MB |
| מנוע ONNX (WASM) | cdn.jsdelivr.net | ~27MB |
| מודל TexTeller 3 uint8 (onnx-community/TexTeller3-ONNX, commit ed90c61) | huggingface.co | ~320MB |
| מודל Pix2Text MFR 1.5 (strangelab/pix2text-mfr-1.5-onnx-cache, commit e5ab741), רק אם צריך | huggingface.co | ~120MB |

הכול נשמר ב-Cache API של הדפדפן (`transformers-cache`). מהפעם השנייה הטעינה מהירה ועובדת גם בלי אינטרנט.

## רישיונות

| רכיב | רישיון | שימוש מסחרי |
|---|---|---|
| מודל TexTeller 3 (OleehyO) | Apache-2.0 | מותר |
| מודל Pix2Text MFR 1.5 (BreezeDeus) | MIT | מותר. צריך לשמור את הודעת זכויות היוצרים |
| Transformers.js | Apache-2.0 | מותר |
| ONNX Runtime Web | MIT | מותר |

הודעת זכויות היוצרים של המודל: "Copyright (c) 2022 BreezeDeus", בתנאי רישיון MIT.
אפשר להוסיף אותה לעמוד "אודות" או לתחתית האתר.
