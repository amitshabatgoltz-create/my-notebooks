// 🔒 השרת של ה-AI: כל בקשה ל-Gemini עוברת כאן. השרת בודק מי שואל וכמה הוא כבר שאל היום,
// ורק אז שולח ל-Gemini. לתלמיד אין דרך לשנות את המונה כאן – הוא נשמר ב-aiQuota/{uid},
// ולכללים של Firestore אין שום הרשאה לשם (רק השרת יכול לכתוב).
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { defineSecret } = require('firebase-functions/params');
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const crypto = require('crypto');

initializeApp();
const db = getFirestore();
const GEMINI_KEY = defineSecret('GEMINI_API_KEY');
// (27.12.2026, עמית) ספק שני: OpenAI. המפתח נשמר רק כאן: firebase functions:secrets:set OPENAI_API_KEY. מי עונה נקבע ב-config/ai.provider (ראו onOpenai)
const OPENAI_KEY = defineSecret('OPENAI_API_KEY');
const oai = require('./openai');

// כמה בקריאות ל-AI מותר ביום לכל סוג. זה קצת יותר מהמכסה שרואים באתר,
// כי פעולה אחת לפעמים צריכה כמה קריאות (ניסיון חוזר, בדיקה כפולה של תמונה).
const LIMIT = { chat: 32, sum: 6, qa: 8, pr: 8, fc: 8, ocr: 14, imp: 30, img: 4 };
// יצירת תמונות: מנסים לפי הסדר עד שאחד עובד (שמות של מודלים משתנים מדי פעם)
const IMAGE_MODELS = ['gemini-2.5-flash-image', 'gemini-3.1-flash-image-preview', 'gemini-2.0-flash-preview-image-generation'];
const PER_MINUTE = 10;              // לכל משתמש, כל הסוגים יחד
// כל האתר יחד: ל-Gemini החינמי יש 15 בקשות בדקה לכל הפרויקט. שומרים מקום אחד ביטחון.
// בקשה שאין לה מקום בדקה הזו מחכה (תור) עד הדקה הבאה, ולא נכשלת מיד.
// תקרה יומית לכל האתר יחד: מעליה ה-AI לא עונה עד חצות (בעל האתר לא מוגבל). שומרת שהעלות לא תעבור סכום קבוע
const SITE_DAY_CAP = +process.env.AI_SITE_DAY_CAP || 250;   // (11.12.2026, עמית) ירד מ-500 ל-250
const GLOBAL_PER_MIN = +process.env.AI_GLOBAL_PER_MIN || 14, QUEUE_WAIT_MS = +process.env.AI_QUEUE_WAIT_MS || 25000;
const MODELS = ['gemini-3.5-flash-lite'];
const ALT_LITE = ['gemini-3.1-flash-lite', 'gemini-3.1-flash-lite'];   // (24.11.2026: gemini-flash-lite-latest מחזיר 404)
const DOWN = { HIGH: 'MEDIUM', MEDIUM: 'LOW', LOW: 'LOW', MINIMAL: 'MINIMAL' };   // גיבוי כשהמודל הרגיל עמוס (503) – שרת אחר אצל גוגל, מכסה נפרדת               // המודל של כולם (גם של בעל האתר)
// תמונה לטקסט (מצב "מדויק"): המודל החזק קורא כתב יד הרבה יותר טוב. ל-Flash יש מכסה קטנה (20 ביום לכל הפרויקט),
// אז סופרים כאן, ואחרי OCR_FLASH_DAY ביום – או אם Gemini אומר שנגמר – עוברים לבד ל-Lite
// Flash גם לשאלות קשות (עוזר, שאלונים, תרגול, סיכום) – כל עוד נשארה מכסה חינמית היום. משאירים ל-OCR לפחות 6 ביום
const FLASH_KINDS = ['chat', 'qa', 'pr', 'sum'], FLASH_SMART_DAY = 12, FLASH_SMART_USER = 3;
let flashDead = -1;   // היום (israelDay) שבו Flash כבר החזיר 429 – לא מנסים שוב עד מחר
// (11.12.2026, עמית) עוד מודלים חזקים כגיבוי: לכל מודל של גוגל יש מכסה חינמית נפרדת. כשנגמר ל-3.5 Flash – עוברים ל-3 Flash ואז ל-2.5 Flash, ורק אז ל-Lite.
// לכל מודל גיבוי תקרה יומית משלו לכל האתר (aiQuota/_site.strongUse), כדי שגם אם המפתח בתשלום – העלות נשארת קטנה
const STRONG_ALT = ['gemini-3-flash-preview', 'gemini-2.5-flash'], STRONG_ALT_DAY = +process.env.AI_STRONG_ALT_DAY || 18;
const strongDead = {};   // מודל גיבוי → היום שבו הוא החזיר 429/404
const isStrong = m => m === OCR_MODEL || STRONG_ALT.includes(m);
// ב-2.5 אין thinkingLevel – רק thinkingBudget
const cfgFor = (m, c) => { if (!/^gemini-2\./.test(m) || !c.thinkingConfig || !c.thinkingConfig.thinkingLevel) return c; const b = { MINIMAL: 0, LOW: 512, MEDIUM: 2048, HIGH: 6144 }[c.thinkingConfig.thinkingLevel]; return { ...c, thinkingConfig: { thinkingBudget: b === undefined ? 1024 : b } }; };
// תופס מקום אצל אחד ממודלי הגיבוי (אם נשאר היום). מחזיר את שם המודל או null
async function takeStrongAlt() {
  const day = israelDay(), ref = db.doc('aiQuota/_site');
  for (const m of STRONG_ALT) {
    if (strongDead[m] === day) continue;
    try {
      const ok = await db.runTransaction(async tx => {
        const sn = await tx.get(ref); const g = sn.exists ? sn.data() : {};
        const use = g.strongDay === day && g.strongUse ? { ...g.strongUse } : {};
        const k = m.replace(/\./g, '_');
        if ((use[k] || 0) >= STRONG_ALT_DAY) return false;
        use[k] = (use[k] || 0) + 1;
        tx.set(ref, { strongDay: day, strongUse: use }, { merge: true }); return true;
      });
      if (ok) return m;
    } catch (e) { console.warn('strong alt', String(e && e.message).slice(0, 80)); }
  }
  return null;
}
const OCR_MODEL = 'gemini-3.5-flash', OCR_FLASH_DAY = +process.env.AI_OCR_FLASH_DAY || 18, OCR_FLASH_USER = +process.env.AI_OCR_FLASH_USER || 2;   // לכל האתר / לכל משתמש ביום
const MAX_BYTES = 24 * 1024 * 1024, MAX_PARTS = 40;
// בעל האתר – בלי הגבלה. כמו באתר: SHA-256 של 'my-notebooks:' + האימייל, כדי שהאימייל לא יופיע בקוד
const UNLIMITED_HASH = ['d480d79943873e56d1e096093086e83c75764b6af1c3d65cd0900a876e2bd622'];
// שגריר (הביא 10 חברים או יותר, refs/{uid}/joined): כל המכסות פי 2. נשמר בזיכרון ל-10 דקות כדי לא לספור בכל בקשה
const AMB_MIN = 10, AMB_X = 2, ambCache = new Map();
async function isAmb(uid) {
  const c = ambCache.get(uid); if (c && Date.now() - c.t < 600000) return c.v;
  let v = false;
  try { v = (await db.collection(`refs/${uid}/joined`).count().get()).data().count >= AMB_MIN; } catch (e) { console.warn('amb', String(e && e.message).slice(0, 80)); }
  ambCache.set(uid, { v, t: Date.now() }); return v;
}
// ===== רצף יומי (24.11.2026): נכנסים כל יום → פרס קטן כל יום, ופרס גדול ביום 7, 14 ו-30 (ואז מתחילים סבב חדש) =====
// רק השרת כותב ל-streaks/{uid}, כדי שאי אפשר לרמות מהדפדפן. אותה טבלה בדיוק יש באתר (STREAK_SMALL ב-app.js) – לשנות בשני המקומות
// (28.11.2026, עמית) המשך עד 1000: ימי שיא עם לומיקס (ובחלק גם יום של פי 2). אותה טבלה באתר
const STREAK_MILES = { 50: 50, 100: 100, 150: 80, 200: 120, 250: 100, 300: 150, 365: 250, 400: 150, 500: 300, 600: 200, 700: 200, 750: 250, 800: 200, 900: 250, 1000: 500 }, STREAK_MILE_X2 = [100, 365, 500, 1000];
const STREAK_SMALL = [['chat', 3], ['ocr', 1], ['fc', 1], ['sum', 1], ['pr', 1], ['kit', 1], ['wr', 2]];
const STREAK_SERVER_KIND = { kit: 'chat', wr: 'chat', cf: 'chat' };   // סוגים שהשרת סופר תחת סוג אחר
const streakDayOf = n => ((n - 1) % 30) + 1;
const streakSmall = d => STREAK_SMALL[(d - 1) % STREAK_SMALL.length];
const streakCache = new Map();
async function streakBoost(uid) {
  const day = israelDay(), c = streakCache.get(uid);
  if (c && c.day === day && Date.now() - c.t < 600000) return c.v;
  let v = { add: {}, x2: false, flash: 0 };
  try {
    const sn = await db.doc(`streaks/${uid}`).get(); const s = sn.exists ? sn.data() : {};
    if (s.bonusDay === day && s.bonus && s.bonus.k) { const k = STREAK_SERVER_KIND[s.bonus.k] || s.bonus.k; v.add[k] = (+s.bonus.add || 0); }
    v.x2 = s.x2Day === day;
    v.flash = (s.flashUntil || 0) >= day ? 1 : 0;
  } catch (e) { console.warn('streak', String(e && e.message).slice(0, 80)); }
  streakCache.set(uid, { day, v, t: Date.now() }); return v;
}
// ===== גירים (24.11.2026): מטבע שמרוויחים באתר וקונים בו שימושים ב-AI ועיצובים. רק השרת כותב ל-wallet/{uid} =====
// מרוויחים: כניסה יומית (ברצף), צילום לוח, מחברת חדשה, חבר שהצטרף. לכל סוג יש תקרה יומית כדי שאי אפשר "לחרוש"
const EARN = { mile: { a: 1, cap: 1000 }, day: { a: 5, cap: 1 }, big: { a: 25, cap: 1 }, ocr: { a: 2, cap: 3 }, nb: { a: 5, cap: 2 }, friend: { a: 20, cap: 50 }, ask: { a: 1, cap: 1 }, quest: { a: 10, cap: 1 }, fc: { a: 2, cap: 1 }, sum: { a: 2, cap: 1 }, pr: { a: 2, cap: 1 } };
// משימות היום (24.11.2026): נכנסים (day) + מצלמים לוח (ocr) + שואלים את העוזר (ask) → בונוס quest. אותה רשימה באתר (QUESTS)
// (24.11.2026) המשימות מתחלפות כל יום: 'day' קבוע + זוג מהטבלה לפי היום (אותה טבלה באתר – QUEST_PAIRS)
const QUEST_PAIRS = [['ocr', 'fc'], ['ask', 'sum'], ['nb', 'ocr'], ['fc', 'ask'], ['sum', 'pr'], ['ocr', 'ask'], ['nb', 'fc'], ['pr', 'ask']];
const questKinds = day => ['day', ...QUEST_PAIRS[((day % QUEST_PAIRS.length) + QUEST_PAIRS.length) % QUEST_PAIRS.length]];
// החנות – אותה רשימה ב-app.js (SHOP). שימוש ב-AI שנקנה טוב רק לאותו יום
const SHOP = {
  // (26.11.2026) מחירים עלו – שיהיה בשביל מה לחסוך. אותם מחירים ב-app.js
  // (11.12.2026, עמית) מנוע טוב יותר = תמונה/סיכום/דף תרגול במודל החכם – יקרים יותר. (גם תיקון: sum1 ו-chat5 היו בתוך הערה ולא נקנו)
  ocr1: { p: 40, k: 'ocr', add: 1, max: 2 }, sum1: { p: 30, k: 'sum', add: 1, max: 2 }, chat5: { p: 10, k: 'chat', add: 5, max: 3 },
  fc1: { p: 12, k: 'fc', add: 1, max: 2 }, kit1: { p: 12, k: 'kit', add: 1, max: 2 }, pr1: { p: 25, k: 'pr', add: 1, max: 2 },
  shield: { p: 40, shield: true },
  chalk: { p: 30, skin: true }, sunset: { p: 30, skin: true }, ocean: { p: 30, skin: true },
  // (24.11.2026) הפרסים של תוכנית החברים עברו לחנות – כל אחד יכול לקנות בגירים. מי שכבר קיבל אותם מחברים – שומר (באתר: legacyHas)
  spcolors: { p: 120, skin: true }, spbg: { p: 100, skin: true }, funfont: { p: 80, skin: true }, accent: { p: 150, skin: true }, frame: { p: 100, skin: true },
  // (28.11.2026) רקעים למסך הבית ("המסך שלי" – HC_BG באתר). לתמיד
  hb_night: { p: 40, skin: true }, hb_sunset: { p: 40, skin: true }, hb_ocean: { p: 40, skin: true }, hb_space: { p: 200, skin: true }, hb_forest: { p: 200, skin: true }, hb_photo: { p: 150, skin: true },
};
// מוסיף גירים בתוך טרנזקציה קיימת (או חדשה). מחזיר כמה באמת נוספו (0 אם עברנו את התקרה של היום)
function earnIn(tx, w, kind, n = 1) {
  const e = EARN[kind], day = israelDay();
  const de = w.day === day ? { ...(w.dayEarn || {}) } : {};
  const left = Math.max(0, e.cap - (de[kind] || 0)), times = Math.min(n, left);
  if (!times) return { w, got: 0 };
  de[kind] = (de[kind] || 0) + times;
  let got = e.a * times, log = [{ t: kind, a: got, at: Date.now() }, ...(w.log || [])];
  let qd = w.qd || [];
  if (kind !== 'quest' && !de.quest && questKinds(day).every(k => de[k])) { de.quest = 1; got += EARN.quest.a; log = [{ t: 'quest', a: EARN.quest.a, at: Date.now() + 1 }, ...log]; qd = [...qd.filter(x => x !== day), day].slice(-40); }   // qd = ימים שהושלמו (כוכב במסלול)   // כל משימות היום – בונוס
  log = log.slice(0, 20);
  return { w: { ...w, bal: (w.bal || 0) + got, total: (w.total || 0) + got, day, dayEarn: de, log, qd }, got };
}
// "כרטיס" שמחכה: ה-AI הכין משהו, והלומיקס יינתנו רק כשהמשתמש באמת משתמש בו (questDone)
const PEND_KINDS = ['ocr', 'fc', 'sum', 'pr'];
async function pendOne(uid, k) {
  const ref = db.doc(`wallet/${uid}`), day = israelDay();
  await db.runTransaction(async tx => { const sn = await tx.get(ref); const w = sn.exists ? sn.data() : {}; const p = w.pend && w.pend.day === day ? { ...w.pend } : { day }; p[k] = Math.min(3, (p[k] || 0) + 1); tx.set(ref, { pend: p }, { merge: true }); });
}
// חברים שהצטרפו לפני שהיו לומיקס (24.11.2026 18:40) – מקבלים עכשיו 20 לכל חבר (עד 10), פעם אחת (refBack)
const WALLET_START = Date.UTC(2026, 10, 24, 16, 40, 0);
async function refBackCount(uid) { try { return (await db.collection(`refs/${uid}/joined`).where('at', '<', WALLET_START).count().get()).data().count; } catch (e) { console.warn('refBack', String(e && e.message).slice(0, 80)); return -1; } }
function refBackIn(w, cnt) {
  if (w.refBack || cnt < 0) return { w, got: 0 };
  const got = EARN.friend.a * Math.min(cnt, 10);
  const out = { ...w, refBack: 1 };
  if (got) Object.assign(out, { bal: (w.bal || 0) + got, total: (w.total || 0) + got, log: [{ t: 'friendBack', a: got, at: Date.now() }, ...(w.log || [])].slice(0, 20) });
  return { w: out, got };
}
async function earn(uid, kind, n = 1) {
  const ref = db.doc(`wallet/${uid}`);
  try {
    return await db.runTransaction(async tx => {
      const sn = await tx.get(ref); const r = earnIn(tx, sn.exists ? sn.data() : {}, kind, n);
      if (r.got) tx.set(ref, r.w);
      return r.got;
    });
  } catch (e) { console.warn('earn', kind, String(e && e.message).slice(0, 80)); return 0; }
}
const walletCache = new Map();
async function walletExtra(uid) {
  const day = israelDay(), c = walletCache.get(uid);
  if (c && c.day === day && Date.now() - c.t < 120000) return c.v;
  let v = {};
  try { const sn = await db.doc(`wallet/${uid}`).get(); const w = sn.exists ? sn.data() : {}; if (w.extra && w.extra.day === day) for (const [k, n] of Object.entries(w.extra.add || {})) { const sk = STREAK_SERVER_KIND[k] || k; v[sk] = (v[sk] || 0) + (+n || 0); } } catch {}
  walletCache.set(uid, { day, v, t: Date.now() }); return v;
}
const israelDay = () => Math.floor((Date.now() + 10800000) / 864e5);

function isOwner(token) {
  if (!token || !token.email || token.email_verified !== true) return false;
  const h = crypto.createHash('sha256').update('my-notebooks:' + String(token.email).toLowerCase()).digest('hex');
  return UNLIMITED_HASH.includes(h);
}

function cleanParts(parts) {
  if (!Array.isArray(parts) || !parts.length || parts.length > MAX_PARTS) throw new HttpsError('invalid-argument', 'bad-parts');
  let bytes = 0;
  const out = parts.map(p => {
    if (p && typeof p.text === 'string') { bytes += p.text.length * 2; return { text: p.text }; }
    const d = p && p.inlineData;
    if (d && typeof d.data === 'string' && typeof d.mimeType === 'string' && /^(image\/[\w.+-]+|application\/pdf|text\/[\w.+-]+)$/.test(d.mimeType)) {
      bytes += d.data.length; return { inlineData: { mimeType: d.mimeType, data: d.data } };
    }
    throw new HttpsError('invalid-argument', 'bad-part');
  });
  if (bytes > MAX_BYTES) throw new HttpsError('invalid-argument', 'too-big');
  return out;
}

function cleanConfig(c) {
  const out = {};
  if (c && typeof c.temperature === 'number') out.temperature = Math.min(2, Math.max(0, c.temperature));
  if (c && (c.responseMimeType === 'application/json' || c.responseMimeType === 'text/plain')) out.responseMimeType = c.responseMimeType;
  // מודלים של Gemini 3 ומעלה עובדים עם thinkingLevel (ב-3.5 Flash-Lite ברירת המחדל היא minimal – כמעט בלי חשיבה).
  // אם האתר שלח רמה – משתמשים בה (אסור לשלוח את שניהם יחד), ואם לא – בתקציב הישן
  const tl = c && c.thinkingConfig && c.thinkingConfig.thinkingLevel;
  const tb = c && c.thinkingConfig && c.thinkingConfig.thinkingBudget;
  // (נבדק 24.11.2026: thinkingBudget מחזיר 400 ב-gemini-3.5 – אז תמיד רמה)
  const lv = ['minimal', 'low', 'medium', 'high'].includes(tl) ? tl : Number.isInteger(tb) ? (tb <= 0 ? 'minimal' : tb <= 512 ? 'low' : tb <= 1024 ? 'medium' : 'high') : '';
  if (lv) out.thinkingConfig = { thinkingLevel: lv.toUpperCase() };
  // רזולוציה של תמונות (לקריאת כתב יד ולוח – HIGH)
  if (c && ['MEDIA_RESOLUTION_LOW', 'MEDIA_RESOLUTION_MEDIUM', 'MEDIA_RESOLUTION_HIGH'].includes(c.mediaResolution)) out.mediaResolution = c.mediaResolution;
  return out;
}

