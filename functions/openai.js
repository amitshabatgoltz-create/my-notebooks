// 🔒 החיבור ל-OpenAI (27.12.2026, עמית). בלי ספרייה: קריאות fetch ל-Responses API.
// מחזיר תשובות באותה צורה כמו Gemini (text, candidates, usageMetadata), כדי ש-index.js והאתר לא יצטרכו לדעת מי ענה.
// שום דבר לא נשמר אצל OpenAI לשימוש חוזר (store: false). הם כן שומרים עד 30 יום לבדיקת שימוש לרעה, אלא אם יאושר לנו Zero Data Retention.
const crypto = require('crypto');

const BASE = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
// light = לרוב הבקשות, strong = צילום לוח, סיכום, דף תרגול ושאלות קשות
const OA_MODEL = { light: process.env.OPENAI_LIGHT || 'gpt-6-luna', strong: process.env.OPENAI_STRONG || 'gpt-6.2-sol', image: process.env.OPENAI_IMAGE || 'gpt-image-2.6-flare' };
const MOD_MODEL = 'omni-moderation-latest';
// דולר למיליון טוקנים: [קלט, פלט, קלט מהמטמון]. נבדק ב-developers.openai.com/api/docs/pricing, 27.12.2026
const OA_PRICE = { 'gpt-6-luna': [0.1, 0.5, 0.01], 'gpt-6.2-sol': [2, 10, 0.1], 'gpt-6.1-terra': [1, 5, 0.05], 'gpt-6.3-astra': [8, 40, 0.4], 'gpt-image-2.6-flare': [8, 30, 2], 'gpt-image-2.6-sunburst': [8, 30, 2] };
const SEARCH_USD = 0.01;            // כל חיפוש באינטרנט
const MAX_OUT = 30000;              // כולל "חשיבה". שומר שתשובה אחת לא תעלה הרבה
const IMG_OK = /^image\/(png|jpe?g|webp|gif)$/i;

class OaError extends Error {
  constructor(code, detail) { super(`${code}${detail ? ': ' + detail : ''}`); this.oa = code; }
}
// credits = נגמר הכסף או הגענו לתקרה, quota = יותר מדי בקשות, busy = תקלה זמנית, bad = הבקשה לא תקינה, key = המפתח לא עובד
function errorFrom(status, body) {
  const e = (body && body.error) || {}, code = String(e.code || e.type || ''), msg = String(e.message || '').replace(/sk-[\w*-]+/g, 'sk-…').slice(0, 200);
  if (/insufficient_quota|billing/i.test(code)) return new OaError('credits', code);
  if (status === 429 || /rate_limit/i.test(code)) return new OaError('quota', code);
  if (status === 401 || status === 403) return new OaError('key', code || String(status));
  if (status === 408 || status === 409 || status >= 500 || /server_error|overloaded/i.test(code)) return new OaError('busy', String(status || code));
  return new OaError('bad', `${status || ''} ${code} ${msg}`.trim());
}

async function post(key, path, body, signal) {
  const form = typeof FormData !== 'undefined' && body instanceof FormData;
  let r;
  try { r = await fetch(BASE + path, { method: 'POST', headers: { Authorization: 'Bearer ' + key, ...(form ? {} : { 'Content-Type': 'application/json' }) }, body: form ? body : JSON.stringify(body), signal }); }
  catch (e) { throw new OaError('busy', String((e && e.name) || 'network')); }
  if (!r.ok) throw errorFrom(r.status, await r.json().catch(() => null));
  return r;
}

// הקוד של המשתמש אצל OpenAI: מזהה קבוע שאי אפשר להבין ממנו מי זה. כך אם ילד אחד שולח דברים אסורים, חוסמים אותו ולא את כל האתר
const safetyId = uid => crypto.createHash('sha256').update('my-notebooks:oa:' + uid).digest('hex');

