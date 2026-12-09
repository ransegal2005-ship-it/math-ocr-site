<!-- README.md -->
# מחשבון גרפי – זיהוי פונקציה מתמונה על המכשיר

האתר סטטי לגמרי: אין שרת, אין מפתחות API. זיהוי הנוסחה מהתמונה רץ בדפדפן של המשתמש.

## מבנה התיקיות

```
/                         ← שורש האתר (מה שעולה ל-Cloudflare Pages / Vercel)
├── index.html            ← האפליקציה (משתמשת ב-js/ocr במקום /api/analyze)
├── README.md
└── js/
    └── ocr/              ← מודול ה-OCR המקומי
        ├── config.js               גרסאות מוצמדות: Transformers.js והמודל
        ├── math-ocr.js             נקודת הכניסה (window.MathOCR): טעינה, מטמון, זיהוי
        ├── ocr-worker.js           Web Worker שמריץ את המודל בלי לתקוע את הממשק
        ├── preprocess.js           ניקוי צילום טלפון (צללים, משבצות, קווים דקים וחלשים) + בדיקת צורה של b/d ו-e/c
        ├── latex-to-expression.js  LaTeX ← ביטוי שמערכת השרטוט מבינה
        └── fraction-split.js       שבר גדול: קריאת המונה והמכנה בנפרד (מונע "העתקה" של המונה למכנה)
```

אין צורך להוריד קבצי מודל לריפו. המודל נטען מ-Hugging Face ונשמר במטמון של הדפדפן.

התיקייה `api/` (והקובץ `api/analyze.js`) כבר לא בשימוש, ואפשר למחוק אותה. אפשר גם למחוק את משתני הסביבה
`GEMINI_API_KEY`, `GEMINI_MODEL`, `OCR_API_URL` ו-`OCR_PRIMARY` ב-Vercel.

## פריסה

- **Cloudflare Pages:** Framework preset = None, בלי Build command, ו-Build output directory = `/` (או התיקייה שבה נמצא index.html).
- **Vercel:** Framework = Other, בלי Build command, ו-Output directory = `.`.

כל הנתיבים יחסיים (`./js/ocr/...`), ולכן האתר עובד גם מתוך תת-תיקייה.

## מאיפה נטען מה

| מה | מאיפה | גודל |
|---|---|---|
| Transformers.js 4.3.2 | cdn.jsdelivr.net | ~0.6MB |
| מנוע ONNX (WASM) | cdn.jsdelivr.net | ~27MB |
| מודל Pix2Text MFR 1.5 (strangelab/pix2text-mfr-1.5-onnx-cache, commit e5ab741) | huggingface.co | ~120MB |

הכול נשמר ב-Cache API של הדפדפן (`transformers-cache`). מהפעם השנייה הטעינה מהירה ועובדת גם בלי אינטרנט.

## רישיונות

| רכיב | רישיון | שימוש מסחרי |
|---|---|---|
| מודל Pix2Text MFR 1.5 (BreezeDeus) | MIT | מותר. צריך לשמור את הודעת זכויות היוצרים |
| Transformers.js | Apache-2.0 | מותר |
| ONNX Runtime Web | MIT | מותר |

הודעת זכויות היוצרים של המודל: "Copyright (c) 2022 BreezeDeus", בתנאי רישיון MIT.
אפשר להוסיף אותה לעמוד "אודות" או לתחתית האתר.