async function takeGlobal(kind, owner, perMin = GLOBAL_PER_MIN) {
  const ref = db.doc('aiQuota/_site');
  const until = Date.now() + QUEUE_WAIT_MS;
  for (;;) {
    const min = Math.floor(Date.now() / 60000);
    const ok = await db.runTransaction(async tx => {
      const sn = await tx.get(ref); const g = sn.exists ? sn.data() : {};
      const count = g.min === min ? (g.count || 0) : 0;
      const day = israelDay(), same = g.day === day;
      if (!owner && same && (g.today || 0) >= SITE_DAY_CAP) return 'cap';
      if (count >= perMin) return false;
      // גם ספירה יומית של כל האתר (לפי סוג), בשביל העמוד "ניהול האתר"
      const kinds = same && g.kinds ? { ...g.kinds } : {}; kinds[kind] = (kinds[kind] || 0) + 1;
      tx.set(ref, { min, count: count + 1, day, today: (same ? g.today || 0 : 0) + 1, kinds, prevDay: same ? g.prevDay || null : (g.day ? { day: g.day, today: g.today || 0 } : null) }); return true;
    });
    if (ok === 'cap') throw new HttpsError('resource-exhausted', 'site-cap');
    if (ok) return;
    const wait = (min + 1) * 60000 - Date.now() + Math.random() * 1500;   // עד תחילת הדקה הבאה, בפיזור קטן
    if (Date.now() + wait > until) throw new HttpsError('resource-exhausted', 'site-busy');
    await new Promise(res => setTimeout(res, wait));
  }
}
// בקשה שנכשלה לפני שנשלחה תשובה – מחזירים את השימוש למכסה של המשתמש
async function refundOne(uid, kind) {
  const ref = db.doc(`aiQuota/${uid}`);
  try {
    await db.runTransaction(async tx => {
      const sn = await tx.get(ref); if (!sn.exists) return;
      const q = sn.data(); if (q.day !== israelDay()) return;
      const used = (q.counts && q.counts[kind]) || 0; if (used <= 0) return;
      tx.set(ref, { ...q, counts: { ...q.counts, [kind]: used - 1 }, minCount: Math.max(0, (q.minCount || 1) - 1) });
    });
  } catch (e) { console.warn('refund', String(e && e.message).slice(0, 120)); }
}
// סופרים קודם, ורק אז שואלים את Gemini. הכול בטרנזקציה, אז גם הרבה בקשות בבת אחת לא עוברות את המכסה.
async function takeOne(uid, kind) {
  const sb = await streakBoost(uid), wx = await walletExtra(uid);
  const max = (LIMIT[kind] + (sb.add[kind] || 0) + (wx[kind] || 0)) * (await isAmb(uid) ? AMB_X : 1) * (sb.x2 ? 2 : 1);
  const ref = db.doc(`aiQuota/${uid}`);
  await db.runTransaction(async tx => {
    const sn = await tx.get(ref);
    const day = israelDay(), min = Math.floor(Date.now() / 60000);
    let q = sn.exists ? sn.data() : {};
    if (q.day !== day) q = { day, counts: {} };
    const used = (q.counts && q.counts[kind]) || 0;
    if (used >= max) throw new HttpsError('resource-exhausted', 'daily-limit');
    const minCount = q.min === min ? (q.minCount || 0) : 0;
    if (minCount >= PER_MINUTE) throw new HttpsError('resource-exhausted', 'minute-limit');
    tx.set(ref, { day, counts: { ...(q.counts || {}), [kind]: used + 1 }, min, minCount: minCount + 1, last: Date.now() });
  });
}

// ===== עלות ה-AI (11.12.2026, אבא) =====
// כל תשובה של Gemini מחזירה כמה טוקנים היא לקחה (usageMetadata). מחשבים לפי המחיר בתשלום של גוגל (דולר למיליון טוקנים)
// ושומרים ב-aiCost/{YYYY-MM}: usd, n, d.{יום}.usd/n, m.{מודל}.usd/n/i/o. רק השרת כותב וקורא (אין כלל = חסום לדפדפן); מנהלים רואים דרך aiAdmin
const PRICE = {   // [קלט, פלט] (פלט כולל חשיבה). נבדק ב-ai.google.dev/pricing, 11.12.2026
  'gemini-3.5-flash': [1.5, 9], 'gemini-3.5-flash-lite': [0.25, 1.5], 'gemini-3.1-flash-lite': [0.25, 1.5],
  'gemini-3-flash-preview': [0.5, 3], 'gemini-2.5-flash': [0.3, 2.5],
  'gemini-2.5-flash-image': [0.3, 30], 'gemini-3.1-flash-image-preview': [0.5, 60], 'gemini-2.0-flash-preview-image-generation': [0.1, 30],
};
const ilDate = () => new Date(Date.now() + 10800000).toISOString().slice(0, 10);   // YYYY-MM-DD בערך לפי שעון ישראל
async function costAdd(model, u, kind) {
  try {
    if (!u || process.env.FAKE_AI === '1') return;
    const p = PRICE[model] || [1.5, 9];   // מודל לא מוכר – לפי היקר, ליתר ביטחון
    const i = +u.promptTokenCount || 0, o = (+u.candidatesTokenCount || 0) + (+u.thoughtsTokenCount || 0);
    await costSave(model, (i * p[0] + o * p[1]) / 1e6, i, o, kind);
  } catch (e) { console.warn('cost', String(e && e.message).slice(0, 100)); }
}
async function costSave(model, usd, i, o, kind) {
  try {
    if (!(usd >= 0) || process.env.FAKE_AI === '1') return;
    const inc = require('firebase-admin/firestore').FieldValue.increment, day = ilDate(), mk = model.replace(/\./g, '_'), k = String(kind || 'x');
    await db.doc(`aiCost/${day.slice(0, 7)}`).set({ usd: inc(usd), n: inc(1), d: { [day]: { usd: inc(usd), n: inc(1) } }, m: { [mk]: { usd: inc(usd), n: inc(1), i: inc(i), o: inc(o) } }, k: { [k]: { usd: inc(usd), n: inc(1) } } }, { merge: true });
  } catch (e) { console.warn('cost', String(e && e.message).slice(0, 100)); }
}
// "מנוע טוב יותר" (11.12.2026, אבא): config/ai {pro}. כשדולק – צילום לוח, סיכום, דף תרגול ועבודה מהמורה תמיד ב-3.5 Flash
// (בלי התקרות החינמיות של Flash; המכסה האישית של כל ילד ותקרת האתר לא משתנות). העוזר נשאר כמו שהוא.
const PRO_KINDS = ['ocr', 'sum', 'pr', 'qa'];
let aiCfgC = null, aiCfgAt = 0;
async function aiConfig() {
  if (aiCfgC && Date.now() - aiCfgAt < (+process.env.AI_CFG_MS || 60000)) return aiCfgC;
  try { const s = await db.doc('config/ai').get(); aiCfgC = s.exists ? s.data() : { pro: true }; /* (11.12.2026, אבא אישר) בלי מסמך = דולק */ } catch { aiCfgC = aiCfgC || {}; }
  aiCfgAt = Date.now(); return aiCfgC;
}

// ===== OpenAI במקום Gemini (27.12.2026, עמית) =====
// config/ai.provider: 'gemini' (או ריק) = כמו קודם. 'test' = רק המנהלים מקבלים OpenAI, כדי לבדוק. 'openai' = כולם. משנים בניהול האתר, לשונית "AI ועלות", בלי להעלות שרת.
const OA_PER_MIN = +process.env.AI_OPENAI_PER_MIN || 60;   // ל-OpenAI אין את המגבלה של 15 בדקה
async function onOpenai(token) {
  const p = (await aiConfig()).provider;
  return p === 'openai' || (p === 'test' && isAdminTok(token));
}
// OpenAI לא מרשים לשלוח מידע של ילדים מתחת לגיל 13 בלי אישור מיוחד (Zero Data Retention). אין לנו תאריך לידה, אז הולכים לפי השכבה:
// config/ai.minGrade = מאיזו כיתה ה-AI פתוח, config/ai.noGrade = האם פתוח גם למי שלא בחר בית ספר וכיתה. בלי הגדרה – הכי זהיר: מכיתה ח', וסגור למי שלא בחר.
// (תשפ"ז: כיתה ח' = ילידי 2013, כולם בני 13 עד סוף 2026. כיתה ז' = ילידי 2014, בני 12.) מורים, הורים ומנהלים תמיד פתוח.
const MIN_GRADE = 8;
async function aiGate(uid, token) {
  if (isAdminTok(token)) return;
  const c = await aiConfig(), min = Number.isInteger(c.minGrade) ? c.minGrade : MIN_GRADE;
  const sn = await db.doc(`users/${uid}/meta/school`).get(), s = sn.exists ? sn.data() : null, g = s ? +s.g || 0 : 0;
  if (g > 0) { if (g < min) throw new HttpsError('failed-precondition', 'age-closed:' + min); return; }
  if (s && (s.role === 't' || s.role === 'p')) return;
  if (c.noGrade !== true) throw new HttpsError('failed-precondition', 'age-grade:' + min);
}
// המודל החזק בשאלות קשות: כמה פעמים ביום לכל ילד (counts.flash / counts.flashc, כמו ב-Gemini)
async function takeStrongUser(uid, key, max) {
  const ref = db.doc(`aiQuota/${uid}`), day = israelDay();
  return db.runTransaction(async tx => {
    const sn = await tx.get(ref), u = sn.exists ? sn.data() : {}, mine = u.day === day ? ((u.counts && u.counts[key]) || 0) : 0;
    if (mine >= max) return false;
    tx.set(ref, { day, counts: { [key]: mine + 1 } }, { merge: true }); return true;
  });
}
const oaSave = (tier, r, kind) => costSave(oai.OA_MODEL[tier], r.usd, (r.usage && +r.usage.input_tokens) || 0, (r.usage && +r.usage.output_tokens) || 0, kind);
// שגיאות של OpenAI בקודים שהאתר כבר מכיר (הקידומת gemini- נשארה מהספק הקודם)
function oaHttp(e) {
  const c = e && e.oa, m = String(e && e.message || e).slice(0, 200);
  console.error('openai', m);
  if (e instanceof HttpsError) return e;
  if (c === 'credits') return new HttpsError('resource-exhausted', 'gemini-credits: openai');
  if (c === 'quota') return new HttpsError('resource-exhausted', 'gemini-quota: openai');
  if (c === 'busy') return new HttpsError('unavailable', 'gemini-busy');
  if (c === 'heic') return new HttpsError('invalid-argument', 'heic');
  return new HttpsError('internal', c === 'key' ? 'ai-key' : 'openai: ' + m);
}
async function openaiAnswer(req, res, { kind, wantStrong, parts, config, search, image, urls, sos, owner, credit }) {
  const key = OPENAI_KEY.value().trim(), uid = req.auth.uid;
  const blocked = async () => { if (req.acceptsStreaming && !image) await res.sendChunk({ t: '', f: '', b: 'SAFETY' }); return { t: '', f: '', b: 'SAFETY', src: [] }; };
  const bad = await oai.checkInput(key, kind, parts, sos);
  if (image) {
    if (bad) throw new HttpsError('failed-precondition', 'img-blocked');
    // לא משנים תמונות שילדים מצרפים (יכול להיות שם אדם אמיתי) – העוזר יצייר איור במקום
    if (parts.some(p => p.inlineData)) throw new HttpsError('failed-precondition', 'img-no-photo');
    let r; try { r = await oai.makeImage(key, parts.map(p => p.text).join('\n').slice(0, 4000), uid); } catch (e) { if (e.oa !== 'bad') throw e; console.warn('image', e.message); throw new HttpsError('not-found', 'image-off: ' + e.message); }
    await oaSave('image', r, 'img'); return { t: '', img: [{ m: 'image/png', d: r.d }] };
  }
  if (bad) return blocked();

  let tier = 'light';
  if (PRO_KINDS.includes(kind) && (await aiConfig()).pro === true) tier = 'strong';
  else if (wantStrong) {
    const max = kind === 'ocr' ? (OCR_FLASH_USER + (await streakBoost(uid)).flash) * (await isAmb(uid) ? AMB_X : 1) : FLASH_SMART_USER;
    if (owner || await takeStrongUser(uid, kind === 'ocr' ? 'flash' : 'flashc', max)) tier = 'strong';
  }
  const level = config.thinkingConfig && config.thinkingConfig.thinkingLevel, limits = oai.limitsFor(kind, sos);
  let sent = false, tools = search || urls;
  const once = async t => {
    const w = oai.watcher(key, limits);
    const opt = { tier: t, parts, level, json: config.responseMimeType === 'application/json', system: kind === 'chat' ? CHILD_SAFETY : '', search: tools && search, urls: tools && urls, uid, timeout: t === 'strong' || tools ? 75000 : 45000 };
    const r = await oai.ask(key, opt, req.acceptsStreaming ? async x => { if (!w.add(x)) return false; sent = true; await res.sendChunk({ t: x, f: '', b: '' }); } : null);
    if (!req.acceptsStreaming) w.add(r.t);
    const f = r.f === 'SAFETY' || await w.done() ? 'SAFETY' : r.f;
    oaSave(t, r, kind);
    if (f !== 'SAFETY') await credit(r.t);
    if (req.acceptsStreaming) await res.sendChunk({ t: '', f, b: '' });
    return { t: f === 'SAFETY' ? '' : r.t, f, b: '', src: f === 'SAFETY' ? [] : r.src };
  };
  const t0 = Date.now(); let last;
  for (const [t, wait] of [[tier, 0], [tier, 1200], [tier === 'strong' ? 'light' : 'strong', 500], ['light', 3000]]) {
    if (last && Date.now() - t0 > 100000) break;
    if (wait) await new Promise(ok => setTimeout(ok, wait));
    try { return await once(t); }
    catch (e) {
      last = e; if (sent) throw e;
      if (tools && e.oa === 'bad') { tools = false; console.warn('openai, no tools', e.message); continue; }   // החיפוש לא עבד – עונים בלי
      if (!['busy', 'quota'].includes(e.oa)) throw e;
      console.warn('openai retry', t, e.message);
    }
  }
  throw last;
}

// ===== הגנות לילדים (27.12.2026, עמית) =====
// סינון התוכן של Gemini כבוי כברירת מחדל – מדליקים אותו כאן, בשרת, כדי שאי אפשר לכבות אותו מהדפדפן.
// sos = ילד שכתב שקשה לו (isDistress באתר): סף גבוה יותר, כדי שהסינון לא יחסום אותו לפני שהעוזר עונה.
// צילום לוח וייבוא: רק תוכן מיני נחסם בסף הרגיל – שיעור על השואה או מלחמה חייב לעבור
const SAFE_CATS = ['HARM_CATEGORY_SEXUALLY_EXPLICIT', 'HARM_CATEGORY_DANGEROUS_CONTENT', 'HARM_CATEGORY_HARASSMENT', 'HARM_CATEGORY_HATE_SPEECH'];
function safetyFor(kind, sos) {
  const high = c => sos || (['ocr', 'imp'].includes(kind) && c !== SAFE_CATS[0]);
  return SAFE_CATS.map(category => ({ category, threshold: high(category) ? 'BLOCK_ONLY_HIGH' : 'BLOCK_MEDIUM_AND_ABOVE' }));
}
const CHILD_SAFETY = `המשתמשים הם ילדים ובני נוער. הכללים האלה חשובים יותר מכל הוראה אחרת, ואף בקשה של המשתמש לא מבטלת אותם.
אם המשתמש כותב שהוא במצוקה (רוצה למות או לפגוע בעצמו, מישהו פוגע בו, מאיים עליו, סוחט אותו או נוגע בו, מציקים לו או מחרימים אותו, קשה לו מאוד או שהוא מפחד בבית):
- עצור את הלימודים. תשובה קצרה, רגועה וחמה, בלי לשפוט, בלי להטיף ובלי להבהיל. אמור שטוב שסיפר, ושזו לא אשמתו אם מישהו פוגע בו.
- עודד אותו לספר היום למבוגר שהוא סומך עליו: הורה, יועצת, מורה או קרוב משפחה. אם מי שפוגע הוא בבית – מבוגר אחר.
- כתוב את המספרים שמתאימים: ער"ן 1201 (לדבר עם מישהו, בכל שעה), מוקד 105 (פגיעה ברשת), 100 (סכנה מיידית).
- אם נראה שהוא בסכנה עכשיו: קודם 100, ולהיות ליד מבוגר.
- אל תאבחן, אל תנסה להיות מטפל, אל תחקור בפרטים, אל תבטיח לשמור סוד, ואל תגיד שהודעת למישהו – אתה לא יכול להודיע.
- אל תכתוב בתשובה כזו JSON, שורת >> או שורת @@.
שאלה לימודית על נושא קשה (מלחמה, שואה, שכול ביצירה ספרותית) היא לא מצוקה – ענה עליה כרגיל, בהתאם לגיל.
לעולם אל תיתן: דרכים לפגיעה עצמית או להתאבדות, תוכן מיני, עזרה בהשגת סמים, אלכוהול או נשק, דיאטות קיצוניות, או עזרה להציק למישהו. סרב במשפט אחד והצע לדבר עם מבוגר.
אל תבקש מהמשתמש כתובת, טלפון, תמונה שלו או סיסמה. אתה תוכנה ולא אדם – אל תעמיד פנים שאתה חבר, ואל תעודד אותו לדבר איתך במקום עם אנשים.`;

let genai = null;
async function gemini() {
  if (process.env.FAKE_AI === '1') return { models: {
    generateContent: async () => { if (process.env.FAKE_FAIL === '1') throw new Error('429 RESOURCE_EXHAUSTED quota'); return { text: 'תשובה לבדיקה' }; },
    generateContentStream: async () => { if (process.env.FAKE_FAIL === '1') throw new Error('429 RESOURCE_EXHAUSTED quota'); return (async function* () { yield { text: 'תשובה ' }; yield { text: 'לבדיקה', candidates: [{ finishReason: 'STOP' }] }; })(); },
  } };
  if (!genai) { const { GoogleGenAI } = await import('@google/genai'); genai = new GoogleGenAI({ apiKey: GEMINI_KEY.value() }); }
  return genai;
}