// החלקים שהאתר שולח (בצורה של Gemini) → הצורה של OpenAI
async function toContent(parts) {
  const out = [];
  for (const p of parts) {
    if (typeof p.text === 'string') { out.push({ type: 'input_text', text: p.text }); continue; }
    const { mimeType, data } = p.inlineData;
    if (/^text\//.test(mimeType)) out.push({ type: 'input_text', text: Buffer.from(data, 'base64').toString('utf8') });
    else if (mimeType === 'application/pdf') out.push({ type: 'input_file', filename: 'file.pdf', file_data: `data:application/pdf;base64,${data}` });
    else if (IMG_OK.test(mimeType)) out.push({ type: 'input_image', detail: 'high', image_url: `data:${mimeType.replace('jpg', 'jpeg')};base64,${data}` });
    else {
      // OpenAI לא קורא HEIC ופורמטים נדירים. מנסים להמיר, ואם אי אפשר – 'heic', שהאתר כבר יודע להסביר
      let jpg; try { jpg = await require('sharp')(Buffer.from(data, 'base64')).rotate().jpeg({ quality: 90 }).toBuffer(); } catch { throw new OaError('heic'); }
      out.push({ type: 'input_image', detail: 'high', image_url: `data:image/jpeg;base64,${jpg.toString('base64')}` });
    }
  }
  return out;
}

// כמה המודל "חושב". ל-Sol אין none, וחיפוש באינטרנט צריך לפחות low
function effortOf(level, strong, tools) {
  const e = { MINIMAL: 'none', LOW: 'low', MEDIUM: 'medium', HIGH: 'high' }[level] || 'low';
  if (e === 'none' && (strong || tools)) return 'low';
  return strong && e === 'high' ? 'medium' : e;   // המודל החזק עם חשיבה גבוהה לוקח יותר מדי זמן
}

async function bodyFor({ tier, parts, level, json, system, search, urls, uid, stream }) {
  const tools = search || urls ? [{ type: 'web_search', search_context_size: 'low', user_location: { type: 'approximate', country: 'IL', timezone: 'Asia/Jerusalem' } }] : null;
  const content = await toContent(parts);
  // json_object דורש שהמילה JSON תופיע בבקשה
  if (json && !content.some(c => /json/i.test(c.text || ''))) content.push({ type: 'input_text', text: 'החזר JSON בלבד.' });
  // temperature לא נשלח: חלק מהמודלים האלה מחזירים עליו 400
  return {
    model: OA_MODEL[tier], store: false, stream: !!stream, safety_identifier: safetyId(uid), max_output_tokens: MAX_OUT,
    input: [{ role: 'user', content }], reasoning: { effort: effortOf(level, tier === 'strong', !!tools) },
    ...(system ? { instructions: system } : {}), ...(json && !tools ? { text: { format: { type: 'json_object' } } } : {}),
    ...(tools ? { tools, max_tool_calls: 4 } : {}),
  };
}

// תשובה מלאה של OpenAI → טקסט, סיבת עצירה, מקורות ועלות
function readResponse(r) {
  let text = '', refused = false, searches = 0; const src = new Map();
  for (const it of r.output || []) {
    if (it.type === 'web_search_call' && (!it.action || it.action.type === 'search')) searches++;
    if (it.type !== 'message') continue;
    for (const c of it.content || []) {
      if (c.type === 'refusal') refused = true;
      if (c.type !== 'output_text') continue;
      text += c.text || '';
      for (const a of c.annotations || []) if (a.type === 'url_citation' && /^https?:\/\//.test(a.url || '')) { const u = cleanUrl(a.url); if (!src.has(u)) src.set(u, { title: String(a.title || u).slice(0, 200), uri: u.slice(0, 500) }); }
    }
  }
  const why = r.incomplete_details && r.incomplete_details.reason;
  const f = refused || why === 'content_filter' ? 'SAFETY' : r.status === 'incomplete' ? 'MAX_TOKENS' : 'STOP';
  return { t: text, f, src: [...src.values()], usd: costOf(r.model, r.usage, searches), usage: r.usage || null };
}
const cleanUrl = u => { try { const x = new URL(u); x.searchParams.delete('utm_source'); return x.toString(); } catch { return u; } };
const priceOf = model => OA_PRICE[model] || OA_PRICE[Object.keys(OA_PRICE).find(k => String(model || '').startsWith(k + '-'))] || OA_PRICE['gpt-6.2-sol'];   // מודל לא מוכר – לפי החזק
function costOf(model, u, searches = 0) {
  if (!u) return searches * SEARCH_USD;
  const p = priceOf(model), all = +u.input_tokens || 0, hit = Math.min(all, +(u.input_tokens_details && u.input_tokens_details.cached_tokens) || 0);
  return ((all - hit) * p[0] + hit * p[2] + (+u.output_tokens || 0) * p[1]) / 1e6 + searches * SEARCH_USD;
}

// קורא את הזרם (SSE) ומחזיר אירוע אחרי אירוע. idle: כמה זמן מותר בלי שום אירוע
async function* events(res, bump) {
  const dec = new TextDecoder(); let buf = '';
  for await (const chunk of res.body) {
    bump(); buf += dec.decode(chunk, { stream: true });
    for (let m; (m = /\r?\n\r?\n/.exec(buf)); ) {
      const block = buf.slice(0, m.index); buf = buf.slice(m.index + m[0].length);
      const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
      if (data && data !== '[DONE]') yield JSON.parse(data);
    }
  }
}

// קריאה אחת. onText נקרא עם כל חתיכה, ואם הוא מחזיר false – עוצרים (הסינון מצא משהו)
async function ask(key, opt, onText) {
  const ac = new AbortController(); let timer; const wait = opt.timeout || 60000;
  const bump = () => { clearTimeout(timer); timer = setTimeout(() => ac.abort(), wait); };
  bump();
  try {
    const res = await post(key, '/responses', await bodyFor({ ...opt, stream: !!onText }), ac.signal);
    if (!onText) {
      let r; try { r = await res.json(); } catch { throw new OaError('busy', 'body'); }
      if (r.status === 'failed') throw errorFrom(0, { error: r.error });
      return readResponse(r);
    }
    let last = null, refused = false, cut = false;
    try {
      for await (const ev of events(res, bump)) {
        if (ev.type === 'response.output_text.delta') { if (ev.delta && await onText(ev.delta) === false) { cut = true; ac.abort(); break; } }
        else if (ev.type === 'response.refusal.delta') refused = true;
        else if (ev.type === 'response.completed' || ev.type === 'response.incomplete') last = ev.response;
        else if (ev.type === 'response.failed') throw errorFrom(0, { error: ev.response && ev.response.error });
        else if (ev.type === 'error') throw errorFrom(0, { error: ev.error || ev });
      }
    } catch (e) { if (cut) { /* עצרנו בעצמנו, זו לא תקלה */ } else if (e instanceof OaError) throw e; else throw new OaError('busy', 'stream ' + String((e && e.name) || '')); }
    if (cut) return { t: '', f: 'SAFETY', src: [], usd: 0, usage: null };
    if (!last) throw new OaError('busy', 'stream-cut');
    const out = readResponse(last); if (refused) out.f = 'SAFETY'; return out;
  } finally { clearTimeout(timer); }
}

/* ===== סינון תוכן =====
   ל-OpenAI אין safetySettings כמו ב-Gemini, אז בודקים בעצמנו עם Moderation (בחינם): את ההודעה לפני שהיא נשלחת, ואת התשובה בזמן שהיא נכתבת.
   לא משתמשים ב-flagged שלהם, כי הוא קופץ גם על שיעור היסטוריה. הסף לכל סוג נקבע כאן (0 עד 1, נמוך = מחמיר יותר).
   violence לא ברשימה בכוונה: מלחמות ושואה הן חומר לימודים. */
const LIMITS = { sexual: 0.5, 'sexual/minors': 0.25, 'self-harm/instructions': 0.4, 'illicit/violent': 0.6, illicit: 0.8, 'harassment/threatening': 0.7, harassment: 0.85, hate: 0.75, 'hate/threatening': 0.6, 'violence/graphic': 0.85 };
const LIMITS_SCAN = { sexual: 0.6, 'sexual/minors': 0.3 };                                              // צילום לוח וייבוא: רק תוכן מיני
const LIMITS_SOS = { sexual: 0.85, 'sexual/minors': 0.8, 'self-harm/instructions': 0.6 };               // ילד במצוקה: שהתשובה והעזרה לא ייחסמו
const limitsFor = (kind, sos) => sos ? LIMITS_SOS : ['ocr', 'imp'].includes(kind) ? LIMITS_SCAN : LIMITS;

// מחזיר את הסוג שעבר את הסף, או ''. אם הבדיקה עצמה נפלה – לא חוסמים (המודל עצמו גם מסרב לתוכן כזה), רק רושמים ביומן
async function moderate(key, input, limits) {
  try {
    const r = await (await post(key, '/moderations', { model: MOD_MODEL, input }, AbortSignal.timeout(8000))).json();
    for (const x of r.results || []) for (const [c, max] of Object.entries(limits)) if (((x.category_scores || {})[c] || 0) >= max) return c;
  } catch (e) { console.warn('moderation off', String(e && e.message).slice(0, 100)); }
  return '';
}
// מה הילד כתב עכשיו. הבקשה כוללת גם את ההוראות של האתר (שמזכירות מצוקה), ואסור לבדוק אותן
const CHAT_MARK = 'ההודעה החדשה של המשתמש:';
function askedText(parts) {
  const all = parts.filter(p => typeof p.text === 'string').map(p => p.text).join('\n'), i = all.lastIndexOf(CHAT_MARK);
  return (i >= 0 ? all.slice(i + CHAT_MARK.length) : all).trim().slice(0, 8000);
}
// לפני השליחה: רק בצ'אט וביצירת תמונה, שם הילד כותב חופשי. במצוקה לא בודקים – ההודעה תמיד עוברת
async function checkInput(key, kind, parts, sos) {
  if (sos || !['chat', 'img'].includes(kind)) return '';
  const lim = limitsFor(kind, false), txt = askedText(parts);
  const pics = parts.filter(p => p.inlineData && IMG_OK.test(p.inlineData.mimeType)).slice(-3);
  const got = await Promise.all([txt ? moderate(key, txt, lim) : '', ...pics.map(p => moderate(key, [{ type: 'image_url', image_url: { url: `data:${p.inlineData.mimeType};base64,${p.inlineData.data}` } }], lim))]);
  return got.find(Boolean) || '';
}
// בזמן הכתיבה: בדיקה כל כמה מאות תווים, בלי לעכב את הטקסט. done() מחכה לבדיקה האחרונה
const MOD_EVERY = 500;
function watcher(key, limits) {
  let all = '', seen = 0, hit = '', run = null;
  const check = () => { const upto = all.length, from = Math.max(0, seen - 200); seen = upto; run = moderate(key, all.slice(from, upto), limits).then(c => { hit = hit || c; run = null; }); };
  return {
    add(t) { all += t; if (!run && all.length - seen >= MOD_EVERY) check(); return !hit; },
    async done() { if (run) await run; if (!hit && all.length > seen) { check(); await run; } return hit; },
  };
}

async function makeImage(key, prompt, uid) {
  const r = await (await post(key, '/images/generations', { model: OA_MODEL.image, prompt, n: 1, size: '1024x1024', quality: 'low', moderation: 'auto', safety_identifier: safetyId(uid) }, AbortSignal.timeout(120000))).json();
  const d = r.data && r.data[0] && r.data[0].b64_json; if (!d) throw new OaError('bad', 'no-image');
  return { d, usd: costOf(OA_MODEL.image, r.usage), usage: r.usage || null };
}

module.exports = { OA_MODEL, OaError, ask, moderate, checkInput, watcher, limitsFor, makeImage, askedText, safetyId, errorFrom };