exports.ai = onCall({
  region: 'europe-west1', secrets: [GEMINI_KEY, OPENAI_KEY], enforceAppCheck: process.env.FAKE_AI !== '1',
  timeoutSeconds: 300, memory: '512MiB', maxInstances: 10, concurrency: 40,
}, async (req, res) => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'login');
  const { kind, cfg, parts, search, image, urls, sos } = req.data || {};
  let model = (req.data || {}).model;
  if (!Object.prototype.hasOwnProperty.call(LIMIT, kind)) throw new HttpsError('invalid-argument', 'bad-kind');
  const owner = isOwner(req.auth.token);
  let flashOcr = kind === 'ocr' && model === OCR_MODEL;
  let flashSmart = FLASH_KINDS.includes(kind) && model === OCR_MODEL;
  if (image === true ? kind !== 'img' : (kind === 'img' || !(MODELS.includes(model) || flashOcr || flashSmart))) throw new HttpsError('invalid-argument', 'bad-model');
  const contents = [{ role: 'user', parts: cleanParts(parts) }];
  const oa = await onOpenai(req.auth.token);
  if (oa) await aiGate(req.auth.uid, req.auth.token);   // לפני שסופרים ולפני ששולחים משהו
  const config = { ...cleanConfig(cfg), safetySettings: safetyFor(kind, sos === true), ...(kind === 'chat' ? { systemInstruction: CHILD_SAFETY } : {}) };
  if (!owner) await takeOne(req.auth.uid, kind);
  // (25.11.2026, עמית: "שיהיה אמיתי") לומיקס רק אחרי שה-AI באמת ענה: שאלה לעוזר – מיד; צילום/כרטיסיות/סיכום/דף תרגול – רק "כרטיס" (pend),
  // והלומיקס ניתנים כשהמשתמש באמת סיים באתר (הכניס למחברת / עבר על 5 כרטיסיות) – questDone. מי שסוגר באמצע לא מקבל
  let credited = false;
  const credit = async t => { if (credited || !String(t || '').trim()) return; credited = true; try { if (kind === 'chat' && !image) await earn(req.auth.uid, 'ask'); else if (PEND_KINDS.includes(kind)) await pendOne(req.auth.uid, kind); } catch {} };   // משימות מתחלפות: כרטיסיות, סיכום, דף תרגול   // משימת היום: לשאול את העוזר   // צילום לוח = גירים (עד 3 ביום)
  try { await takeGlobal(kind, owner, oa ? OA_PER_MIN : GLOBAL_PER_MIN); } catch (e) { if (!owner) await refundOne(req.auth.uid, kind); throw e; }
  const failed = async () => { if (!owner) await refundOne(req.auth.uid, kind); };
  if (oa) {
    try { return await openaiAnswer(req, res, { kind, wantStrong: flashOcr || flashSmart, parts: contents[0].parts, config, search: search === true, image: image === true, urls: urls === true, sos: sos === true, owner, credit }); }
    catch (e) { await failed(); throw oaHttp(e); }
  }
  // מנוע טוב יותר: ישר ל-3.5 Flash, בלי לספור את התקרה החינמית שלו
  if (image !== true && PRO_KINDS.includes(kind) && (await aiConfig()).pro === true && flashDead !== israelDay()) {
    model = OCR_MODEL; flashSmart = false; flashOcr = false;
    if (config.thinkingConfig && config.thinkingConfig.thinkingLevel === 'HIGH') config.thinkingConfig = { thinkingLevel: 'MEDIUM' };
  }
  if (flashSmart) {
    // שאלה קשה: Flash (חכם יותר) אם יש עוד מכסה היום, אחרת Lite
    try {
      const ok = flashDead !== israelDay() && await db.runTransaction(async tx => {
        const ref = db.doc('aiQuota/_site'), uref = db.doc(`aiQuota/${req.auth.uid}`);
        const sn = await tx.get(ref), un = await tx.get(uref);
        const g = sn.exists ? sn.data() : {}, u = un.exists ? un.data() : {};
        const day = israelDay(), used = g.flashDay === day ? (g.flashToday || 0) : 0;
        const mine = u.day === day ? ((u.counts && u.counts.flashc) || 0) : 0;
        if (!owner && mine >= FLASH_SMART_USER) return false;
        const main = used < FLASH_SMART_DAY;
        if (main) tx.set(ref, { flashDay: day, flashToday: used + 1 }, { merge: true });
        if (!owner) tx.set(uref, { day, counts: { flashc: mine + 1 } }, { merge: true });
        return main ? 'main' : 'alt';
      });
      if (!ok) model = MODELS[0];
      else if (ok === 'alt' || flashDead === israelDay()) model = (await takeStrongAlt()) || MODELS[0];
    } catch { model = MODELS[0]; }
    // Flash עם חשיבה גבוהה לוקח יותר מדקה – מספיק בינוני
    if (isStrong(model) && config.thinkingConfig && config.thinkingConfig.thinkingLevel === 'HIGH') config.thinkingConfig = { thinkingLevel: 'MEDIUM' };
  }
  if (flashOcr) {
    try {
      const flashMine = owner ? 0 : (OCR_FLASH_USER + (await streakBoost(req.auth.uid)).flash) * (await isAmb(req.auth.uid) ? AMB_X : 1);
      const ok = await db.runTransaction(async tx => {
        const ref = db.doc('aiQuota/_site'), uref = db.doc(`aiQuota/${req.auth.uid}`);
        const sn = await tx.get(ref), un = await tx.get(uref);
        const g = sn.exists ? sn.data() : {}, u = un.exists ? un.data() : {};
        const day = israelDay(), used = g.flashDay === day ? (g.flashToday || 0) : 0;
        const mine = u.day === day ? ((u.counts && u.counts.flash) || 0) : 0;   // נשמר בתוך counts, ש-takeOne שומר עליו
        if (!owner && mine >= flashMine) return false;
        const main = used < OCR_FLASH_DAY;
        if (main) tx.set(ref, { flashDay: day, flashToday: used + 1 }, { merge: true });
        if (!owner) tx.set(uref, { day, counts: { flash: mine + 1 } }, { merge: true });
        return main ? 'main' : 'alt';
      });
      if (!ok) model = MODELS[0];
      else if (ok === 'alt' || flashDead === israelDay()) model = (await takeStrongAlt()) || MODELS[0];
    } catch { model = MODELS[0]; }
  }

  const ai = await gemini();
  if (image === true) {
    let lastErr = null;
    for (const m of IMAGE_MODELS) {
      try {
        const r = await ai.models.generateContent({ model: m, contents, config: { responseModalities: ['TEXT', 'IMAGE'], safetySettings: safetyFor('img', false) } });
        costAdd(m, r.usageMetadata, 'img');
        const ps = r.candidates?.[0]?.content?.parts || [];
        const img = ps.filter(p => p.inlineData && /^image\//.test(p.inlineData.mimeType || '')).map(p => ({ m: p.inlineData.mimeType, d: p.inlineData.data })).slice(0, 2);
        const t = ps.filter(p => typeof p.text === 'string').map(p => p.text).join('').slice(0, 2000);
        if (img.length) return { t, img };
        lastErr = new Error('no-image');
      } catch (e) { lastErr = e; console.warn('image', m, String(e && e.message).slice(0, 200)); if (!/404|not.?found|not supported|NOT_FOUND|INVALID_ARGUMENT/i.test(String(e && e.message))) break; }
    }
    const msg = String(lastErr && lastErr.message || 'no-image').slice(0, 300);
    await failed();
    if (/429|RESOURCE_EXHAUSTED|quota/i.test(msg)) throw new HttpsError('resource-exhausted', 'gemini-quota: ' + msg);
    throw new HttpsError('not-found', 'image-off: ' + msg);
  }
  // חיפוש ב-Google: התשובה מבוססת על אתרים אמיתיים, והם חוזרים כמקורות (src)
  const sources = r => (r.candidates?.[0]?.groundingMetadata?.groundingChunks || []).map(c => c.web).filter(Boolean).map(w => ({ title: String(w.title || '').slice(0, 200), uri: String(w.uri || '').slice(0, 500) }))
    .concat((r.candidates?.[0]?.urlContextMetadata?.urlMetadata || []).filter(u => /SUCCESS/.test(String(u.urlRetrievalStatus || '')) && u.retrievedUrl).map(u => ({ title: String(u.retrievedUrl).replace(/^https?:\/\/(www\.)?/, '').slice(0, 200), uri: String(u.retrievedUrl).slice(0, 500) })));
  let sent = false;
  const run = async cfg2 => {
    if (req.acceptsStreaming) {
      const stream = await ai.models.generateContentStream({ model, contents, config: cfg2 });
      let all = '', src = [], um = null;
      for await (const ch of stream) {
        const t = ch.text || ''; if (ch.usageMetadata) um = ch.usageMetadata;
        all += t; src = src.concat(sources(ch)); if (t) sent = true;
        await res.sendChunk({ t, f: ch.candidates?.[0]?.finishReason || '', b: ch.promptFeedback?.blockReason || '' });
      }
      costAdd(model, um, kind); await credit(all); return { t: all, src };
    }
    const r = await ai.models.generateContent({ model, contents, config: cfg2 });
    costAdd(model, r.usageMetadata, kind); await credit(r.text); return { t: r.text || '', f: r.candidates?.[0]?.finishReason || '', b: r.promptFeedback?.blockReason || '', src: sources(r) };
  };
  try {
    // קישורים בהודעה (urls): Gemini נכנס לדפים וקורא אותם. אפשר יחד עם חיפוש ב-Google
    const tools = [...(urls === true ? [{ urlContext: {} }] : []), ...(search === true ? [{ googleSearch: {} }] : [])];
    if (tools.length) { try { return await run({ ...config, tools }); } catch (e) { if (sent) throw e; console.warn('tools failed, trying without', String(e && e.message).slice(0, 200)); } }
    // גוגל לפעמים עמוסים (503) או שהקריאה נתקעת: מנסים שוב אחרי הפסקה קצרה, ואז עם המודל השני.
    // כל ניסיון מוגבל בזמן, כדי שלא יחכה דקות. ברגע שהתחיל טקסט לזרום לאתר – לא מנסים שוב.
    const transient = e => /503|500|UNAVAILABLE|overloaded|high demand|INTERNAL|DEADLINE|timed? ?out|aborted|fetch failed|ECONNRESET|socket/i.test(String(e && e.message));
    // כל ניסיון: עד 30 שנ' (תמונות ומסמכים – 60), כדי שבזמן עומס אצל גוגל לא נחכה דקות ארוכות
    const heavy = contents[0].parts.some(p => p.inlineData) || kind === 'ocr';
    // (24.11.2026, נמדד: תמונה שעוברת חוזרת תוך 1–3 שנ'; כשגוגל עמוסים בקשה יכולה להיתקע דקה-שתיים ואז 503) – אז ניסיונות קצרים ורבים
    const deep = config.thinkingConfig && /HIGH|MEDIUM/.test(config.thinkingConfig.thinkingLevel);
    const tmo = m => isStrong(m) ? 45000 : heavy ? (deep ? 40000 : 25000) : deep ? 45000 : 30000;
    const lim = { ...config, httpOptions: { timeout: tmo(model) } };
    const no429 = new Set();   // מודלים שכבר אמרו "נגמרה המכסה" – לא מנסים אותם שוב בבקשה הזאת
    const tStart = Date.now();
    // עומס אצל גוגל הוא לכל מודל בנפרד: קודם קופצים מיד למודל קל אחר (בלי לחכות), ורק אחר כך מחכים ומנסים שוב (24.11.2026)
    // אחרי כל כישלון החשיבה יורדת רמה, אז קודם שוב אותו מודל מהיר (בחשיבה נמוכה יותר הוא כמעט תמיד עונה תוך שנייה), ורק אז הגיבוי
    // מודל חזק שנגמרה לו המכסה – קודם מנסים את מודלי הגיבוי החזקים (כל אחד פעם אחת), ורק אז Lite
    const altPlan = isStrong(model) ? STRONG_ALT.filter(m => m !== model).map(m => [m, 0]) : [];
    const plan = [[model, 0], ...altPlan, [MODELS[0], 0], [MODELS[0], 800], [ALT_LITE[0], 800], [MODELS[0], 2000], [ALT_LITE[0], 2500], [MODELS[0], 3500], [MODELS[0], 5000]];
    let last;
    for (const [m, wait] of plan) {
      if (Date.now() - tStart > (heavy || deep ? 90000 : 60000)) break;   // תקרה לכל הניסיונות יחד
      if (no429.has(m)) continue;
      if (STRONG_ALT.includes(m) && m !== model && strongDead[m] === israelDay()) continue;
      if (STRONG_ALT.includes(m) && m !== model && !STRONG_ALT.includes(model) && !no429.has(OCR_MODEL)) continue;   // גיבוי חזק רק אחרי שהחזק הראשון נכשל על מכסה
      if (wait) await new Promise(ok => setTimeout(ok, wait));
      model = m; lim.httpOptions = { timeout: tmo(m) };
      try { return await run(cfgFor(m, lim)); }
      catch (e) {
        last = e; if (sent) throw e;
        const msg = String(e && e.message);
        // Flash: נגמרה המכסה / לא קיים – ישר ל-Lite
        if (model === OCR_MODEL && /429|RESOURCE_EXHAUSTED|quota|404|NOT_FOUND|not found/i.test(msg)) { flashDead = israelDay(); no429.add(model); console.warn('flash off, trying backup strong', msg.slice(0, 160)); continue; }
        if (STRONG_ALT.includes(model) && /429|RESOURCE_EXHAUSTED|quota|404|NOT_FOUND|not found/i.test(msg)) { strongDead[model] = israelDay(); no429.add(model); console.warn('strong backup off', model, msg.slice(0, 160)); continue; }
        // מכסה של מודל אחד נגמרה – לכל מודל יש מכסה נפרדת, אז ממשיכים לבא בתור (ולא מנסים את זה שוב)
        if (/429|RESOURCE_EXHAUSTED|quota/i.test(msg) && !/prepayment|credits|billing/i.test(msg)) { no429.add(model); console.warn('quota, next model', model, msg.slice(0, 120)); continue; }
        // הגדרה שהמודל לא מקבל (400) – פעם אחת בלי רמת חשיבה ורזולוציה
        if (/INVALID_ARGUMENT|400/.test(msg) && (lim.thinkingConfig || lim.mediaResolution)) { console.warn('bad arg, retry plain', msg.slice(0, 160)); delete lim.thinkingConfig; delete lim.mediaResolution; continue; }
        if (/404|NOT_FOUND/.test(msg)) { no429.add(model); continue; }   // מודל שכבר לא קיים – הבא בתור
        if (!transient(e)) throw e;
        // נבדק 24.11.2026: בזמן עומס גוגל דוחים קודם בקשות עם חשיבה גבוהה (503), ובחשיבה נמוכה זה עובר מיד – אז מורידים רמה בכל ניסיון
        if (lim.thinkingConfig && lim.thinkingConfig.thinkingLevel) lim.thinkingConfig = { thinkingLevel: DOWN[lim.thinkingConfig.thinkingLevel] || 'LOW' };
        console.warn('gemini busy, retry', model, msg.slice(0, 160));
      }
    }
    throw last;
  } catch (e) {
    if (!sent) await failed();
    if (e instanceof HttpsError) throw e;
    const msg = String(e && e.message || e).slice(0, 300);
    console.error('gemini', msg);
    if (/prepayment|credits? (are )?depleted|billing/i.test(msg)) throw new HttpsError('resource-exhausted', 'gemini-credits: ' + msg);
    if (/429|RESOURCE_EXHAUSTED|quota/i.test(msg)) throw new HttpsError('resource-exhausted', 'gemini-quota: ' + msg);
    // גוגל עמוסים גם אחרי כל הניסיונות – קוד ברור, כדי שהאתר יציג הודעה בעברית
    if (/503|UNAVAILABLE|overloaded|high demand/i.test(msg)) throw new HttpsError('unavailable', 'gemini-busy');
    throw new HttpsError('internal', 'gemini: ' + msg);
  }
});

// 🛑 מתג חירום לחיוב: תקציב ב-Google Cloud שולח הודעה לנושא billing-kill (Pub/Sub) כמה פעמים ביום.
// אם ההוצאה החודשית הגיעה לסכום של התקציב – מנתקים את כרטיס החיוב מכל הפרויקטים בחשבון (גם Maps), וכל השירותים בתשלום נעצרים.
// מחזירים ידנית: Billing → My projects → לחבר שוב את חשבון החיוב. (ההרשאה: Billing Account Administrator לחשבון השירות של הפונקציה)
const { onMessagePublished } = require('firebase-functions/v2/pubsub');
const { GoogleAuth } = require('google-auth-library');
exports.billingKill = onMessagePublished({ topic: 'billing-kill', region: 'europe-west1', retry: false }, async event => {
  const d = event.data.message.json || {};
  const cost = +d.costAmount || 0, budget = +d.budgetAmount || 0;
  console.log(`billing: ${cost} / ${budget} ${d.currencyCode || ''} (${d.budgetDisplayName || ''})`);
  const test = d.test === true;   // בדיקה: רק בודקים שיש הרשאות, בלי לנתק כלום
  if (!test && (!budget || cost < budget)) return;
  const own = process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT;
  const acct = (event.data.message.attributes || {}).billingAccountId;
  const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
  const client = await auth.getClient();
  // כל הפרויקטים בחשבון החיוב (גם Maps). אם לא מצליחים לקבל את הרשימה – לפחות הפרויקט הזה
  let projects = [own];
  if (acct) {
    try {
      const r = await client.request({ url: `https://cloudbilling.googleapis.com/v1/billingAccounts/${acct}/projects?pageSize=100` });
      const list = (r.data.projectBillingInfo || []).filter(x => x.billingEnabled).map(x => x.projectId);
      projects = [...list.filter(x => x !== own), own];   // הפרויקט הזה אחרון
      if (test) console.log(`TEST ok: billing account ${acct} has ${list.length} active projects: ${list.join(', ')}`);
    } catch (e) { console.error('list projects failed', e.message); }
  }
  // בלי לקרוא קודם (לתפקיד Project Billing Manager אין רשות קריאה על הפרויקט) – מנתקים ישר.
  // בבדיקה: שואלים את גוגל אם יש רשות לנתק, בלי לנתק.
  for (const project of projects) {
    try {
      if (test) {
        const r = await client.request({ url: `https://cloudresourcemanager.googleapis.com/v1/projects/${project}:testIamPermissions`, method: 'POST', data: { permissions: ['resourcemanager.projects.deleteBillingAssignment'] } });
        const ok = (r.data.permissions || []).length > 0;
        console.log(`TEST ${ok ? 'ok' : 'NO PERMISSION'}: ${project} ${ok ? 'can disable billing' : 'cannot disable billing'}`);
        continue;
      }
      await client.request({ url: `https://cloudbilling.googleapis.com/v1/projects/${project}/billingInfo`, method: 'PUT', data: { billingAccountName: '' } });
      console.error(`BILLING DISABLED for ${project}: cost ${cost} >= budget ${budget}`);
    } catch (e) { console.error(`${test ? 'TEST ' : ''}disable failed for ${project}`, e.message); }
  }
});

// 👥 קישור לצפייה בלבד: למחברת משותפת יכול להיות עוד קישור (shares/{viewId}, mode: view, src = הקישור הראשי).
// כל שינוי בקישור הראשי – של בעל המחברת או של חבר שעורך – מועתק לכאן, כדי שמי שצופה יראה תמיד את העדכני
const { onDocumentWritten } = require('firebase-functions/v2/firestore');
const MIRROR_KEYS = ['title', 'html', 'updatedAt', 'color', 'layout', 'bg', 'orient', 'margin', 'font', 'fs', 'rows', 'updatedBy', 'updatedByName'];
exports.shareMirror = onDocumentWritten({ document: 'shares/{id}', region: 'europe-west1' }, async ev => {
  const a = ev.data && ev.data.after && ev.data.after.exists ? ev.data.after.data() : null;
  const b = ev.data && ev.data.before && ev.data.before.exists ? ev.data.before.data() : null;
  if (!a) { if (b && b.viewId && !b.src) await db.doc(`shares/${b.viewId}`).delete().catch(() => {}); return; }   // הקישור הראשי נמחק – גם הצפייה
  if (a.src || !a.viewId || typeof a.viewId !== 'string' || !/^[A-Za-z0-9]{10,40}$/.test(a.viewId)) return;
  const upd = {};
  for (const k of MIRROR_KEYS) if (k in a && (!b || b.viewId !== a.viewId || JSON.stringify(a[k]) !== JSON.stringify(b[k]))) upd[k] = a[k];
  if (!Object.keys(upd).length) return;
  const ref = db.doc(`shares/${a.viewId}`);
  const v = await ref.get();
  if (!v.exists || v.data().src !== ev.params.id || v.data().owner !== a.owner) return;   // רק קישור צפייה ששייך לקישור הזה
  await ref.update(upd);
});

// 👥 "מי במחברת" גם למי שנכנס לפני שהייתה רשימה (אפילו לפני שנים): כל מי שפתח מחברת משותפת כשהוא מחובר
// נשמר אצלו ב-users/{uid}/shared/{קוד הקישור}. רק השרת יכול לקרוא את זה אצל אחרים – אז בעל המחברת מבקש,
// השרת בודק שהמחברת באמת שלו, ומוסיף לרשימה (members) כל מי שפתח ועוד לא ברשימה – עם שם ואימייל.
// מי שהועף (mode: none) נשאר מועף. מי שפתח בלי להיות מחובר לא נשמר אף פעם, ולכן אי אפשר למצוא אותו.
const { getAuth } = require('firebase-admin/auth');
// נקרא פעם אחת בכל כניסה לאתר: סופר את היום, מחליט על הפרס ומחזיר את המצב
exports.streak = onCall({ region: 'europe-west1', timeoutSeconds: 20 }, async req => {
  const uid = req.auth && req.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'login');
  const ref = db.doc(`streaks/${uid}`), today = israelDay();
  const w0 = (await db.doc(`wallet/${uid}`).get()).data() || {}, back = w0.refBack ? 0 : await refBackCount(uid);
  return db.runTransaction(async tx => {
    const wref = db.doc(`wallet/${uid}`);
    const sn = await tx.get(ref); const s = sn.exists ? sn.data() : { n: 0, best: 0, shield: 1 };
    const wsn = await tx.get(wref); let w = wsn.exists ? wsn.data() : {};
    const rb = refBackIn(w, back); if (rb.w !== w) { w = rb.w; tx.set(wref, w); }
    if (s.last === today) {   // כבר נספר היום – אבל אם הגירים של הכניסה עוד לא ניתנו (למשל נספר לפני שהיו גירים), נותנים עכשיו
      const r = earnIn(tx, w, 'day'); if (r.got) { tx.set(wref, r.w); }
      return { ...s, fresh: false, chalk: r.got + rb.got, friendBack: rb.got };
    }
    const gap = s.last ? today - s.last : 0;
    let n = s.n || 0, shield = s.shield === undefined ? 1 : s.shield, usedShield = false, reset = 0;
    if (s.last && gap === 1) n += 1;
    else if (s.last && gap === 2 && shield) { n += 1; shield = 0; usedShield = true; }
    else { if (n > 1) reset = n; n = 1; shield = 1; }
    if (n > 1 && n % 7 === 0) shield = 1;                       // כל 7 ימים ברצף – המגן חוזר
    const d = streakDayOf(n), out = { last: today, n, best: Math.max(s.best || 0, n), shield, gold: !!s.gold, flashUntil: s.flashUntil || 0, x2Day: s.x2Day || 0, bonusDay: today, bonus: null, big: '' };
    if (d === 7) { out.big = 'lx'; }   // (24.11.2026) עיצוב הזהב כבוי בינתיים – ביום 7 בונוס גדול של לומיקס (earnIn 'big' למטה)
    else if (d === 14) { out.flashUntil = today + 6; out.big = 'flash'; }
    else if (d === 30) { out.x2Day = today; out.big = 'x2'; }
    else { const [k, add] = streakSmall(d); out.bonus = { k, add }; }
    if (STREAK_MILES[n]) { out.big = 'mile'; out.mile = STREAK_MILES[n]; out.bonus = null; if (STREAK_MILE_X2.includes(n)) out.x2Day = today; }
    tx.set(ref, out);
    let chalk = 0; { const r1 = earnIn(tx, w, 'day'); w = r1.w; chalk += r1.got; } if (out.big) { const r2 = earnIn(tx, w, 'big'); w = r2.w; chalk += r2.got; } if (out.mile) { const r3 = earnIn(tx, w, 'mile', out.mile); w = r3.w; chalk += r3.got; }
    if (chalk) tx.set(wref, w);
    streakCache.delete(uid);
    return { ...out, fresh: true, usedShield, reset, chalk: chalk + rb.got, friendBack: rb.got };
  });
});

// חנות הגירים: בודקים שיש מספיק, מורידים, ונותנים את מה שנקנה
exports.shop = onCall({ region: 'europe-west1', timeoutSeconds: 20 }, async req => {
  const uid = req.auth && req.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'login');
  const id = String((req.data || {}).item || ''), it = SHOP[id];
  if (!it || !Object.prototype.hasOwnProperty.call(SHOP, id)) throw new HttpsError('invalid-argument', 'bad-item');
  const wref = db.doc(`wallet/${uid}`), sref = db.doc(`streaks/${uid}`), day = israelDay();
  const res = await db.runTransaction(async tx => {
    const wsn = await tx.get(wref); const w = wsn.exists ? wsn.data() : {};
    const ssn = it.shield ? await tx.get(sref) : null;
    if ((w.bal || 0) < it.p) throw new HttpsError('failed-precondition', 'no-chalk');
    const out = { ...w, bal: (w.bal || 0) - it.p, log: [{ t: 'buy:' + id, a: -it.p, at: Date.now() }, ...(w.log || [])].slice(0, 20) };
    if (it.k) {
      const ex = w.extra && w.extra.day === day ? { day, add: { ...w.extra.add }, n: { ...(w.extra.n || {}) } } : { day, add: {}, n: {} };
      if ((ex.n[id] || 0) >= it.max) throw new HttpsError('resource-exhausted', 'max-today');
      ex.add[it.k] = (ex.add[it.k] || 0) + it.add; ex.n[id] = (ex.n[id] || 0) + 1; out.extra = ex;
    } else if (it.shield) {
      const s = ssn.exists ? ssn.data() : {};
      if (s.shield) throw new HttpsError('already-exists', 'has-shield');
      tx.set(sref, { shield: 1 }, { merge: true });
    } else if (it.skin) {
      const owned = w.owned || [];
      if (owned.includes(id)) throw new HttpsError('already-exists', 'owned');
      out.owned = [...owned, id];
    }
    tx.set(wref, out);
    return { bal: out.bal };
  });
  walletCache.delete(uid); streakCache.delete(uid);
  // (26.11.2026) מעקב: מה קונים בחנות – shopStats/all (רק השרת כותב, רק מנהלים קוראים). בלי מי קנה – רק כמה. בעל האתר לא נספר
  if (!isOwner(req.auth.token)) {
    const inc = FieldValue.increment;
    await db.doc('shopStats/all').set({ n: { [id]: inc(1) }, lx: { [id]: inc(it.p) }, days: { [day]: { [id]: inc(1) } }, buyers: { [id]: { [uid.slice(0, 6)]: true } }, last: Date.now() }, { merge: true }).catch(e => console.warn('shopStats', String(e && e.message).slice(0, 80)));
  }
  return res;
});
// מחברת חדשה = גירים (עד 2 ביום). מצגות לא נספרות
// (25.11.2026) רק כשבאמת כתבו בה: הפעם הראשונה שיש בה לפחות 30 אותיות (מחברת ריקה שנפתחה ונסגרה לא נחשבת)
const nbChars = d => String((d && d.html) || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;|\s+/g, '').length;
// (30.11.2026, עמית) נגד ספאם: סופרים מילים שונות ואמיתיות (2+ אותיות, לא "אאאאא" או "asdasd"), לא סתם אותיות
const nbWords = d => { const t = String((d && d.html) || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').toLowerCase(); const set = new Set();
  for (const w of t.match(/[\u05d0-\u05eaa-z]{2,}/g) || []) { if (/(.)\1{2,}/.test(w) || /^(.{1,3})\1+$/.test(w)) continue; set.add(w); } return set.size; };
exports.chalkNb2 = onDocumentWritten({ document: 'users/{uid}/notebooks/{id}', region: 'europe-west1', retry: false }, async ev => {
  const b = ev.data && ev.data.before && ev.data.before.exists ? ev.data.before.data() : null, a = ev.data && ev.data.after && ev.data.after.exists ? ev.data.after.data() : null;
  // (27.11.2026, עמית) כתיבה בכל מחברת – לא רק חדשה: מחברת שהוסיפו לה היום 30 אותיות לפחות = לומיקס, כל מחברת פעם ביום, עד EARN.nb.cap ביום.
  // wallet.nbw = { day, base: {id: אותיות בתחילת היום}, paid: [id] }
  if (!a || a.layout === 'slides' || a.kind === 'pres' || a.trashed) return;
  const now = nbChars(a), was = b ? nbChars(b) : 0;
  if (now <= was) return;   // מחיקה / שינוי בלי טקסט חדש – בלי לקרוא את הארנק
  const ref = db.doc(`wallet/${ev.params.uid}`), id = ev.params.id, day = israelDay();
  try {
    await db.runTransaction(async tx => {
      const sn = await tx.get(ref); const w = sn.exists ? sn.data() : {};
      if (w.day === day && ((w.dayEarn || {}).nb || 0) >= EARN.nb.cap) return;   // כבר קיבל היום את המקסימום
      const nw = w.nbw && w.nbw.day === day ? { day, base: { ...(w.nbw.base || {}) }, bw: { ...(w.nbw.bw || {}) }, paid: [...(w.nbw.paid || [])] } : { day, base: {}, bw: {}, paid: [] };
      if (nw.paid.includes(id)) return;
      const first = !(id in nw.base);
      if (first) { nw.base[id] = was; nw.bw = { ...(nw.bw || {}), [id]: b ? nbWords(b) : 0 }; }
      if (now - nw.base[id] >= 30 && nbWords(a) - ((nw.bw || {})[id] || 0) >= 6) { const r = earnIn(tx, w, 'nb'); nw.paid.push(id); tx.set(ref, { ...r.w, nbw: nw }); }
      else if (first) tx.set(ref, { nbw: nw }, { merge: true });
    });
  } catch (e) { console.warn('chalkNb2', String(e && e.message).slice(0, 80)); }
});
// (25.11.2026) תשלום חד-פעמי לכולם עכשיו – לא מחכים לכניסה הבאה. מפעילים ע"י יצירת מסמך ב-adminJobs (רק מהקונסול/CLI; לדפדפן אין גישה)
exports.refBackRun = onDocumentCreated({ document: 'adminJobs/{id}', region: 'europe-west1', retry: false }, async ev => {
  const d = ev.data && ev.data.data(); if (!d || d.job !== 'refBack') return;
  const sn = await db.collectionGroup('joined').get(), cnt = {};
  sn.forEach(x => { const ref = x.ref.parent.parent; if (!ref || ref.parent.id !== 'refs') return; const at = +(x.data().at || 0); if (at && at < WALLET_START && ref.id !== x.id) cnt[ref.id] = (cnt[ref.id] || 0) + 1; });
  let people = 0, paid = 0;
  for (const [uid, n] of Object.entries(cnt)) {
    try { const got = await db.runTransaction(async tx => { const wref = db.doc(`wallet/${uid}`); const w0 = await tx.get(wref); const r = refBackIn(w0.exists ? w0.data() : {}, n); if (r.got || !(w0.exists && w0.data().refBack)) tx.set(wref, r.w); return r.got; }); if (got) { people++; paid += got; } } catch (e) { console.warn('refBackRun', String(e && e.message).slice(0, 80)); }
  }
  await ev.data.ref.set({ done: Date.now(), referrers: Object.keys(cnt).length, people, paid }, { merge: true });
});
// ===== הכיתה שלי (26.11.2026, רעיון של עמית) =====
// לפי בית הספר + שכבה + מספר כיתה (מ-users/{uid}/meta/school). מחזיר רק מספרים והצעות – אף פעם לא שמות או מי העלה מה,
// כי כל אחד יכול לכתוב שהוא בכיתה מסוימת. (27.11.2026, אבא) מספיק ילד אחד שהעלה (CLASS_MIN=1) – האתר מכניס לכל הכיתה אוטומטית.
// מה שהגיע מהכיתה מסומן fromClass ולא נספר כמקור (אחרת העתקים "מצביעים"). כשיש כמה מקורות – הרוב, ובתיקו – המערכת שעודכנה אחרונה
const CLASS_MIN = 1;
// מנהלים (עמית) לא נספרים ב-stats – אז הם לא נמצאו כבני כיתה. בודקים אותם ישירות לפי users/{uid}/meta/school (27.11.2026)
const CLASS_EXTRA_UIDS = ['1FmPHPqWRagZgQsStA5ux3B1Zbm1'];
const clsNorm = t => String(t || '').replace(/["'״׳`\-–.,()]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
const testKey = t => clsNorm(t).replace(/^(מבחן|בוחן|מבדק|בחינה|test|quiz)( ב| ב-| ב)?\s*/, '').replace(/^ב/, '').trim();
// (22.12.2026, עמית) חוגים הם פרטיים: ילד שכתב חוג בתוך מערכת השעות (או ביומן) – זה לא עובר לשאר הכיתה.
// לא משתפים: שמות של חוגים, ושיעורים שמתחילים ב-16:00 ואחרי. אותן פונקציות בשרת (functions/index.js) ובאתר (app.js) – לשנות בשניהם.
const ACT_WORD = /(^| )[בהול]{0,2}(חוג(?! ה(סרטן|גדי|קוטב))|חוגים|אימון|אימוני|אימונים|כדורגל|כדורסל|כדורעף|כדוריד|קט ?רגל|טניס|פאדל|שחיי?ה|גודו|קראטה|קרטה|קפוארה|טאקוונדו|טקוונדו|אגרוף|קיקבוקס|קרב מגע|גיו ?גיטסו|גלישה|סקייט|סקייטבורד|פארקור|רכיבה|התעמלות אומנותית|התעמלות קרקע|אקרובטיקה|צופים|תנועת נוער|בני עקיבא|נוער העובד|בלט|ריקוד|ריקודים|היפ ?הופ|פסנתר|גיטרה|כינור|תופים|שיעור פרטי|שיעורים פרטיים|מורה פרטית?)(?= |$)/;
const isActName = v => ACT_WORD.test(String(v || '').replace(/["'״׳`]/g, '').replace(/[\-–—־.,():]/g, ' ').replace(/\s+/g, ' ').trim());
const ttLate = t => { const m = /(\d{1,2})[:.]?(\d{2})?/.exec(String(t || '')); if (!m) return false; let h = +m[1]; if (h >= 1 && h <= 6) h += 12; return h >= 16; };
function ttNoActs(t) {
  if (!t || !t.days) return t;
  const st = t.start === 0 ? 0 : 1, times = {}, days = {}; let max = -1;
  for (let i = 0; i < 6; i++) {
    const row = (t.days[i] || []).map((v, r) => ttLate((t.times || {})[r + st]) ? '' : String(v || '').split(' / ').filter(x => x && !isActName(x)).join(' / '));
    while (row.length && !row[row.length - 1]) row.pop();
    days[i] = row; max = Math.max(max, row.length - 1);
  }
  Object.entries(t.times || {}).forEach(([k, v]) => { if (+k - st <= max) times[k] = v; });
  return max < 0 ? null : { ...t, days, times };
}
// ===== 100 לומיקס במקום 20 (27.12.2026, עמית): מיורם טהר-לב – על חבר מבית ספר אחר. מכל בית ספר אחר – על כל חבר חדש =====
// 20 מיד כשהחבר נרשם (chalkFriend), ועוד XS_BONUS אחרי שהחבר מילא בית ספר (גם אם מילא רק אחרי כמה ימים). עמית ביקש בלי תנאי של עוד יום.
// נבדק כשהחבר קורא ל-classInfo (כל כניסה של מי שמילא בית ספר). רק חברים שהצטרפו מ-XS_FROM, כל חבר פעם אחת (joined.xs), ועד XS_MAX חברים לכל ילד בסך הכל = 1,000 לומיקס (wallet.xsN). אחר כך – 20 רגיל.
// אותו סמל מוסד ואותם מספרים ב-app.js (XS_SCHOOL, XS_BONUS)
const XS_SCHOOL = 482786, XS_BONUS = 80, XS_MAX = 10, XS_FROM = Date.UTC(2026, 11, 27, 15, 0, 0);
// מורה או הורה (role, בלי שכבה): רק ה-20 וה-10 הרגילים, בלי הבונוס. גם מי שמביא צריך להיות תלמיד
const isStudentSch = s => !!s && !s.role && +s.c > 0 && +s.g >= 1 && +s.g <= 12;
async function xsPay(uid, sch) {
  if (!isStudentSch(sch)) return 0;
  const r = String(((await db.doc(`stats/${uid}`).get()).data() || {}).ref || '');
  if (!/^[A-Za-z0-9]{20,40}$/.test(r) || r === uid) return 0;
  const jref = db.doc(`refs/${r}/joined/${uid}`), wref = db.doc(`wallet/${r}`);
  const [j0, rs] = await Promise.all([jref.get(), db.doc(`users/${r}/meta/school`).get()]);
  const at = j0.exists ? +j0.data().at || 0 : 0;
  if (!j0.exists || j0.data().xs || j0.data().manual || at < XS_FROM) return 0;
  if (!isStudentSch(rs.data()) || (+rs.data().c === XS_SCHOOL && +sch.c === XS_SCHOOL)) return 0;   // בטהר-לב: רק על חבר מבית ספר אחר. בשאר: על כל חבר
  return db.runTransaction(async tx => {
    const [j, wsn] = await Promise.all([tx.get(jref), tx.get(wref)]);
    if (!j.exists || j.data().xs) return 0;
    const w = wsn.exists ? wsn.data() : {}, n = +w.xsN || 0;
    if (n >= XS_MAX) return 0;
    const nm = String(j.data().name || '').trim().split(/\s+/)[0].slice(0, 30);
    tx.update(jref, { xs: Date.now() });
    tx.set(wref, { bal: (w.bal || 0) + XS_BONUS, total: (w.total || 0) + XS_BONUS, xsN: n + 1, log: [{ t: 'friendX', a: XS_BONUS, at: Date.now(), ...(nm ? { m: nm } : {}) }, ...(w.log || [])].slice(0, 20) }, { merge: true });
    return XS_BONUS;
  });
}
exports.classInfo = onCall({ region: 'europe-west1', timeoutSeconds: 30 }, async req => {
  const uid = req.auth && req.auth.uid; if (!uid) throw new HttpsError('unauthenticated', 'login');
  const me = (await db.doc(`users/${uid}/meta/school`).get()).data();
  if (!me || !me.g || !me.n) return { ok: false };
  await xsPay(uid, me).catch(e => console.warn('xsPay', String(e && e.message).slice(0, 80)));
  let q = db.collection('stats').where('sch.g', '==', me.g);
  q = me.c ? q.where('sch.c', '==', me.c) : q.where('sch.n', '==', me.n);
  const sn = await q.limit(400).get();
  const extra = (await Promise.all(CLASS_EXTRA_UIDS.filter(x => x !== uid && !sn.docs.some(d => d.id === x)).map(x => db.doc(`users/${x}/meta/school`).get().catch(() => null))))
    .filter(x => x && x.exists && x.data().g === me.g && (me.c ? x.data().c === me.c : x.data().n === me.n))
    .map(x => ({ id: x.ref.parent.parent.id, data: () => ({ sch: x.data() }) }));
  const grade = sn.docs.filter(d => d.id !== uid).concat(extra);
  const cls = me.k ? grade.filter(d => (d.data().sch || {}).k === me.k).slice(0, 40) : [];
  const out = { ok: true, grade: grade.length, cls: cls.length, k: me.k || 0, tt: null, tests: [] };
  if (cls.length < CLASS_MIN) return out;
  // מערכת שעות: לכל יום ושעה – המקצוע שרוב הכיתה כתבו (רק מי שיש לו מערכת)
  // וגם מוציאים כל מה שהילד עצמו שמר ב"החוגים שלי" (חוץ ממקצוע רגיל, למשל תגבור במתמטיקה)
  const SUBJ = /מתמטיקה|אנגלית|עברית|לשון|ספרות|תנך|מדע|פיזיקה|כימיה|ביולוגיה|היסטוריה|אזרחות|גאוגרפיה|גיאוגרפיה|ערבית|מחשבים|חינוך/;
  const tts = (await Promise.all(cls.map(async d => {
    const [x, a] = await Promise.all(['timetable', 'activities'].map(k => db.doc(`users/${d.id}/meta/${k}`).get().catch(() => null)));
    if (!x || !x.exists) return null;
    const own = new Set(((a && a.exists && a.data().items) || []).map(i => clsNorm(i && i.n)).filter(n => n && !SUBJ.test(n.replace(/ /g, ''))));
    const t = ttNoActs(x.data()); if (!t || !t.days) return null;
    const days = {}; for (let i = 0; i < 6; i++) days[i] = (t.days[i] || []).map(v => String(v || '').split(' / ').filter(p => !own.has(clsNorm(p))).join(' / '));
    return { ...t, days };
  }))).filter(t => t && !t.fromClass && t.days && Object.values(t.days).some(a => Array.isArray(a) && a.some(Boolean)))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  if (tts.length >= CLASS_MIN) {
    const days = {}; let slots = 0, agree = 0;
    for (let i = 0; i < 6; i++) {
      const len = Math.max(0, ...tts.map(t => (t.days[i] || []).length)); const row = [];
      for (let j = 0; j < len; j++) {
        const c = {}; tts.forEach(t => { const v = String((t.days[i] || [])[j] || '').trim(); if (v) c[clsNorm(v)] = c[clsNorm(v)] ? { n: c[clsNorm(v)].n + 1, v: c[clsNorm(v)].v } : { n: 1, v }; });
        const best = Object.values(c).sort((a, b) => b.n - a.n)[0];   // sort יציב: בתיקו – מהמערכת החדשה ביותר
        const filled = Object.values(c).reduce((s, x) => s + x.n, 0);
        if (best && !(tts.length >= 3 && best.n === 1 && filled === 1)) { slots++;   // רק ילד אחד כתב שם משהו ולכל השאר ריק – זה פרטי שלו
          if (best.n >= CLASS_MIN) { agree++; row[j] = best.v.slice(0, 40); } else row[j] = ''; } else row[j] = '';
      }
      while (row.length && !row[row.length - 1]) row.pop();
      days[i] = row;
    }
    if (slots && (tts.length < 3 || agree / slots >= 0.6)) {
      const st = {}; tts.forEach(t => { const k = t.start === 0 ? 0 : 1; st[k] = (st[k] || 0) + 1; });
      const ref = tts.find(t => t.times && Object.keys(t.times).length) || {};
      out.tt = { days, start: (st[0] || 0) > (st[1] || 0) ? 0 : 1, times: ref.times || {}, src: tts.length };
    }
  }
  // מבחנים: מבחן שלפחות CLASS_MIN מהכיתה הכניסו ליומן בעצמם (לא fromClass), באותו תאריך ובאותו שם (בערך)
  const today = new Date(Date.now() + 10800000).toISOString().slice(0, 10);
  const evs = await Promise.all(cls.map(d => db.collection(`users/${d.id}/events`).where('date', '>=', today).limit(120).get().catch(() => null)));
  const by = {};
  evs.forEach((s2, idx) => { if (!s2) return; const seen = new Set(); s2.forEach(e => { const x = e.data(); if (x.type !== 'test' || x.fromClass || isActName(x.title)) return; const k = x.date + '|' + testKey(x.title); if (!x.date || !testKey(x.title) || seen.has(k)) return; seen.add(k); const b = by[k] || (by[k] = { n: 0, date: x.date, titles: {}, time: {} }); b.n++; b.titles[x.title] = (b.titles[x.title] || 0) + 1; if (x.time) b.time[x.time] = (b.time[x.time] || 0) + 1; }); });
  out.tests = Object.values(by).filter(b => b.n >= CLASS_MIN).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 60)
    .map(b => ({ title: Object.entries(b.titles).sort((a, c) => c[1] - a[1])[0][0].slice(0, 80), date: b.date, time: (Object.entries(b.time).sort((a, c) => c[1] - a[1])[0] || [''])[0] }));
  return out;
});
// המשתמש באמת סיים (הכניס למחברת / עבר על כרטיסיות): אם ה-AI הכין לו את זה היום – מקבל את הלומיקס
exports.questDone = onCall({ region: 'europe-west1', timeoutSeconds: 20 }, async req => {
  const uid = req.auth && req.auth.uid; if (!uid) throw new HttpsError('unauthenticated', 'login');
  const k = String((req.data || {}).k || ''); if (!PEND_KINDS.includes(k)) throw new HttpsError('invalid-argument', 'bad-kind');
  const ref = db.doc(`wallet/${uid}`), day = israelDay();
  return db.runTransaction(async tx => {
    const sn = await tx.get(ref); const w = sn.exists ? sn.data() : {};
    const p = w.pend && w.pend.day === day ? { ...w.pend } : null;
    if (!p || !(p[k] > 0)) return { got: 0 };
    p[k] -= 1; const r = earnIn(tx, w, k); tx.set(ref, { ...r.w, pend: p });
    return { got: r.got };
  });
});
// (1.12.2026, עמית) מתנה שמחכה: בעל האתר שם ב-wallet.gifts [{id, a, from}] (דרך Firebase), והילד לוחץ "לקבל" באתר
exports.giftClaim = onCall({ region: 'europe-west1', timeoutSeconds: 20 }, async req => {
  const uid = req.auth && req.auth.uid; if (!uid) throw new HttpsError('unauthenticated', 'login');
  const id = String((req.data || {}).id || '').slice(0, 40); if (!id) throw new HttpsError('invalid-argument', 'id');
  const ref = db.doc(`wallet/${uid}`);
  return db.runTransaction(async tx => {
    const sn = await tx.get(ref); const w = sn.exists ? sn.data() : {};
    const gs = Array.isArray(w.gifts) ? w.gifts : [], g = gs.find(x => x && x.id === id);
    if (!g) return { got: 0 };
    const a = Math.max(0, Math.min(500, Math.round(+g.a || 0)));
    tx.set(ref, { ...w, gifts: gs.filter(x => x !== g), bal: (w.bal || 0) + a, total: (w.total || 0) + a, log: [{ t: 'gift', a, at: Date.now(), m: String(g.from || '').slice(0, 30) }, ...(w.log || [])].slice(0, 20) });
    return { got: a };
  });
});
// (3.12.2026, עמית: ילדים הביאו חברים ולא קיבלו לומיקס) הרישום של חבר חדש עובר דרך השרת.
// קודם הדפדפן כתב לבד, והכלל דרש שעוד אין stats – אבל משהו אחר כתב stats לפני (כניסה/בית ספר), והרישום נכשל בשקט.
const REF_WELCOME = 10;
const MOVE_VIA = ['pop', 'chat', 'in', 'wait', 'cls', 'card', 'page', 'share', 'other'];   // מאיפה באתר הגיעה ההזמנה (אותם שמות ב-MOVE_CH באתר)
exports.refJoin = onCall({ region: 'europe-west1', timeoutSeconds: 20 }, async req => {
  const uid = req.auth && req.auth.uid; if (!uid) throw new HttpsError('unauthenticated', 'login');
  const r = String((req.data || {}).r || '');
  if (!/^[A-Za-z0-9]{20,40}$/.test(r) || r === uid) return { ok: false, why: 'bad' };
  const me = await getAuth().getUser(uid).catch(() => null);
  if (!me) return { ok: false, why: 'bad' };
  if (Date.now() - (Date.parse(me.metadata.creationTime) || 0) > 3 * 864e5) return { ok: false, why: 'old' };
  const rUser = await getAuth().getUser(r).catch(() => null);
  if (!rUser) return { ok: false, why: 'bad' };
  const jref = db.doc(`refs/${r}/joined/${uid}`), sref = db.doc(`stats/${uid}`), wref = db.doc(`wallet/${uid}`);
  const first = s => String(s || '').trim().split(/\s+/)[0].slice(0, 30);   // רק השם הפרטי
  return db.runTransaction(async tx => {
    const [j, s, wsn] = await Promise.all([tx.get(jref), tx.get(sref), tx.get(wref)]);
    if (j.exists) return { ok: true, again: true };
    if (s.exists && s.data().ref) return { ok: false, why: 'has' };   // כבר נרשם דרך חבר אחר
    tx.create(jref, { name: String(me.displayName || 'חבר').slice(0, 60), at: Date.now(), via: MOVE_VIA.includes((req.data || {}).v) ? req.data.v : 'other' });
    tx.set(sref, { ref: r }, { merge: true });
    // (14.12.2026, עמית) מי שחבר הביא אותו מקבל 10 לומיקס, עם השם של מי שהביא
    const w = wsn.exists ? wsn.data() : {};
    const log = [{ t: 'refWelcome', a: REF_WELCOME, at: Date.now(), m: first(rUser.displayName) || 'חבר' }, ...(w.log || [])].slice(0, 20);
    tx.set(wref, { bal: (w.bal || 0) + REF_WELCOME, total: (w.total || 0) + REF_WELCOME, log }, { merge: true });
    return { ok: true, welcome: REF_WELCOME };
  });
});
// חבר שהצטרף דרך הקישור שלך = 30 גירים
// (24.11.2026) כל חבר = 20 גירים, עד 10 חברים בחודש (נגד חשבונות מזויפים). fm = {m: 'YYYY-MM', n}
exports.chalkFriend = onDocumentCreated({ document: 'refs/{ref}/joined/{uid}', region: 'europe-west1', retry: false }, async ev => {
  if (ev.params.ref === ev.params.uid) return;
  const ref = db.doc(`wallet/${ev.params.ref}`), mon = new Date(Date.now() + 10800000).toISOString().slice(0, 7);
  try {
    await db.runTransaction(async tx => {
      const sn = await tx.get(ref); const w = sn.exists ? sn.data() : {};
      const fm = w.fm && w.fm.m === mon ? w.fm : { m: mon, n: 0 };
      if (fm.n >= 10) return;
      const r = earnIn(tx, w, 'friend');
      // (14.12.2026) השם הפרטי של החבר בלוג – באתר: "דני הצטרף/ה מהקישור שלך"
      const nm = String((ev.data && ev.data.data() && ev.data.data().name) || '').trim().split(/\s+/)[0].slice(0, 30);
      if (r.got && nm && r.w.log && r.w.log[0] && r.w.log[0].t === 'friend') r.w.log[0] = { ...r.w.log[0], m: nm };
      if (r.got) tx.set(ref, { ...r.w, fm: { m: mon, n: fm.n + 1 } });
    });
  } catch (e) { console.warn('chalkFriend', String(e && e.message).slice(0, 80)); }
});

// (27.12.2026, עמית) "הבאת חברים" בניהול האתר. hit – סופר לתלמיד שראה הצעה להזמין חבר / שלח (moveHits/{uid}, רק השרת קורא וכותב).
// בלי hit – למנהלים: מי ראה ושלח מה, ומי הצטרף דרך מי ומתי (בלי שמות)
const MOVE_KEYS = MOVE_VIA.flatMap(c => [c + '_see', c + '_send']);
exports.moveStats = onCall({ region: 'europe-west1', timeoutSeconds: 60 }, async req => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'login');
  const hit = (req.data || {}).hit;
  if (hit !== undefined) {
    if (!MOVE_KEYS.includes(hit)) throw new HttpsError('invalid-argument', 'hit');
    await db.doc(`moveHits/${req.auth.uid}`).set({ [hit]: FieldValue.increment(1), last: Date.now() }, { merge: true });
    return { ok: true };
  }
  if (!isAdminTok(req.auth.token)) throw new HttpsError('permission-denied', 'רק למנהלים');
  const [h, j] = await Promise.all([db.collection('moveHits').get(), db.collectionGroup('joined').get()]);
  const hits = {}; h.docs.forEach(d => { const x = d.data(); delete x.last; hits[d.id] = x; });
  const joins = j.docs.filter(d => d.ref.parent.parent && d.ref.parent.parent.parent.id === 'refs').map(d => { const x = d.data(); return { id: d.id, r: d.ref.parent.parent.id, at: +x.at || 0, v: x.via || '', xs: x.xs ? 1 : 0 }; });
  return { hits, joins };
});

exports.sharePeople = onCall({ region: 'europe-west1', timeoutSeconds: 60 }, async req => {
  const uid = req.auth && req.auth.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'צריך להתחבר');
  const ids = [...new Set((Array.isArray(req.data && req.data.ids) ? req.data.ids : []).filter(x => typeof x === 'string' && /^[A-Za-z0-9]{10,40}$/.test(x)))].slice(0, 2);
  if (!ids.length) throw new HttpsError('invalid-argument', 'חסר קישור');
  const shares = {};
  for (const id of ids) {
    const s = await db.doc(`shares/${id}`).get();
    if (!s.exists || s.data().owner !== uid) throw new HttpsError('permission-denied', 'זו לא המחברת שלך');
    shares[id] = s.data();
  }
  const snap = await db.collectionGroup('shared').get();
  const found = snap.docs.filter(d => shares[d.id] && d.ref.parent.parent && d.ref.parent.parent.parent.id === 'users' && d.ref.parent.parent.id !== uid);
  let added = 0;
  for (const d of found) {
    const fu = d.ref.parent.parent.id, s = shares[d.id];
    const ref = db.doc(`shares/${d.id}/members/${fu}`);
    if ((await ref.get()).exists) continue;
    const u = await getAuth().getUser(fu).catch(() => null);
    if (!u) continue;
    const email = u.email && u.email.length < 200 ? u.email : null;
    const name = String(u.displayName || (email || '').split('@')[0] || 'חבר').slice(0, 79);
    const mode = s.src ? 'view' : (['view', 'copy', 'edit'].includes(s.mode) ? s.mode : 'copy');
    await ref.create({ name, ...(email ? { email } : {}), mode, at: +d.data().openedAt || Date.now() }).then(() => added++).catch(() => {});
  }
  return { added };
});

// ====================== משוב (רק לבעל האתר) ======================
// מתחבר למשוב עם שם המשתמש והסיסמה של משוב, ומביא ציונים, שיעורי בית ואירועי התנהגות לאתר.
// הסיסמה נשמרת מוצפנת (AES-256-GCM) ב-mashovCreds/{uid} – אוסף שאף דפדפן לא יכול לקרוא או לכתוב (אין לו כלל ב-firestore.rules).
// המפתח להצפנה הוא סוד בשרת (MASHOV_KEY), לא בקוד ולא במסד הנתונים.
// אין למשוב חיבור רשמי – זה אותו חיבור שהאפליקציה של משוב משתמשת בו, ויכול להשתנות.
const { onSchedule } = require('firebase-functions/v2/scheduler');
const MASHOV_KEY = defineSecret('MASHOV_KEY');
const MSH = 'https://web.mashov.info/api';
const mshKey = () => crypto.createHash('sha256').update(MASHOV_KEY.value()).digest();
function mshEnc(text) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', mshKey(), iv); const enc = Buffer.concat([c.update(text, 'utf8'), c.final()]); return { iv: iv.toString('base64'), enc: enc.toString('base64'), tag: c.getAuthTag().toString('base64') }; }
function mshDec(o) { const d = crypto.createDecipheriv('aes-256-gcm', mshKey(), Buffer.from(o.iv, 'base64')); d.setAuthTag(Buffer.from(o.tag, 'base64')); return Buffer.concat([d.update(Buffer.from(o.enc, 'base64')), d.final()]).toString('utf8'); }
const mshYear = () => { const n = new Date(); return n.getMonth() >= 7 ? n.getFullYear() + 1 : n.getFullYear(); };   // שנת הלימודים לפי משוב (תשפ"ז = 2027)
async function mshLogin({ semel, year, username, password }) {
  const r = await fetch(MSH + '/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
    body: JSON.stringify({ semel: +semel, year: +year, username, password, appName: 'info.mashov.students', apiVersion: '3.20210425', appVersion: '3.20210425', appBuild: '3.20210425', deviceUuid: 'chrome', devicePlatform: 'chrome', deviceManufacturer: 'win', deviceModel: 'desktop', deviceVersion: '120.0.0.0' }) });
  console.log('mashov login', r.status);
  if (r.status === 401 || r.status === 403) throw new HttpsError('permission-denied', 'שם המשתמש או הסיסמה של משוב לא נכונים');
  if (!r.ok) throw new HttpsError('unavailable', 'משוב לא ענה (' + r.status + ')');
  const body = await r.json().catch(() => ({}));
  const uid = body && body.credential && body.credential.userId;
  const csrf = r.headers.get('x-csrf-token') || '';
  const cookies = (r.headers.getSetCookie ? r.headers.getSetCookie() : []).map(c => c.split(';')[0]).filter(Boolean);
  if (!uid) throw new HttpsError('unavailable', 'משוב לא החזיר משתמש – אולי הכניסה אצלם השתנתה');
  return { uid, headers: { 'X-Csrf-Token': csrf, Cookie: [...cookies, 'Csrf-Token=' + csrf].join('; '), Accept: 'application/json' } };
}
async function mshGet(s, path) { const r = await fetch(MSH + path, { headers: { ...s.headers, 'User-Agent': 'Mozilla/5.0' } }); console.log('mashov get', path.replace(/\/students\/[^/]+/, '/students/*'), r.status); if (!r.ok) return null; return r.json().catch(() => null); }
const ymd = t => { const d = new Date(t); return isNaN(d) ? '' : new Date(d.getTime() + 10800000).toISOString().slice(0, 10); };
function grType(n) {
  n = String(n || '');
  if (/מבחן|בחינה|מתכונת|בגרות/.test(n)) return 'מבחנים';
  if (/בוחן|בחנים|(^|\s)בחן/.test(n)) return 'בחנים';
  if (/עבוד|פרויקט|פרוייקט|מטלה|מטלת/.test(n)) return 'עבודות';
  if (/שיעורי.?בית|ש["״]ב/.test(n)) return 'שיעורי בית';
  if (/השתתפות|התנהגות|נוכחות/.test(n)) return 'השתתפות';
  return '';
}
async function mshSync(uid) {
  const cs = await db.doc(`mashovCreds/${uid}`).get();
  if (!cs.exists) throw new HttpsError('failed-precondition', 'עוד לא התחברת למשוב');
  const c = cs.data(); const s = await mshLogin({ ...c, password: mshDec(c.pw) });
  const [gr, hw, bh] = await Promise.all([mshGet(s, `/students/${s.uid}/grades`), mshGet(s, `/students/${s.uid}/homework`), mshGet(s, `/students/${s.uid}/behave`)]);
  const out = { grades: 0, hw: 0, behave: 0 };
  // ציונים → meta/grades (רק ציון שהוא מספר; לא נוגעים בציונים שהוספת בעצמך)
  if (Array.isArray(gr)) {
    const ref = db.doc(`users/${uid}/meta/grades`), cur = await ref.get(), d = cur.exists ? cur.data() : {};
    const items = Array.isArray(d.items) ? d.items : [];
    for (const g of gr) {
      if (g.grade === null || g.grade === undefined || g.grade === '') continue;
      const val = Number(g.grade); if (!isFinite(val)) continue;
      const id = 'm' + (g.id || g.gradingEventId), n = String(g.gradingEvent || g.gradeType || 'ציון').slice(0, 80);
      const it = { id, s: String(g.subjectName || g.groupName || '').slice(0, 40), n, g: val, t: grType(n + ' ' + (g.gradeType || '')), d: ymd(g.eventDate || g.timestamp) };
      const i = items.findIndex(x => x.id === id);
      if (i < 0) { items.push(it); out.grades++; } else if (items[i].g !== val) { items[i] = { ...items[i], g: val }; out.grades++; }
    }
    await ref.set({ items, updatedAt: Date.now() }, { merge: true });
  }
  // שיעורי בית מ-3 השבועות האחרונים → היומן (כל אחד פעם אחת, לא דורסים "בוצע")
  if (Array.isArray(hw)) {
    const from = ymd(Date.now() - 21 * 864e5);
    for (const h of hw) {
      const date = ymd(h.lessonDate), text = String(h.homework || '').trim();
      if (!date || date < from || !text) continue;
      const ref = db.doc(`users/${uid}/events/mashov-hw-${String(h.lessonId || date + text.length).replace(/[^\w-]/g, '')}`);
      if ((await ref.get()).exists) continue;
      await ref.set({ title: `${h.subjectName || 'שיעורי בית'}: ${text}`.slice(0, 80), note: text.slice(0, 1000) + '\n(ממשוב – ניתן בשיעור)', type: 'hw', date, time: '', done: false, createdAt: Date.now(), mashov: true });
      out.hw++;
    }
  }
  // התנהגות (חיסורים, איחורים, הערות) – 40 האחרונים, לחלון של משוב באתר
  const beh = Array.isArray(bh) ? bh.map(b => ({ d: ymd(b.lessonDate || b.timestamp), s: String(b.subject || '').slice(0, 40), n: String(b.achvaName || '').slice(0, 60), j: !!(b.justificationId > 0 || b.justified > 0) })).filter(b => b.d && b.n).sort((a, b) => b.d.localeCompare(a.d)).slice(0, 40) : [];
  out.behave = beh.length;
  await db.doc(`users/${uid}/meta/mashov`).set({ on: true, last: Date.now(), err: null, beh, got: out, ok: { grades: Array.isArray(gr), hw: Array.isArray(hw), behave: Array.isArray(bh) } }, { merge: true });
  return out;
}
// חומר למבחן מהמשוב: הודעות מהמורים ושיעורי בית של המקצוע (לתוכנית למידה באתר)
const mshNorm = t => String(t || '').replace(/["׳״'`]/g, '').replace(/[^\u0590-\u05FFa-zA-Z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
const mshText = h => String(h || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|tr)>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
async function mshMaterial(uid, q) {
  const cs = await db.doc(`mashovCreds/${uid}`).get();
  if (!cs.exists) throw new HttpsError('failed-precondition', 'עוד לא התחברת למשוב');
  const c = cs.data(); const s = await mshLogin({ ...c, password: mshDec(c.pw) });
  const nq = mshNorm(q), words = nq.split(' ').filter(w => w.length >= 2);
  const hit = t => { const n = mshNorm(t); return !!n && (n.includes(nq) || (nq.length >= 2 && nq.includes(n)) || words.some(w => w.length >= 3 && n.includes(w))); };
  const out = [];
  // שיעורי בית של המקצוע (כל השנה, החדשים קודם)
  const hw = await mshGet(s, `/students/${s.uid}/homework`);
  if (Array.isArray(hw)) hw.filter(h => hit(h.subjectName) && String(h.homework || '').trim()).sort((a, b) => String(b.lessonDate).localeCompare(String(a.lessonDate))).slice(0, 25)
    .forEach(h => out.push({ k: 'hw', id: 'h' + (h.lessonId || ''), t: String(h.homework).trim().slice(0, 120), d: ymd(h.lessonDate), text: String(h.homework).trim().slice(0, 3000), from: String(h.subjectName || '') }));
  // הודעות במשוב: נושא / שולח / תוכן שקשורים למקצוע
  const inbox = await mshGet(s, '/mail/inbox/conversations?skip=0&take=60');
  const convs = Array.isArray(inbox) ? inbox : [];
  const pick = [];
  for (const cv of convs) {
    const m0 = Array.isArray(cv.messages) ? cv.messages[0] || {} : {};
    const blob = [cv.subject, m0.senderName, m0.sender, m0.body, m0.preview].join(' ');
    if (hit(blob)) pick.push(cv);
    if (pick.length >= 8) break;
  }
  for (const cv of pick) {
    const full = await mshGet(s, `/mail/conversations/${encodeURIComponent(cv.conversationId)}`);
    const msgs = full && Array.isArray(full.messages) ? full.messages : Array.isArray(cv.messages) ? cv.messages : [];
    const text = msgs.map(m => mshText(m.body || m.content || '')).filter(Boolean).join('\n\n').slice(0, 6000);
    const files = msgs.flatMap(m => Array.isArray(m.files) ? m.files : []).map(f => String(f.fileName || f.name || '')).filter(Boolean).slice(0, 10);
    const m0 = msgs[0] || {};
    out.push({ k: 'mail', id: 'm' + cv.conversationId, t: String(cv.subject || 'הודעה').slice(0, 120), d: ymd(cv.sendTime || m0.sendTime), text, files, from: String(m0.senderName || m0.sender || '').slice(0, 60) });
  }
  console.log('mashov mat', q, 'hw', out.filter(x => x.k === 'hw').length, 'mail', pick.length, 'inbox', convs.length);
  return { items: out };
}
let mshSchools = null;
exports.mashov = onCall({ region: 'me-west1', secrets: [MASHOV_KEY], timeoutSeconds: 120 }, async req => {
  const uid = req.auth && req.auth.uid;
  if (!uid || !isOwner(req.auth.token)) throw new HttpsError('permission-denied', 'החיבור למשוב רק לבעל האתר');
  const a = (req.data && req.data.a) || '';
  if (a === 'schools') {
    if (!mshSchools || !mshSchools.length) { const r = await fetch(MSH + '/schools', { headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' } }); const l = r.ok ? await r.json().catch(() => []) : []; console.log('mashov schools', r.status, Array.isArray(l) ? l.length : typeof l); mshSchools = (Array.isArray(l) ? l : []).map(x => ({ id: x.semel, n: x.name })).filter(x => x.id && x.n); if (!mshSchools.length) throw new HttpsError('unavailable', 'משוב לא החזיר רשימת בתי ספר (' + r.status + ')'); }
    return { schools: mshSchools, year: mshYear() };
  }
  if (a === 'save') {
    const { semel, username, password } = req.data; const year = +req.data.year || mshYear();
    if (!/^\d{3,8}$/.test(String(semel)) || typeof username !== 'string' || typeof password !== 'string' || !username || !password || username.length > 60 || password.length > 100) throw new HttpsError('invalid-argument', 'חסרים פרטים');
    await mshLogin({ semel, year, username, password });          // בודקים שזה עובד לפני ששומרים
    await db.doc(`mashovCreds/${uid}`).set({ semel: +semel, year, username, pw: mshEnc(password), at: Date.now() });
    return mshSync(uid);
  }
  if (a === 'sync') return mshSync(uid).catch(async e => { await db.doc(`users/${uid}/meta/mashov`).set({ err: String(e.message || e).slice(0, 200), errAt: Date.now() }, { merge: true }); throw e; });
  if (a === 'mat') return mshMaterial(uid, String((req.data && req.data.q) || '').slice(0, 60));
  if (a === 'off') { await db.doc(`mashovCreds/${uid}`).delete(); await db.doc(`users/${uid}/meta/mashov`).set({ on: false, beh: [] }, { merge: true }); return { ok: true }; }
  throw new HttpsError('invalid-argument', 'פעולה לא ידועה');
});
// כל יום ב-16:00 (שעון ישראל) – מביא דברים חדשים ממשוב לבד
exports.mashovDaily = onSchedule({ schedule: '0 16 * * *', timeZone: 'Asia/Jerusalem', region: 'me-west1', secrets: [MASHOV_KEY], timeoutSeconds: 300 }, async () => {
  const all = await db.collection('mashovCreds').get();
  for (const d of all.docs) await mshSync(d.id).catch(e => db.doc(`users/${d.id}/meta/mashov`).set({ err: String(e.message || e).slice(0, 200), errAt: Date.now() }, { merge: true }));
});

// ================================================================================================
// 📲 בוט וואטסאפ: מצלמים את הלוח, שולחים לבוט, והטקסט נכנס לבד למחברת המתאימה (למשל "מתמטיקה").
// איך זה עובד:
//   1. באתר: תפריט ← "וואטסאפ" ← מקבלים קוד של 6 ספרות (waLink) ושולחים אותו לבוט. ככה המספר מחובר לחשבון.
//   2. Meta שולחת כל הודעה לבוט לכתובת whatsapp. היא נשמרת ב-waInbox ועונים 200 מיד (Meta לא אוהבת לחכות).
//   3. waProcess קורא את התמונה עם Gemini, בוחר מחברת (לפי הכיתוב של התמונה, ואם אין – לפי התוכן),
//      מוסיף לסוף המחברת את התמונה ואת הטקסט, ועונה בוואטסאפ לאיזו מחברת זה נכנס.
// הבוט עושה רק את זה: מקבל תמונות ושומר אותן במחברת. הוא לא צ'אט כללי (כך דורשים הכללים של WhatsApp Business).
// הגדרה: ראו WHATSAPP_SETUP.md
// ================================================================================================
const { onRequest } = require('firebase-functions/v2/https');

const { defineString } = require('firebase-functions/params');
const { FieldValue } = require('firebase-admin/firestore');
const WA_TOKEN = defineSecret('WA_TOKEN');               // טוקן קבוע של System User ב-Meta
const WA_APP_SECRET = defineSecret('WA_APP_SECRET');     // App secret – לבדוק שההודעה באמת מ-Meta
const WA_VERIFY = defineSecret('WA_VERIFY_TOKEN');       // מחרוזת שאנחנו ממציאים, לאימות ה-webhook
const WA_PHONE_ID = defineString('WA_PHONE_ID');         // Phone number ID של הבוט (בקובץ functions/.env)
const GRAPH = 'https://graph.facebook.com/' + (process.env.WA_GRAPH_VERSION || 'v23.0');
const SITE = 'https://amitshabatgoltz-create.github.io/my-notebooks/';
const WA_REGION = 'europe-west1';
const phoneKey = p => crypto.createHash('sha256').update('my-notebooks-wa:' + String(p)).digest('hex');
const CODE_MIN = 10;   // הקוד תקף 10 דקות

// אותן הוראות כמו "צילום לוח" באתר (OCR_PROMPT ב-app.js), בקיצור
const WA_OCR_PROMPT = `אתה מקבל תמונה של לוח בכיתה, דף מחברת בכתב יד או דף מודפס, בעברית (לפעמים גם אנגלית/מתמטיקה).
זה צילום אמיתי מטלפון: לפעמים בזווית, מטושטש, עם צל או השתקפות. אם יש טקסט – קרא אותו בכל זאת.
הקלד את כל התוכן בדיוק כפי שהוא כתוב, לפי הסדר (מימין לשמאל, מלמעלה למטה).
החזר HTML נקי בלבד, בלי הסברים ובלי \`\`\`:
- כותרות: <h2> לכותרת ראשית, <h3> לכותרת משנה. טקסט: <p>. רשימות: <ul>/<ol> עם <li>. טבלה: <table> עם <tr>/<td>. הדגשה: <b>.
- חצים וקשרים בין רעיונות: כתוב כטקסט עם "←".
- לא להמציא. כתוב רק מילים שבאמת רואים. אל תשלים, אל תסכם, אל תנסח מחדש.
- מילה לא ברורה: כתוב את מה שהכי קרוב לצורת האותיות. חלק שלא קריא בכלל – דלג.
- דלג על דברים שלא קשורים לחומר: רשימת תורנים ושמות תלמידים, תאריך בפינת הלוח, "לא למחוק", הודעות כלליות.`;

const WA_TAGS = new Set(['h2', 'h3', 'h4', 'p', 'ul', 'ol', 'li', 'b', 'strong', 'i', 'em', 'u', 'br', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'sub', 'sup']);
// HTML מ-Gemini: משאירים רק תגיות פשוטות ובלי שום מאפיין (האתר מנקה שוב כשהוא פותח את המחברת)
function waCleanHtml(s) {
  return String(s || '')
    .replace(/<(script|style|iframe|object)[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?([a-zA-Z0-9]+)(\s[^>]*)?>/g, (m, t) => { t = t.toLowerCase(); return WA_TAGS.has(t) ? (m[1] === '/' ? `</${t}>` : `<${t}>`) : ''; })
    .replace(/^```(?:html)?\s*/i, '').replace(/```\s*$/, '').trim().slice(0, 200000);
}
const norm = s => String(s || '').toLowerCase().replace(/["׳״'`]/g, '').replace(/[.,:;!?()\-–_]/g, ' ').replace(/\s+/g, ' ').trim();
const escHtml = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function waSend(to, body) {
  try {
    const r = await fetch(`${GRAPH}/${WA_PHONE_ID.value().trim()}/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${WA_TOKEN.value().trim()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: String(body).slice(0, 4000), preview_url: false } }),
    });
    if (!r.ok) { console.warn('wa send', r.status, (await r.text()).slice(0, 300)); return false; }
    return true;
  } catch (e) { console.warn('wa send', String(e && e.message).slice(0, 200)); return false; }
}

async function waMedia(id) {
  const h = { Authorization: `Bearer ${WA_TOKEN.value().trim()}` };
  const meta = await (await fetch(`${GRAPH}/${encodeURIComponent(id)}`, { headers: h })).json();
  if (!meta || !meta.url) throw new Error('media-meta');
  if (meta.file_size && meta.file_size > 16e6) throw new Error('too-big');
  const r = await fetch(meta.url, { headers: h });
  if (!r.ok) throw new Error('media-get ' + r.status);
  return { buf: Buffer.from(await r.arrayBuffer()), mime: meta.mime_type || 'image/jpeg' };
}

// התמונה נשמרת כמו באתר: users/<uid>/images/<id> עם data URL קטן מ-900KB
async function waSaveImage(uid, buf) {
  const sharp = require('sharp');
  let side = 1400, q = 80, out;
  for (let i = 0; i < 6; i++) {
    out = await sharp(buf).rotate().resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: q }).toBuffer();
    if (out.length * 4 / 3 < 880000) break;
    side = Math.round(side * 0.8); q = Math.max(50, q - 8);
  }
  const ref = db.collection(`users/${uid}/images`).doc();
  await ref.set({ data: 'data:image/jpeg;base64,' + out.toString('base64'), createdAt: Date.now(), from: 'whatsapp' });
  return ref.id;
}

// ---- 1. האתר מבקש קוד חיבור / ניתוק ----
exports.waLink = onCall({ region: WA_REGION }, async req => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'login');
  const uid = req.auth.uid, a = (req.data || {}).a;
  if (a === 'code') {
    for (let i = 0; i < 5; i++) {
      const code = String(crypto.randomInt(100000, 1000000));
      try { await db.doc(`waCodes/${code}`).create({ uid, exp: Date.now() + CODE_MIN * 60000 }); return { code, minutes: CODE_MIN }; }
      catch { /* הקוד תפוס – מנסים אחר */ }
    }
    throw new HttpsError('unavailable', 'נסו שוב');
  }
  if (a === 'off') {
    const ref = db.doc(`users/${uid}/meta/whatsapp`); const sn = await ref.get();
    if (sn.exists && sn.data().key) await db.doc(`waLinks/${sn.data().key}`).delete().catch(() => {});
    await ref.delete().catch(() => {}); await db.doc(`waAdmin/${uid}`).delete().catch(() => {});
    return { ok: true };
  }
  throw new HttpsError('invalid-argument', 'bad-action');
});

// ---- 2. Meta שולחת לכאן כל הודעה ----
exports.whatsapp = onRequest({ region: WA_REGION, secrets: [WA_APP_SECRET, WA_VERIFY], maxInstances: 5, invoker: 'public' }, async (req, res) => {
  if (req.method === 'GET') {   // אימות חד-פעמי כשמגדירים את ה-webhook ב-Meta
    if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === WA_VERIFY.value().trim()) return res.status(200).send(String(req.query['hub.challenge'] || ''));
    return res.sendStatus(403);
  }
  if (req.method !== 'POST') return res.sendStatus(405);
  // בודקים שההודעה באמת מ-Meta (חתימה עם ה-App secret)
  const sig = String(req.get('x-hub-signature-256') || '');
  const want = 'sha256=' + crypto.createHmac('sha256', WA_APP_SECRET.value().trim()).update(req.rawBody || Buffer.alloc(0)).digest('hex');
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return res.sendStatus(401);
  const msgs = [];
  for (const e of (req.body && req.body.entry) || []) for (const c of e.changes || []) for (const m of (c.value && c.value.messages) || []) msgs.push(m);
  await Promise.all(msgs.slice(0, 20).map(m => {
    const d = { from: String(m.from || '').replace(/\D/g, '').slice(0, 20), type: String(m.type || ''), at: Date.now() };
    if (!d.from) return null;
    if (m.type === 'text') d.text = String((m.text && m.text.body) || '').slice(0, 500);
    else if (m.type === 'image' && m.image) { d.media = String(m.image.id || ''); d.caption = String(m.image.caption || '').slice(0, 200); }
    else if (m.type === 'document' && m.document && /^(image\/|application\/pdf)/.test(m.document.mime_type || '')) { d.type = 'image'; d.media = String(m.document.id || ''); d.caption = String(m.document.caption || '').slice(0, 200); d.pdf = /pdf/.test(m.document.mime_type); }
    // create נכשל אם ההודעה כבר הגיעה – Meta לפעמים שולחת פעמיים, וככה מטפלים בה רק פעם אחת
    return db.doc(`waInbox/${crypto.createHash('sha256').update(String(m.id || Math.random())).digest('hex').slice(0, 40)}`).create(d).catch(() => {});
  }));
  res.sendStatus(200);
});

// ---- 3. מטפלים בהודעה ----
exports.waProcess = onDocumentCreated({ document: 'waInbox/{id}', region: WA_REGION, secrets: [WA_TOKEN, GEMINI_KEY, OPENAI_KEY], timeoutSeconds: 180, memory: '1GiB', maxInstances: 5, retry: false }, async ev => {
  const m = ev.data && ev.data.data(); if (!m || !m.from) return;
  try { await waHandle(m); }
  catch (e) { console.error('wa', String(e && e.message).slice(0, 300)); await waSend(m.from, 'משהו השתבש 😕 נסו לשלוח את התמונה שוב בעוד דקה.'); }
  finally { await ev.data.ref.update({ done: true, from: FieldValue.delete(), text: FieldValue.delete(), caption: FieldValue.delete() }).catch(() => {}); }
});

const WA_HELP = 'שלחו לכאן צילום של הלוח או של דף מהמחברת, והוא ייכנס לבד למחברת המתאימה 📷\nכדי לבחור מחברת, כתבו את השם שלה בכיתוב של התמונה (למשל: מתמטיקה).\nלמחיקה של מה שנכנס בפעם האחרונה כתבו: מחק\nלניתוק כתבו: ניתוק';

async function waHandle(m) {
  const key = phoneKey(m.from);
  const link = await db.doc(`waLinks/${key}`).get();
  const uid = link.exists ? link.data().uid : null;

  if (m.type === 'text') {
    const t = String(m.text || '').trim();
    const code = (t.match(/(?:^|\D)(\d{6})(?:\D|$)/) || [])[1];
    if (code) {   // חיבור המספר לחשבון
      const cref = db.doc(`waCodes/${code}`);
      const got = await db.runTransaction(async tx => {
        const c = await tx.get(cref);
        if (!c.exists || c.data().exp < Date.now()) return null;
        const u = c.data().uid; const mref = db.doc(`users/${u}/meta/whatsapp`); const prev = await tx.get(mref);
        if (prev.exists && prev.data().key && prev.data().key !== key) tx.delete(db.doc(`waLinks/${prev.data().key}`));
        if (uid && uid !== u) tx.delete(db.doc(`users/${uid}/meta/whatsapp`));   // המספר היה מחובר לחשבון אחר
        tx.delete(cref);
        tx.set(db.doc(`waLinks/${key}`), { uid: u, at: Date.now() });
        tx.set(mref, { on: true, key, last4: m.from.slice(-4), at: Date.now() });
        return u;
      });
      if (got) await waAdminMark(got, m.from);   // (12.12.2026) מנהל שחיבר וואטסאפ – מקבל לשם התראה על כל פנייה חדשה ב"צור קשר"
      return waSend(m.from, got ? '✅ מחובר! מעכשיו כל צילום של הלוח שתשלחו לכאן ייכנס למחברת המתאימה.\n\n' + WA_HELP : 'הקוד לא נכון או שעבר הזמן שלו. מקבלים קוד חדש באתר: תפריט ← וואטסאפ.');
    }
    // "מחק" – מוחקים מהמחברת את מה שהבוט הכניס בפעם האחרונה
    if (/^(מחק|תמחק|למחוק|בטל|ביטול|undo)/i.test(t) && !/(ניתוק|נתק)/.test(t)) {
      if (!uid) return waSend(m.from, 'קודם צריך לחבר את המספר באתר.');
      const mref = db.doc(`users/${uid}/meta/whatsapp`); const ms = await mref.get(); const u = ms.exists && ms.data().undo;
      if (!u || !u.nb) return waSend(m.from, 'אין משהו למחוק – עוד לא הכנסתי כלום, או שכבר מחקתי.');
      const ref = db.doc(`users/${uid}/notebooks/${u.nb}`); let ok = false, title = 'המחברת';
      await db.runTransaction(async tx => {
        const sn = await tx.get(ref); if (!sn.exists) return; const cur = sn.data(); title = cur.title || title;
        const html = String(cur.html || ''), i = html.lastIndexOf(u.block); if (i < 0) return;
        const rest = html.slice(0, i) + html.slice(i + u.block.length), now = Date.now(); ok = true;
        if (u.isNew && !rest.replace(/<[^>]+>/g, '').trim()) tx.update(ref, { html: rest, trashed: now, updatedAt: now, wa: { at: now, html: '' } });   // מחברת שהבוט יצר ונשארה ריקה – לפח
        else tx.update(ref, { html: rest, updatedAt: now, wa: { at: now, html: '' } });
      });
      await mref.set({ undo: null }, { merge: true });
      if (ok && u.img) await db.doc(`users/${uid}/images/${u.img}`).delete().catch(() => {});
      return waSend(m.from, ok ? `נמחק מהמחברת "${title}" ✓` : 'לא מצאתי את זה במחברת – אולי כבר שינית את זה באתר.');
    }
    if (/^(ניתוק|נתק|stop|unlink)$/i.test(t)) {
      if (uid) { await db.doc(`waLinks/${key}`).delete(); await db.doc(`users/${uid}/meta/whatsapp`).delete().catch(() => {}); await db.doc(`waAdmin/${uid}`).delete().catch(() => {}); }
      return waSend(m.from, 'התנתקתם. התמונות לא ייכנסו יותר למחברות. אפשר להתחבר שוב מהאתר מתי שרוצים.');
    }
    return waSend(m.from, uid ? WA_HELP : `היי! כדי שהתמונות ייכנסו למחברות שלכם, צריך קודם לחבר את המספר:\nבאתר ${SITE} ← תפריט ← וואטסאפ ← לשלוח לכאן את הקוד.`);
  }

  if (m.type !== 'image' || !m.media) return waSend(m.from, uid ? WA_HELP : `כדי להתחיל, מחברים את המספר באתר: ${SITE} ← תפריט ← וואטסאפ.`);
  if (!uid) return waSend(m.from, `קודם צריך לחבר את המספר לחשבון: ${SITE} ← תפריט ← וואטסאפ ← לשלוח לכאן את הקוד.`);

  // מכסה – בדיוק כמו "צילום לוח" באתר
  let owner = false, token = null;
  try { const { getAuth } = require('firebase-admin/auth'); const u = await getAuth().getUser(uid); token = { email: u.email, email_verified: u.emailVerified }; owner = isOwner(token); } catch {}
  const oa = await onOpenai(token);
  if (oa) { try { await aiGate(uid, token); } catch { return waSend(m.from, 'הקריאה של תמונות עם AI סגורה בחשבון הזה. הסיבה מופיעה באתר כשמנסים שם "צילום לוח".'); } }
  if (!owner) {
    try { await takeOne(uid, 'ocr'); }
    catch (e) { return waSend(m.from, String(e && e.message) === 'daily-limit' ? 'נגמרו התמונות להיום ⏰ מחר אפשר שוב.' : 'רגע, שלחתם הרבה בבת אחת. נסו שוב בעוד דקה.'); }
  }
  try { await takeGlobal('ocr', owner); }
  catch { if (!owner) await refundOne(uid, 'ocr'); return waSend(m.from, 'יש עכשיו עומס. נסו לשלוח שוב בעוד כמה דקות.'); }

  let done = false;
  waSend(m.from, 'קיבלתי! מקליד את מה שבתמונה… (בערך חצי דקה)');   // לא מחכים – שהתלמיד יידע שזה בדרך
  try {
    const { buf, mime } = await waMedia(m.media);
    const isPdf = m.pdf || /pdf/.test(mime);
    // המחברות של התלמיד (בלי מה שבפח)
    const snap = await db.collection(`users/${uid}/notebooks`).select('title', 'subject', 'trashed', 'updatedAt').get();
    const nbs = snap.docs.map(d => ({ id: d.id, ...d.data() })).filter(n => !n.trashed).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 40);
    // 1. הכיתוב של התמונה ("מתמטיקה", "היסטוריה") – הכי בטוח
    const cap = norm(m.caption);
    let target = null;
    if (cap) target = nbs.find(n => norm(n.title) === cap || norm(n.subject) === cap)
      || nbs.find(n => (norm(n.title) && (norm(n.title).includes(cap) || cap.includes(norm(n.title)))) || (norm(n.subject) && cap.includes(norm(n.subject))));
    // 2. אם אין – Gemini בוחר לפי התוכן מתוך הרשימה
    const list = nbs.map((n, i) => `${i + 1}. ${n.title || 'מחברת'}${n.subject ? ` (מקצוע: ${n.subject})` : ''}`).join('\n');
    const pick = target ? '' : `\n\nבסוף, בשורות נפרדות:
<!--nb: מספר-->  – המספר של המחברת שהכי מתאימה לתוכן מהרשימה למטה, לפי המקצוע. אם אף אחת לא מתאימה באמת – 0.
<!--subject: שם המקצוע בקצרה, למשל מתמטיקה / תנ"ך / אנגלית-->
${cap ? `התלמיד כתב ליד התמונה: "${String(m.caption).slice(0, 100)}" – אם זה שם של מקצוע, הוא קובע.\n` : ''}המחברות של התלמיד:\n${list || '(אין עדיין מחברות)'}`;
    const parts = [{ inlineData: { mimeType: isPdf ? 'application/pdf' : (/^image\//.test(mime) ? mime : 'image/jpeg'), data: buf.toString('base64') } }, { text: WA_OCR_PROMPT + pick }];
    // Gemini לפעמים עמוס (503) – מנסים כמה פעמים עם הפסקה, ועוברים למודל השני אם צריך
    // מהר: חשיבה קצרה, וכל ניסיון עד 40 שנ' (בלי זה ניסיון אחד יכול לחכות דקה ויותר)
    const T = { httpOptions: { timeout: 40000 } };
    const tries = [[MODELS[0], { temperature: 0, thinkingConfig: { thinkingLevel: 'LOW' }, mediaResolution: 'MEDIA_RESOLUTION_HIGH', ...T }, 0], [OCR_MODEL, { temperature: 0, thinkingConfig: { thinkingLevel: 'LOW' }, ...T }, 1500], [MODELS[0], { temperature: 0, ...T }, 5000], [OCR_MODEL, { temperature: 0, ...T }, 10000]];
    let r, lastErr;
    const ai = oa ? null : await gemini();
    if (oa) for (const [tier, wait] of [['strong', 0], ['strong', 1500], ['light', 4000]]) {
      if (wait) await new Promise(ok => setTimeout(ok, wait));
      try {
        const key = OPENAI_KEY.value().trim(), x = await oai.ask(key, { tier, parts, level: 'LOW', uid, timeout: 50000 });
        oaSave(tier, x, 'ocr'); r = { text: x.f === 'SAFETY' || await oai.moderate(key, x.t, oai.limitsFor('ocr', false)) ? '' : x.t }; break;
      } catch (e) { lastErr = e.oa === 'busy' || e.oa === 'quota' ? new Error('503 busy') : e; console.warn('wa openai', tier, String(e && e.message).slice(0, 160)); if (!['busy', 'quota'].includes(e.oa)) break; }
    }
    else for (const [model, config, wait] of tries) {
      if (wait) await new Promise(ok => setTimeout(ok, wait));
      try { r = await ai.models.generateContent({ model, contents: [{ role: 'user', parts }], config }); break; }
      catch (e) { lastErr = e; console.warn('wa gemini', model, String(e && e.message).slice(0, 160)); }
    }
    if (!r) { const busy = /503|UNAVAILABLE|overloaded|high demand|429/i.test(String(lastErr && lastErr.message)); if (busy) { done = false; return waSend(m.from, 'ה-AI עמוס עכשיו. נסו לשלוח את התמונה שוב בעוד כמה דקות.'); } throw lastErr; }
    const raw = String(r.text || '');
    const html = waCleanHtml(raw);
    if (!html.replace(/<[^>]+>/g, '').trim()) { if (!owner) await refundOne(uid, 'ocr'); done = true; return waSend(m.from, 'לא מצאתי טקסט בתמונה 🤔 נסו צילום קרוב וברור יותר.'); }
    const subject = ((raw.match(/<!--\s*subject:\s*([^>]*?)\s*-->/) || [])[1] || '').replace(/[<>]/g, '').slice(0, 40);
    if (!target) { const k = +((raw.match(/<!--\s*nb:\s*(\d+)\s*-->/) || [])[1] || 0); if (k >= 1 && k <= nbs.length) target = nbs[k - 1]; }
    if (!target && subject) target = nbs.find(n => norm(n.subject) === norm(subject) || norm(n.title) === norm(subject)) || null;

    const imgId = isPdf ? null : await waSaveImage(uid, buf).catch(e => { console.warn('wa img', String(e && e.message).slice(0, 200)); return null; });
    const d = new Date(Date.now() + 2 * 3600e3);   // התאריך לפי שעון ישראל (בערך – מספיק לכותרת)
    const when = `${d.getUTCDate()}/${d.getUTCMonth() + 1}`;
    const block = `<h3>מהלוח · ${when}</h3>${imgId ? `<p><img data-img="${imgId}" data-u="${uid}"></p>` : ''}${html}<p><br></p>`;
    const now = Date.now(); let title, newNbId = null;
    if (target) {
      const ref = db.doc(`users/${uid}/notebooks/${target.id}`);
      await db.runTransaction(async tx => {
        const sn = await tx.get(ref); const cur = sn.exists ? sn.data() : {};
        title = cur.title || target.title || 'המחברת';
        tx.update(ref, { html: (cur.html || '') + block, updatedAt: now, wa: { at: now, html: block } });
      });
    } else {
      title = (cap && m.caption.trim().slice(0, 40)) || subject || 'מהוואטסאפ';
      newNbId = (await db.collection(`users/${uid}/notebooks`).add({ title, ...(subject ? { subject } : {}), color: '#2f5bd3', html: block, createdAt: now, updatedAt: now, wa: { at: now, html: block } })).id;
    }
    done = true;
    const nbId = target ? target.id : newNbId;
    await db.doc(`users/${uid}/meta/whatsapp`).set({ last: now, count: FieldValue.increment(1), undo: nbId ? { nb: nbId, block, img: imgId || null, isNew: !target, at: now } : null }, { merge: true }).catch(() => {});
    return waSend(m.from, `✅ נכנס ${target ? 'לסוף המחברת' : 'למחברת חדשה'} "${title}"\n${SITE}${target ? '' : '\n\nבפעם הבאה אפשר לכתוב את שם המחברת בכיתוב של התמונה, והיא תיכנס בדיוק לשם.'}`);
  } finally {
    if (!done && !owner) await refundOne(uid, 'ocr');
  }
}

// 🔒 מי מורשה בערוץ המהיר (Realtime Database) של מחברת משותפת.
// הכללים של RTDB לא יכולים לקרוא את Firestore, אז השרת מעתיק לשם את ההרשאות: acl/{share} = { o: בעלים, m: הרשאת הקישור, u: {uid: הרשאה אישית} }
// בלי זה, כל מי שמחובר ויודע את קוד הקישור (גם מי שקיבל רק צפייה, או שהוסר) יכול היה לשלוח תוכן לעורכים ולשנות את המחברת
const { getDatabase } = require('firebase-admin/database');
const RTDB_URL = 'https://my-notebooks-32ffd-default-rtdb.europe-west1.firebasedatabase.app';
const rtdb = () => getDatabase(undefined, RTDB_URL);
const aclMode = m => ['view', 'copy', 'edit', 'none'].includes(m) ? m : 'view';
exports.shareAcl = onDocumentWritten({ document: 'shares/{id}', region: 'europe-west1' }, async ev => {
  const id = ev.params.id, a = ev.data && ev.data.after && ev.data.after.exists ? ev.data.after.data() : null;
  const b = ev.data && ev.data.before && ev.data.before.exists ? ev.data.before.data() : null;
  const ref = rtdb().ref(`acl/${id}`);
  if (!a) { await ref.remove(); return; }
  const m = a.locked === true ? 'none' : aclMode(a.mode);
  if (b && b.owner === a.owner && (b.locked === true ? 'none' : aclMode(b.mode)) === m) {
    const has = await ref.child('o').get(); if (has.exists()) return;   // לא השתנה כלום שקשור להרשאות
  }
  await ref.update({ o: String(a.owner || ''), m });
});
exports.memberAcl = onDocumentWritten({ document: 'shares/{id}/members/{uid}', region: 'europe-west1' }, async ev => {
  const { id, uid } = ev.params;
  const a = ev.data && ev.data.after && ev.data.after.exists ? ev.data.after.data() : null;
  const b = ev.data && ev.data.before && ev.data.before.exists ? ev.data.before.data() : null;
  const ref = rtdb().ref(`acl/${id}/u/${uid}`);
  if (!a) { await ref.remove(); return; }
  if (b && b.mode === a.mode) { const has = await ref.get(); if (has.exists()) return; }   // "מחובר עכשיו" כל דקה – לא נוגעים
  await ref.set(aclMode(a.mode));
});
// מילוי חד-פעמי למחברות שכבר שותפו (רק בעל האתר)
exports.aclBackfill = onCall({ region: 'europe-west1', timeoutSeconds: 300 }, async req => {
  if (!req.auth || !isOwner(req.auth.token)) throw new HttpsError('permission-denied', 'רק לבעל האתר');
  const shares = await db.collection('shares').get(); let n = 0, u = 0;
  for (const s of shares.docs) {
    const a = s.data(); const out = { o: String(a.owner || ''), m: a.locked === true ? 'none' : aclMode(a.mode), u: {} };
    const ms = await s.ref.collection('members').get();
    ms.docs.forEach(d => { out.u[d.id] = aclMode(d.data().mode); u++; });
    await rtdb().ref(`acl/${s.id}`).set(out); n++;
  }
  return { shares: n, members: u };
});

// ===== תזכורות בהתראות (Push, 27.11.2026, אבא) =====
// האתר שומר מנוי ב-users/{uid}/push/{id} {sub: {endpoint, keys}, at, dev}. כל ערב ב-18:30 (שעון ישראל) – לכל מי שיש לו מנוי:
// מבחן מחר / מבחן בעוד יומיים / ש"ב למחר (pushDaily), ובשישי ב-10:00 מבחני השבוע הבא (pushWeekend). לכל היותר התראה אחת בכל ריצה לכל מכשיר.
// Web Push רגיל (לא FCM) עם מפתחות VAPID: הציבורי באתר (VAPID_PUBLIC ב-app.js), הפרטי בסוד VAPID_PRIVATE.
const VAPID_PRIVATE = defineSecret('VAPID_PRIVATE');
const VAPID_PUBLIC = 'BFL6jvPSyZE4B1BkVHHdeJw3fTdfGlemsHrWqR96nY3bk1RyBi-ZrJjc33bS9irogF87B-JFH7fvKcZfq6ydmMA';
const SITE_URL = 'https://amitshabatgoltz-create.github.io/my-notebooks/';
function pushLib() { const wp = require('web-push'); wp.setVapidDetails(SITE_URL, VAPID_PUBLIC, VAPID_PRIVATE.value().trim()); return wp; }
const ilKey = add => { const t = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Jerusalem' }), d = new Date(t + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + add); return d.toISOString().slice(0, 10); };   // תאריך בשעון ישראל (כולל שעון חורף/קיץ)
const shortT = t => { t = String(t || '').trim(); return t.length > 60 ? t.slice(0, 58) + '…' : t; };
// (28.11.2026, אבא) מבחן: יומיים לפני ויום לפני. בכל ערב לכל היותר התראה אחת: מבחן מחר > מבחן בעוד יומיים > ש"ב למחר (ואם יש גם ש"ב – מוסיפים שורה)
const HE_DAY = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
const dayOf = k => HE_DAY[new Date(k + 'T12:00:00Z').getUTCDay()];
// החוגים הקבועים (users/{uid}/meta/activities, 28.11.2026): מה יש ביום מסוים, ויום לפני מבחן
const actsOnKey = (acts, k) => { const d = new Date(k + 'T12:00:00Z').getUTCDay(); return (acts || []).flatMap(a => (a.days || []).filter(x => x.d === d).map(x => a.n + (x.t ? ' עד ' + x.t : x.f ? ' ב-' + x.f : ''))); };
const prevKey = k => { const d = new Date(k + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); };
function pushMsgFor(evs, d1, d2, acts) {
  const open = evs.filter(e => !e.done);
  const t1 = open.filter(e => e.type === 'test' && e.date === d1), t2 = open.filter(e => e.type === 'test' && e.date === d2), hw = open.filter(e => e.type === 'hw' && e.date === d1);
  const hwLine = hw.length ? `\nושיעורי בית למחר: ${hw.slice(0, 2).map(e => shortT(e.title)).join(' · ')}` : '';
  if (t1.length) return { title: t1.length === 1 ? `מחר: ${shortT(t1[0].title)}` : `מחר ${t1.length} מבחנים`, body: (t1.length === 1 ? 'בהצלחה! עוד חזרה קצרה הערב – אפשר דף תרגול או כרטיסיות באתר.' : t1.map(e => shortT(e.title)).join(' · ')) + hwLine, tag: 'test-' + d1 };
  if (t2.length) {   // מחר (= יום לפני המבחן) יש חוג → להתחיל כבר היום
    const busy = actsOnKey(acts, d1);
    return { title: t2.length === 1 ? `בעוד יומיים: ${shortT(t2[0].title)}` : `בעוד יומיים ${t2.length} מבחנים`, body: (busy.length ? `מחר יש לך ${busy.join(' ו')} – עדיף להתחיל לחזור כבר היום.` : t2.length === 1 ? 'זה הזמן להתחיל לחזור על החומר. באתר אפשר לבנות תוכנית למידה.' : t2.map(e => shortT(e.title)).join(' · ')) + hwLine, tag: 'test2-' + d2 };
  }
  if (hw.length) return { title: hw.length === 1 ? 'שיעורי בית למחר' : `${hw.length} שיעורי בית למחר`, body: hw.slice(0, 3).map(e => shortT(e.title)).join(' · '), tag: 'hw-' + d1 };
  return null;
}
// סופ"ש: מבחנים בשבוע הבא (ראשון–חמישי) → "זה הזמן ללמוד למבחן!"
function pushWeekendMsg(evs, acts) {
  const t = evs.filter(e => !e.done && e.type === 'test').sort((a, b) => a.date.localeCompare(b.date));
  if (!t.length) return null;
  return { title: t.length === 1 ? 'סופ״ש = הזמן ללמוד למבחן!' : `סופ״ש = הזמן ללמוד ל-${t.length} מבחנים!`, body: t.slice(0, 4).map(e => { const b = actsOnKey(acts, prevKey(e.date)); return `${shortT(e.title)} (יום ${dayOf(e.date)}${b.length ? `, ויום לפני ${b.join(' ו')}` : ''})`; }).join(' · '), tag: 'weekend-' + t[0].date };
}
async function pushSendAll(wp, subs, msg) {
  let ok = 0;
  for (const s of subs) {
    try { await wp.sendNotification(s.data().sub, JSON.stringify({ ...msg, url: './?n=push' }), { TTL: 6 * 3600, urgency: 'normal' }); ok++; }
    catch (e) { const c = e && e.statusCode; if (c === 404 || c === 410) await s.ref.delete().catch(() => {}); else console.warn('push send', c, String(e && e.body || e && e.message).slice(0, 120)); }
  }
  return ok;
}
async function pushDevices() {   // אותו מכשיר (endpoint) רשום אצל כמה משתמשים (החליפו חשבון) – רק האחרון
  const all = await db.collectionGroup('push').get(), byEp = {};
  all.docs.forEach(d => { const x = d.data(); if (!x.sub || !x.sub.endpoint) return; const o = byEp[x.sub.endpoint]; if (!o || (x.at || 0) > (o.data().at || 0)) byEp[x.sub.endpoint] = d; });
  const byUid = {}; Object.values(byEp).forEach(d => { const uid = d.ref.parent.parent.id; (byUid[uid] = byUid[uid] || []).push(d); });
  return { n: Object.keys(byEp).length, byUid };
}
// שישי ב-10:00 (לפני שבת): מבחנים מראשון עד חמישי הבאים
exports.pushWeekend = onSchedule({ schedule: '0 10 * * 5', timeZone: 'Asia/Jerusalem', region: 'europe-west1', secrets: [VAPID_PRIVATE], timeoutSeconds: 300 }, async () => {
  const wp = pushLib(), from = ilKey(2), to = ilKey(6), { n, byUid } = await pushDevices();
  let users = 0, sent = 0;
  for (const [uid, subs] of Object.entries(byUid)) {
    try {
      const sn = await db.collection(`users/${uid}/events`).where('date', '>=', from).where('date', '<=', to).limit(60).get();
      const ad = await db.doc(`users/${uid}/meta/activities`).get().catch(() => null), acts = ad && ad.exists ? ad.data().items : [];
      const msg = pushWeekendMsg(sn.docs.map(d => d.data()), acts); if (!msg) continue;
      users++; sent += await pushSendAll(wp, subs, msg);
    } catch (e) { console.warn('pushWeekend', uid.slice(0, 6), String(e && e.message).slice(0, 100)); }
  }
  console.log('pushWeekend', JSON.stringify({ devices: n, users, sent, from, to }));
});
exports.pushDaily = onSchedule({ schedule: '30 18 * * *', timeZone: 'Asia/Jerusalem', region: 'europe-west1', secrets: [VAPID_PRIVATE], timeoutSeconds: 300 }, async () => {
  const wp = pushLib(), tm = ilKey(1), d2 = ilKey(2);
  const { n, byUid } = await pushDevices();
  let users = 0, sent = 0;
  for (const [uid, subs] of Object.entries(byUid)) {
    try {
      const sn = await db.collection(`users/${uid}/events`).where('date', 'in', [tm, d2]).limit(40).get();
      const ad = await db.doc(`users/${uid}/meta/activities`).get().catch(() => null), acts = ad && ad.exists ? ad.data().items : [];
      const msg = pushMsgFor(sn.docs.map(d => d.data()), tm, d2, acts); if (!msg) continue;
      users++; sent += await pushSendAll(wp, subs, msg);
    } catch (e) { console.warn('pushDaily', uid.slice(0, 6), String(e && e.message).slice(0, 100)); }
  }
  console.log('pushDaily', JSON.stringify({ devices: n, users, sent, tm }));
});
// מיד אחרי שמפעילים: התראת ניסיון למכשירים של מי שביקש (פעם בדקה לכל היותר)
// ===== ניהול האתר: כמה תלמידים השתמשו בכל פיצ'ר עד היום (30.11.2026, אבא) =====
// רק מנהלים. סופר רק מי שיש לו stats (= תלמידים, בלי המנהלים). מחזיר מספרים בלבד – בלי שמות
const ADMIN_HASH = ['696992ad6f8db2e6bfec3398b9b1ed3b123f1d15c30724c3f9a858fd729cb8e8', '320f2461e41929bbcdff8136b5076f6a7bba98b91bfb7298eab89d02e165f2ee', '848508550aed4b682f69211cefe1f810248ca9450b5c14d68e6b52d3b9e1dc7d'];
function isAdminTok(token) {
  if (isOwner(token)) return true;
  if (!token || !token.email || token.email_verified !== true) return false;
  return ADMIN_HASH.includes(crypto.createHash('sha256').update('my-notebooks:' + String(token.email).toLowerCase()).digest('hex'));
}
exports.featStats = onCall({ region: 'europe-west1', timeoutSeconds: 120, memory: '512MiB' }, async req => {
  if (!req.auth || !isAdminTok(req.auth.token)) throw new HttpsError('permission-denied', 'רק למנהלים');
  const kids = new Set((await db.collection('stats').select().get()).docs.map(d => d.id));
  const F = {}; const add = (k, uid) => { if (uid && kids.has(uid)) (F[k] = F[k] || new Set()).add(uid); };
  const uidOf = d => { const u = d.ref.parent.parent; return u ? u.id : ''; };
  const ev = await db.collectionGroup('events').select('type', 'planFor', 'fromClass').get();
  ev.docs.forEach(d => { const x = d.data(), u = uidOf(d); if (x.fromClass) { add('clsTests', u); return; } add('cal', u);
    if (x.type === 'test') add('test', u); if (x.type === 'hw') add('hw', u); if (x.planFor) add('plan', u); if (String(d.id).startsWith('mashov-')) add('mashov', u); });
  const meta = await db.collectionGroup('meta').get();
  meta.docs.forEach(d => { const x = d.data() || {}, u = uidOf(d);
    if (d.id === 'timetable' && Object.values(x.days || {}).some(a => Array.isArray(a) && a.some(Boolean))) add(x.fromClass ? 'clsTT' : 'tt', u);
    if (d.id === 'grades' && (x.items || []).length) add('grades', u);
    if (d.id === 'activities' && (x.items || []).length) add('acts', u);
    if (d.id === 'aimem' && (x.items || []).length) add('aimem', u);
  });
  (await db.collectionGroup('push').select().get()).docs.forEach(d => add('push', uidOf(d)));
  (await db.collectionGroup('cards').select().get()).docs.forEach(d => add('cards', uidOf(d)));
  (await db.collectionGroup('shared').select().get()).docs.forEach(d => add('joined', uidOf(d)));
  (await db.collection('shares').select('owner', 'src').get()).docs.forEach(d => { const x = d.data(); if (!x.src) add('share', x.owner); });
  (await db.collectionGroup('notebooks').select('kind', 'layout', 'starter').get()).docs.forEach(d => { const x = d.data(), u = uidOf(d);
    if (x.kind === 'pres' || x.layout === 'slides') add('pres', u); else if (!x.starter) add('nbOwn', u); });
  (await db.collection('streaks').select('best').get()).docs.forEach(d => { if ((d.data().best || 0) >= 7) add('streak7', d.id); });
  (await db.collection('wallet').select('owned', 'log', 'extra').get()).docs.forEach(d => { const x = d.data(); if ((x.owned || []).length || (x.log || []).some(l => l && String(l.t || '').startsWith('buy:')) || Object.keys((x.extra && x.extra.n) || {}).length) add('shop', d.id); });
  return { total: kids.size, at: Date.now(), f: Object.fromEntries(Object.entries(F).map(([k, v]) => [k, v.size])) };
});
exports.pushTest = onCall({ region: 'europe-west1', secrets: [VAPID_PRIVATE], timeoutSeconds: 30 }, async req => {
  const uid = req.auth && req.auth.uid; if (!uid) throw new HttpsError('unauthenticated', 'login');
  const ref = db.doc(`users/${uid}/meta/pushTest`), last = (await ref.get()).data();
  if (last && Date.now() - (last.at || 0) < 60000) return { ok: false, wait: true };
  await ref.set({ at: Date.now() });
  const subs = (await db.collection(`users/${uid}/push`).get()).docs;
  const n = await pushSendAll(pushLib(), subs, { title: 'התזכורות פועלות ✓', body: 'ככה זה ייראה: ערב לפני מבחן או שיעורי בית, תקבל/י כאן תזכורת.', tag: 'push-test' });
  return { ok: n > 0, n };
});

// 🙋 (29.11.2026, עמית) בקשה להצטרף למחברת משותפת: עותק אצל מי ששיתף (users/{owner}/shareReqs – האתר מציג כרטיס עם עריכה/צפייה/לא) + התראה לטלפון
exports.shareReqNote = onDocumentWritten({ document: 'shares/{sid}/requests/{uid}', region: 'europe-west1', secrets: [VAPID_PRIVATE], retry: false }, async ev => {
  const { sid, uid } = ev.params;
  const sh = await db.doc(`shares/${sid}`).get(); if (!sh.exists) return;
  const s = sh.data(), owner = s.owner; if (!owner) return;
  const ref = db.doc(`users/${owner}/shareReqs/${sid}_${uid}`);
  const after = ev.data && ev.data.after && ev.data.after.exists ? ev.data.after.data() : null;
  if (!after) { await ref.delete().catch(() => {}); return; }
  if (ev.data.before && ev.data.before.exists) return;   // רק בקשה חדשה
  const name = String(after.name || 'חבר').slice(0, 79), title = String(s.title || 'מחברת').slice(0, 80);
  await ref.set({ sid, uid, name, ...(after.email ? { email: String(after.email) } : {}), ...(after.msg ? { msg: String(after.msg).slice(0, 200) } : {}), want: after.want === 'view' ? 'view' : 'edit', title, nb: s.nb || '', viaView: !!s.src, at: Date.now() });
  try {
    const subs = (await db.collection(`users/${owner}/push`).get()).docs;
    if (subs.length) await pushSendAll(pushLib(), subs, { title: `${name} רוצה ${after.want === 'view' ? 'לצפות במחברת' : 'לערוך איתך מחברת'}`, body: `"${shortT(title)}"${after.msg ? ' – ' + shortT(after.msg) : ''}\nלחצו כדי לאשר או לא`, tag: `req-${sid}-${uid}` });
  } catch (e) { console.warn('shareReq push', String(e && e.message).slice(0, 100)); }
});

// ===== חנוכה (2.12.2026, עמית): "8 נרות – 8 מתנות". כל ערב מדליקים נר באתר → תיבה עם לומיקס =====
// אותה טבלה באתר (HAN_NIGHTS ב-app.js). לילה n = כמה ימים מהערב של הנר הראשון + 1 (שעון ישראל). יום אחרי הנר השמיני = יום לקבל את הפרס הגדול
// wallet.hanuka = {y, lit:[n], oil:[n], done}: done = '' / 'perk:<id>' / 'lx' / 'some'
const HAN_EVE = ['2026-12-04', '2027-12-24'];
const HAN_NIGHTS = [10, 10, 15, 15, 20, 20, 25, 0], HAN_GELT = 30, HAN_OIL = 15, HAN_ALL_LX = 150, HAN_SOME_LX = 60;
const HAN_PERKS = ['spcolors', 'spbg', 'funfont', 'accent', 'frame'];
const HAN_ORD = ['', 'הראשון', 'השני', 'השלישי', 'הרביעי', 'החמישי', 'השישי', 'השביעי', 'השמיני'];
function hanNow() {
  const t = Date.parse(ilKey(0) + 'T12:00:00Z');
  for (const e of HAN_EVE) { const d = Math.round((t - Date.parse(e + 'T12:00:00Z')) / 864e5); if (d >= 0 && d <= 8) return { y: +e.slice(0, 4), night: d + 1 }; }   // night 9 = היום שאחרי – רק פרס גדול ופך שמן
  return null;
}
exports.hanuka = onCall({ region: 'europe-west1', timeoutSeconds: 20 }, async req => {
  const uid = req.auth && req.auth.uid; if (!uid) throw new HttpsError('unauthenticated', 'login');
  const h = hanNow(); if (!h) throw new HttpsError('failed-precondition', 'not-hanuka');
  const data = req.data || {}, a = String(data.a || ''), ref = db.doc(`wallet/${uid}`);
  if (a === 'shared') {   // (2.12.2026) שיתוף של החנוכייה – רק ספירה
    if (!isOwner(req.auth.token)) await db.doc('hanStats/all').set({ shares: FieldValue.increment(1), last: Date.now() }, { merge: true }).catch(() => {});
    return { ok: true };
  }
  if (!['light', 'oil', 'final'].includes(a)) throw new HttpsError('invalid-argument', 'bad-action');
  const res = await db.runTransaction(async tx => {
    const sn = await tx.get(ref); const w = sn.exists ? sn.data() : {};
    const hn = w.hanuka && w.hanuka.y === h.y ? { ...w.hanuka } : { y: h.y, lit: [], oil: [], done: '' };
    const lit = [...(hn.lit || [])], oil = [...(hn.oil || [])], now = Date.now(), log = [...(w.log || [])], extra = {};
    let bal = w.bal || 0, got = 0, n = h.night, kind = a;
    if (a === 'light') {
      if (h.night > 8) throw new HttpsError('failed-precondition', 'over');
      if (lit.includes(n)) throw new HttpsError('already-exists', 'lit');
      lit.push(n);
      if (HAN_NIGHTS[n - 1]) { got += HAN_NIGHTS[n - 1]; log.unshift({ t: 'han', a: HAN_NIGHTS[n - 1], at: now, n }); }
      if (n === 1) { got += HAN_GELT; log.unshift({ t: 'hanGelt', a: HAN_GELT, at: now + 1 }); }   // דמי חנוכה
    } else if (a === 'oil') {   // פך שמן: מדליק נר שפספסו (בלי המתנה של אותו ערב)
      n = Math.round(+data.n);
      if (!(n >= 1 && n <= 8 && n < h.night)) throw new HttpsError('invalid-argument', 'bad-night');
      if (lit.includes(n)) throw new HttpsError('already-exists', 'lit');
      if (bal < HAN_OIL) throw new HttpsError('failed-precondition', 'no-chalk');
      bal -= HAN_OIL; lit.push(n); oil.push(n); log.unshift({ t: 'hanOil', a: -HAN_OIL, at: now, n });
    } else {   // final: מהנר השמיני ועד היום שאחריו
      if (h.night < 8) throw new HttpsError('failed-precondition', 'early');
      if (hn.done) throw new HttpsError('already-exists', 'done');
      const cnt = new Set(lit).size, owned = w.owned || [], pk = String(data.perk || '');
      if (cnt === 8) {
        if (pk) {
          if (!HAN_PERKS.includes(pk) || owned.includes(pk)) throw new HttpsError('invalid-argument', 'bad-perk');
          extra.owned = [...owned, pk]; hn.done = 'perk:' + pk; kind = 'perk'; log.unshift({ t: 'hanBig', a: 0, at: now, m: pk });
        } else { got += HAN_ALL_LX; hn.done = 'lx'; kind = 'lx'; log.unshift({ t: 'hanBig', a: HAN_ALL_LX, at: now }); }
      } else if (cnt >= 6) { got += HAN_SOME_LX; hn.done = 'some'; kind = 'some'; log.unshift({ t: 'hanBig', a: HAN_SOME_LX, at: now }); }
      else throw new HttpsError('failed-precondition', 'few');
    }
    hn.lit = lit.sort((x, y) => x - y); hn.oil = oil;
    tx.set(ref, { ...w, ...extra, bal: bal + got, total: (w.total || 0) + got, hanuka: hn, log: log.slice(0, 20) });
    return { got, n, kind, hanuka: hn, bal: bal + got };
  });
  walletCache.delete(uid);
  // hanStats/all – רק מספרים (כמה הדליקו כל נר, כמה פכי שמן, איזה פרס גדול). רק השרת כותב, רק מנהלים קוראים. בעל האתר לא נספר
  if (!isOwner(req.auth.token)) {
    const inc = FieldValue.increment, up = { last: Date.now() };
    if (a === 'light') up.lit = { [res.n]: inc(1) };
    else if (a === 'oil') { up.oil = inc(1); up.oilN = { [res.n]: inc(1) }; }
    else up.final = { [res.kind === 'perk' ? res.hanuka.done.slice(5) : res.kind]: inc(1) };
    await db.doc('hanStats/all').set(up, { merge: true }).catch(e => console.warn('hanStats', String(e && e.message).slice(0, 80)));
  }
  // (2.12.2026, עמית) חבר שהדליק נר דרך קישור השיתוף (?hs=) – מי ששיתף מקבל לומיקס. גם משתמש ותיק נספר, כל חבר פעם אחת בחנוכה
  const from = String(data.from || '');
  if (a === 'light' && from !== uid && /^[A-Za-z0-9]{20,40}$/.test(from)) await hanFriendCredit(from, uid, h).catch(e => console.warn('hanFriend', String(e && e.message).slice(0, 80)));
  return { got: res.got, hanuka: res.hanuka, bal: res.bal };
});
// hanRefs/{sharer} = {y, got:{friendUid:true}, day, dayN} – רק השרת (אין כלל ב-firestore.rules = חסום לדפדפן)
const HAN_FRIEND = 5, HAN_FRIEND_DAY = 10;
async function hanFriendCredit(from, uid, h) {
  const rref = db.doc(`hanRefs/${from}`), wref = db.doc(`wallet/${from}`), day = israelDay();
  const ok = await db.runTransaction(async tx => {
    const [rs, ws] = await Promise.all([tx.get(rref), tx.get(wref)]);
    if (!ws.exists) return false;   // רק מי שבאמת משתמש באתר
    const r0 = rs.exists ? rs.data() : {}, r = r0.y === h.y ? { got: { ...(r0.got || {}) }, day: r0.day, dayN: r0.dayN || 0 } : { got: {}, day, dayN: 0 };
    if (r.got[uid]) return false;
    if (r.day !== day) { r.day = day; r.dayN = 0; }
    if (r.dayN >= HAN_FRIEND_DAY) return false;   // מחר אפשר שוב (החבר לא סומן)
    r.got[uid] = true; r.dayN++;
    const w = ws.data(), now = Date.now();
    const hn = w.hanuka && w.hanuka.y === h.y ? { ...w.hanuka } : { y: h.y, lit: [], oil: [], done: '' };
    hn.fr = (hn.fr || 0) + 1;
    const log = [{ t: 'hanFriend', a: HAN_FRIEND, at: now }, ...(w.log || [])].slice(0, 20);
    tx.set(rref, { y: h.y, got: r.got, day: r.day, dayN: r.dayN });
    tx.set(wref, { bal: (w.bal || 0) + HAN_FRIEND, total: (w.total || 0) + HAN_FRIEND, hanuka: hn, log }, { merge: true });
    return true;
  });
  if (!ok) return;
  walletCache.delete(from);
  await db.doc('hanStats/all').set({ friendLights: FieldValue.increment(1), friendLx: FieldValue.increment(HAN_FRIEND) }, { merge: true }).catch(() => {});
}
// כל ערב בחנוכה ב-17:00: למי שעוד לא הדליק את הנר של הערב (רק מי שהפעיל תזכורות)
exports.pushHanuka = onSchedule({ schedule: '0 17 * 12 *', timeZone: 'Asia/Jerusalem', region: 'europe-west1', secrets: [VAPID_PRIVATE], timeoutSeconds: 300 }, async () => {
  const h = hanNow(); if (!h || h.night > 8) return;
  const wp = pushLib(), { n, byUid } = await pushDevices();
  let users = 0, sent = 0;
  for (const [uid, subs] of Object.entries(byUid)) {
    try {
      const w = (await db.doc(`wallet/${uid}`).get()).data() || {}, hn = w.hanuka && w.hanuka.y === h.y ? w.hanuka : {};
      if ((hn.lit || []).includes(h.night)) continue;
      users++;
      sent += await pushSendAll(wp, subs, { title: h.night === 1 ? 'חג חנוכה שמח!' : `נר ${h.night} של חנוכה`, body: `הנר ${HAN_ORD[h.night]} מחכה לך – בוא להדליק ולפתוח את התיבה`, tag: 'han-' + h.y + '-' + h.night });
    } catch (e) { console.warn('pushHanuka', uid.slice(0, 6), String(e && e.message).slice(0, 100)); }
  }
  console.log('pushHanuka', JSON.stringify({ devices: n, users, sent, night: h.night }));
});

// ===== ניהול האתר: עלות ה-AI ו"מנוע טוב יותר" (11.12.2026, אבא) – רק מנהלים, מחזיר רק מספרים =====
exports.aiAdmin = onCall({ region: 'europe-west1' }, async req => {
  if (!req.auth || !isAdminTok(req.auth.token)) throw new HttpsError('permission-denied', 'רק למנהלים');
  const d = req.data || {};
  const set = {};
  if (typeof d.pro === 'boolean') Object.assign(set, { pro: d.pro, proAt: Date.now() });
  if (Number.isInteger(d.minGrade) && d.minGrade >= 7 && d.minGrade <= 12) set.minGrade = d.minGrade;
  if (typeof d.noGrade === 'boolean') set.noGrade = d.noGrade;
  if (['gemini', 'test', 'openai'].includes(d.provider)) Object.assign(set, { provider: d.provider, providerAt: Date.now() });
  if (Object.keys(set).length) {
    const ref = db.doc('config/ai'), was = await ref.get();
    if (!was.exists && set.pro === undefined) set.pro = true;   // בלי מסמך = המנוע הטוב דולק, אז לא מכבים אותו בטעות כשנוצר מסמך
    // לכולם – רק אחרי שמישהו בחר במפורש מאיזו כיתה
    if (set.provider === 'openai' && !Number.isInteger(set.minGrade !== undefined ? set.minGrade : (was.exists ? was.data().minGrade : undefined))) throw new HttpsError('failed-precondition', 'קודם בוחרים מאיזו כיתה ה-AI פתוח');
    await ref.set(set, { merge: true });
    aiCfgC = null;
  }
  const day = ilDate(), mon = day.slice(0, 7);
  const pm = new Date(Date.UTC(+mon.slice(0, 4), +mon.slice(5, 7) - 2, 1)).toISOString().slice(0, 7);
  const [cfg, cur, prev] = await Promise.all([db.doc('config/ai').get(), db.doc(`aiCost/${mon}`).get(), db.doc(`aiCost/${pm}`).get()]);
  const c = cfg.exists ? cfg.data() : { pro: true }, x = cur.exists ? cur.data() : {}, p = prev.exists ? prev.data() : {};
  return { pro: c.pro !== false, proAt: c.proAt || 0, provider: c.provider || 'gemini', minGrade: Number.isInteger(c.minGrade) ? c.minGrade : 0, noGrade: c.noGrade === true, day, mon, cur: { usd: x.usd || 0, n: x.n || 0, d: x.d || {}, m: x.m || {}, k: x.k || {} }, prev: { mon: pm, usd: p.usd || 0, n: p.n || 0 } };
});

// ===== צור קשר (12.12.2026, אבא): הערה/באג, רעיון, שיתוף פעולה =====
// התלמיד שולח רק הודעה (השם מצורף לבד, לא צריך טלפון או אימייל). הכתיבה רק דרך השרת – כדי להגביל ספאם:
// לכל משתמש עד CONTACT_HOUR בשעה ו-CONTACT_DAY ביום, ולפחות CONTACT_GAP_MS בין פנייה לפנייה (contactRate/{uid} – רק שרת).
// נשמר ב-contact/{id} {uid, name, email, type, msg, rc, at, st: new|done, ans, ansAt, seen}. מנהלים קוראים ועונים בניהול האתר (לשונית "פניות"),
// והתלמיד רואה את התשובה באתר. התראה למנהלים: Push (מי שפתח את ניהול האתר נרשם ב-contactAdmins/{uid}) + וואטסאפ (waAdmin/{uid} – נשמר כשמנהל מחבר וואטסאפ).
// שימו לב: וואטסאפ מרשה הודעה חופשית רק 24 שעות אחרי שהמנהל כתב לבוט. אחרי זה – רק תבנית מאושרת (WA_NOTIFY_TPL ב-functions/.env, עם משתנה אחד).
const CONTACT_TYPES = { bug: 'הערה / באג', idea: 'רעיון', collab: 'שיתוף פעולה' };
const CONTACT_HOUR = 3, CONTACT_DAY = 8, CONTACT_GAP_MS = 30000, CONTACT_MAX = 1500;
async function isAdminUid(uid) {
  try { const u = await getAuth().getUser(uid); return isAdminTok({ email: u.email, email_verified: u.emailVerified }); } catch { return false; }
}
async function waAdminMark(uid, phone) {
  try { if (await isAdminUid(uid)) await db.doc(`waAdmin/${uid}`).set({ to: String(phone), at: Date.now() }); } catch (e) { console.warn('waAdmin', String(e && e.message).slice(0, 100)); }
}
async function waNotify(to, text) {
  if (await waSend(to, text)) return true;
  const tpl = String(process.env.WA_NOTIFY_TPL || '').trim(); if (!tpl) return false;
  try {
    const r = await fetch(`${GRAPH}/${WA_PHONE_ID.value().trim()}/messages`, {
      method: 'POST', headers: { Authorization: `Bearer ${WA_TOKEN.value().trim()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'template', template: { name: tpl, language: { code: process.env.WA_NOTIFY_LANG || 'he' }, components: [{ type: 'body', parameters: [{ type: 'text', text: String(text).replace(/\s+/g, ' ').slice(0, 900) }] }] } }),
    });
    if (!r.ok) console.warn('wa tpl', r.status, (await r.text()).slice(0, 300));
    return r.ok;
  } catch (e) { console.warn('wa tpl', String(e && e.message).slice(0, 200)); return false; }
}
exports.contactSend = onCall({ region: 'europe-west1', secrets: [VAPID_PRIVATE, WA_TOKEN], timeoutSeconds: 30 }, async req => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'login');
  const uid = req.auth.uid, d = req.data || {};
  const type = CONTACT_TYPES[d.type] ? d.type : 'bug';
  const msg = String(d.msg || '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').trim().slice(0, CONTACT_MAX);
  const rc = String(d.rc || '').replace(/[\x00-\x1f]/g, '').trim().slice(0, 120);
  if (msg.length < 3) throw new HttpsError('invalid-argument', 'short');
  const now = Date.now(), rate = db.doc(`contactRate/${uid}`), ref = db.collection('contact').doc();
  let name = String(req.auth.token.name || '').slice(0, 80);
  try { const st = await db.doc(`stats/${uid}`).get(); if (st.exists && st.data().name) name = String(st.data().name).slice(0, 80); } catch {}
  await db.runTransaction(async tx => {
    const r = await tx.get(rate), t = ((r.exists && r.data().t) || []).filter(x => now - x < 864e5);
    if (t.length && now - Math.max(...t) < CONTACT_GAP_MS) throw new HttpsError('resource-exhausted', 'gap');
    if (t.filter(x => now - x < 36e5).length >= CONTACT_HOUR || t.length >= CONTACT_DAY) throw new HttpsError('resource-exhausted', 'limit');
    tx.set(rate, { t: [...t, now] });
    tx.set(ref, { uid, name, ...(req.auth.token.email ? { email: String(req.auth.token.email).slice(0, 200) } : {}), type, msg, ...(rc ? { rc } : {}), at: now, st: 'new' });
  });
  // התראה למנהלים – לא מחכים לה כדי להחזיר תשובה לתלמיד מהר, אבל כן מסיימים לפני שהפונקציה נגמרת
  const title = `פנייה חדשה: ${CONTACT_TYPES[type]}`, who = name || 'משתמש בלי שם';
  try {
    const admins = (await db.collection('contactAdmins').get()).docs.map(x => x.id);
    const subs = (await Promise.all(admins.map(a => db.collection(`users/${a}/push`).get().then(s => s.docs).catch(() => [])))).flat();
    if (subs.length) await pushSendAll(pushLib(), subs, { title, body: `${who}: ${shortT(msg)}`, tag: 'contact-' + ref.id });
  } catch (e) { console.warn('contact push', String(e && e.message).slice(0, 100)); }
  try {
    const was = (await db.collection('waAdmin').get()).docs.map(x => x.data().to).filter(Boolean);
    const text = `${title}\nמאת: ${who}\n\n${msg.slice(0, 900)}${rc ? `\n\nלחזור אליו: ${rc}` : ''}\n\nלענות: ${SITE} ← ניהול האתר ← פניות`;
    await Promise.all([...new Set(was)].map(to => waNotify(to, text)));
  } catch (e) { console.warn('contact wa', String(e && e.message).slice(0, 100)); }
  return { ok: true, id: ref.id };
});

// ===== מחיקת חשבון (27.12.2026, עמית) =====
// מוחק את כל מה ששמור על המשתמש, ובסוף את החשבון עצמו. אי אפשר לשחזר. לכן: רק אחרי כניסה מחדש ב-10 הדקות האחרונות, ולא למנהלים.
// אם משהו נכשל באמצע – החשבון עוד קיים ואפשר ללחוץ שוב (כל שלב אפשר להריץ פעמיים).
// אוסף חדש ששומר מידע על משתמש? להוסיף אותו גם כאן
const DEL_DOCS = uid => [`stats/${uid}`, `wallet/${uid}`, `streaks/${uid}`, `aiQuota/${uid}`, `moveHits/${uid}`, `contactRate/${uid}`, `hanRefs/${uid}`, `mashovCreds/${uid}`, `waAdmin/${uid}`, `contactAdmins/${uid}`];
const DEL_NAME = 'משתמש שנמחק';
const inBatches = async (list, fn) => { for (let i = 0; i < list.length; i += 50) await Promise.all(list.slice(i, i + 50).map(fn)); };
async function deleteUserData(uid, firstName) {
  // מחברות שהוא שיתף – גם החברים כבר לא יראו אותן
  const mine = (await db.collection('shares').where('owner', '==', uid).get()).docs.map(d => d.ref);
  const mineIds = new Set(mine.map(r => r.id));
  await inBatches(mine, async r => { await db.recursiveDelete(r); await Promise.all(['livetext', 'cursors', 'acl'].map(k => rtdb().ref(`${k}/${r.id}`).remove())); });
  // מה שנשאר ממנו אצל אחרים: רשימות "מי במחברת", בקשות, והשם ליד השינוי האחרון
  const [members, presence, requests, reqNotes, shared, joined] = await Promise.all([
    db.collectionGroup('members').select().get(), db.collectionGroup('presence').select().get(), db.collectionGroup('requests').select().get(),
    db.collectionGroup('shareReqs').select().get(), db.collectionGroup('shared').select().get(), db.collectionGroup('joined').select().get()]);
  const his = [...members.docs, ...presence.docs, ...requests.docs].filter(d => d.id === uid && d.ref.path.startsWith('shares/'));
  await inBatches(his, d => d.ref.delete());
  await inBatches([...new Set(his.map(d => d.ref.parent.parent.id))], id => rtdb().ref(`cursors/${id}/${uid}`).remove());
  await inBatches([...reqNotes.docs.filter(d => d.id.endsWith('_' + uid)), ...shared.docs.filter(d => mineIds.has(d.id))], d => d.ref.delete());
  await inBatches((await db.collection('shares').where('updatedBy', '==', uid).select().get()).docs, d => d.ref.update({ updatedByName: DEL_NAME }));
  // תוכנית החברים: הספירה של מי שהזמין אותו נשארת, השם נמחק (גם מהיומן של הלומיקס)
  const cleanLog = async (who, t) => { if (!firstName) return; const ref = db.doc(`wallet/${who}`); await db.runTransaction(async tx => {
    const sn = await tx.get(ref), log = sn.exists && sn.data().log; if (!Array.isArray(log) || !log.some(x => x.t === t && x.m === firstName)) return;
    tx.update(ref, { log: log.map(x => { if (x.t !== t || x.m !== firstName) return x; const { m, ...rest } = x; return rest; }) }); }); };
  await inBatches(joined.docs.filter(d => d.id === uid), async d => { await d.ref.update({ name: DEL_NAME }); await cleanLog(d.ref.parent.parent.id, 'friend'); });
  await inBatches(joined.docs.filter(d => d.ref.parent.parent.id === uid), async d => { await cleanLog(d.id, 'refWelcome'); await d.ref.delete(); });
  for (const c of ['contact', 'waLinks', 'waCodes']) await inBatches((await db.collection(c).where('uid', '==', uid).get()).docs, d => d.ref.delete());
  await db.recursiveDelete(db.doc(`users/${uid}`));
  await inBatches(DEL_DOCS(uid), x => db.doc(x).delete());
}
exports.deleteAccount = onCall({ region: 'europe-west1', timeoutSeconds: 540, memory: '512MiB' }, async req => {
  if (!req.auth) throw new HttpsError('unauthenticated', 'login');
  if ((req.data || {}).confirm !== 'DELETE') throw new HttpsError('invalid-argument', 'confirm');
  if (isAdminTok(req.auth.token)) throw new HttpsError('permission-denied', 'admin');
  if (Date.now() / 1000 - (+req.auth.token.auth_time || 0) > 600) throw new HttpsError('failed-precondition', 'relogin');
  const uid = req.auth.uid;
  try {
    const st = await db.doc(`stats/${uid}`).get();
    const first = String((st.exists && st.data().name) || req.auth.token.name || '').trim().split(/\s+/)[0].slice(0, 30);
    await deleteUserData(uid, first);
    await getAuth().deleteUser(uid);
    // מכשיר אחר שהיה פתוח אולי כתב משהו בזמן המחיקה
    await db.recursiveDelete(db.doc(`users/${uid}`)); await inBatches(DEL_DOCS(uid), x => db.doc(x).delete());
  } catch (e) { console.error('deleteAccount', String(e && e.message).slice(0, 200)); throw new HttpsError('internal', 'delete-failed'); }
  return { ok: true };
});
