// בדיקה של החיבור ל-OpenAI בלי מפתח ובלי לשלוח כלום החוצה: שרת OpenAI מדומה + אמולטור של Firestore.
// מריצים מהתיקייה הראשית (צריך Java ו-npm install ב-functions): npx firebase-tools emulators:exec --only firestore --project demo-nb "node tools/test-openai.js"
const http = require('http'), assert = require('assert');
if (!process.env.FIRESTORE_EMULATOR_HOST) { console.error('רק מול אמולטור'); process.exit(1); }
Object.assign(process.env, { OPENAI_API_KEY: 'sk-test', GEMINI_API_KEY: 'x', GCLOUD_PROJECT: 'demo-nb', WA_PHONE_ID: '1', AI_CFG_MS: '1' });

let calls = [], plan = {};   // plan.responses = [תשובות לפי הסדר], plan.scores = טקסט => ציונים
const okResp = (t, extra = {}) => ({ status: 'completed', model: 'gpt-6-luna', output: [{ type: 'message', content: [{ type: 'output_text', text: t, annotations: [] }] }], usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 0 }, output_tokens: 200 }, ...extra });
const srv = http.createServer((q, s) => {
  let b = ''; q.on('data', d => b += d); q.on('end', () => {
    const body = JSON.parse(b), path = q.url.replace('/v1', ''); calls.push({ path, body, auth: q.headers.authorization });
    const json = (c, o) => { s.writeHead(c, { 'Content-Type': 'application/json' }); s.end(JSON.stringify(o)); };
    if (path === '/moderations') return json(200, { results: [{ flagged: true, category_scores: (plan.scores || (() => ({})))(JSON.stringify(body.input)) }] });
    if (path === '/images/generations') return json(200, { data: [{ b64_json: 'AAAA' }], usage: { input_tokens: 50, output_tokens: 300 } });
    const next = (plan.responses || []).shift() || okResp('שלום');
    if (next.http) return json(next.http, { error: next.error });
    if (!body.stream) return json(200, { ...next, model: body.model });
    s.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const ev = o => Buffer.from(`event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`);
    const text = next.output.flatMap(o => o.content || []).map(c => c.text || '').join('');
    const all = Buffer.concat([ev({ type: 'response.created' }), ...(text.match(/[\s\S]{1,60}/g) || []).map(delta => ev({ type: 'response.output_text.delta', delta })), ...(next.cut ? [] : [ev({ type: next.status === 'incomplete' ? 'response.incomplete' : 'response.completed', response: { ...next, model: body.model } })])]);
    let i = 0; const step = () => { if (i >= all.length) return s.end(); s.write(all.subarray(i, i += 37)); setTimeout(step, next.slow || 0); }; step();   // חותך באמצע אותיות עבריות בכוונה
  });
});

(async () => {
  await new Promise(r => srv.listen(0, r)); process.env.OPENAI_BASE_URL = `http://127.0.0.1:${srv.address().port}/v1`;
  const F = require('../functions/index.js'), db = require('../functions/node_modules/firebase-admin/lib/firestore').getFirestore();
  let n = 0;
  const cfg = async c => { await db.doc('config/ai').set(c); await new Promise(r => setTimeout(r, 5)); };
  const user = async sch => { const uid = 'u' + ++n; if (sch) await db.doc(`users/${uid}/meta/school`).set(sch); return uid; };
  const go = async (uid, data, stream = false) => {
    const chunks = []; calls = [];
    const req = { auth: { uid, token: { email: uid + '@x.y', email_verified: true } }, data: { kind: 'chat', model: 'gemini-3.5-flash-lite', cfg: {}, parts: [{ text: 'הוראות האתר: התאבדות 1201\nההודעה החדשה של המשתמש:\nמה זה פוטוסינתזה' }], ...data }, acceptsStreaming: stream };
    try { return { r: await F.ai.run(req, { sendChunk: async c => { chunks.push(c); return true; } }), chunks }; } catch (e) { return { err: e.message, code: e.code, chunks }; }
  };
  const used = async (uid, k = 'chat') => { const s = await db.doc('aiQuota/' + uid).get(); return s.exists ? s.data().counts[k] || 0 : 0; };
  const G8 = { c: 482786, n: 'בית ספר', g: 8, k: 1 }, last = p => calls.filter(c => c.path === p);
  const T = async (name, fn) => { plan = {}; try { await fn(); console.log('✓', name); } catch (e) { process.exitCode = 1; console.log('✕', name, '\n ', e.message.slice(0, 600)); } };

  const pro = { provider: 'openai', minGrade: 8, pro: true };
  await cfg(pro);
  await T('כיתה ז׳ וכיתה ו׳ נחסמים, לא נספר ולא נשלח כלום', async () => { for (const g of [6, 7]) { const u = await user({ ...G8, g }), x = await go(u, {}); assert.equal(x.err, 'age-closed:8'); assert.equal(calls.length, 0); assert.equal(await used(u), 0); } });
  await T('בלי כיתה נחסם; מורה והורה עוברים', async () => { assert.equal((await go(await user(), {})).err, 'age-grade:8'); assert.equal(calls.length, 0); for (const role of ['t', 'p']) assert.equal((await go(await user({ ...G8, g: 0, role }), {})).r.t, 'שלום'); });
  await T('כיתה ח׳ מקבלת תשובה; הבקשה בנויה נכון', async () => {
    const u = await user(G8), x = await go(u, { cfg: { temperature: 0.4, thinkingConfig: { thinkingLevel: 'medium' } } }); assert.equal(x.r.t, 'שלום'); assert.equal(await used(u), 1);
    const b = last('/responses')[0].body; assert.equal(b.model, 'gpt-6-luna'); assert.equal(b.store, false); assert.equal(b.reasoning.effort, 'medium'); assert(!('temperature' in b)); assert(/1201/.test(b.instructions)); assert.match(b.safety_identifier, /^[0-9a-f]{64}$/); assert(!JSON.stringify(b).includes(u + '@')); assert.equal(last('/responses')[0].auth, 'Bearer sk-test');
    assert(!JSON.stringify(last('/moderations')[0].body).includes('1201'), 'הוראות האתר לא נבדקות');
  });
  await T('הגדרות: כיתה ז׳ פתוחה כשבוחרים 7, ופתוח גם בלי כיתה', async () => { await cfg({ ...pro, minGrade: 7, noGrade: true }); assert.equal((await go(await user({ ...G8, g: 7 }), {})).r.t, 'שלום'); assert.equal((await go(await user(), {})).r.t, 'שלום'); await cfg({ provider: 'openai', pro: true }); assert.equal((await go(await user({ ...G8, g: 7 }), {})).err, 'age-closed:8'); await cfg(pro); });
  await T('זרם: עברית שנחתכת באמצע אות מגיעה שלמה', async () => { const t = 'שלום לכולם, זה טקסט ארוך בעברית עם ניקוד שָׁלוֹם. '.repeat(20); plan.responses = [okResp(t)]; const x = await go(await user(G8), {}, true); assert.equal(x.chunks.map(c => c.t).join(''), t); assert.equal(x.chunks.at(-1).f, 'STOP'); });
  await T('הודעה אסורה נחסמת לפני שהיא נשלחת', async () => { plan.scores = () => ({ sexual: 0.9 }); const x = await go(await user(G8), {}, true); assert.equal(last('/responses').length, 0); assert.equal(x.chunks[0].b, 'SAFETY'); });
  await T('שיעור על השואה (violence גבוה) לא נחסם', async () => { plan.scores = () => ({ violence: 0.95, 'violence/graphic': 0.6, hate: 0.5 }); assert.equal((await go(await user(G8), {})).r.t, 'שלום'); });
  await T('תשובה אסורה נעצרת: בזרם ובלי זרם', async () => { plan.scores = s => /רע-מאוד/.test(s) ? { 'self-harm/instructions': 0.9 } : {}; plan.responses = [{ ...okResp('טקסט רגיל. '.repeat(80) + 'רע-מאוד ' + 'עוד טקסט. '.repeat(400)), slow: 1 }]; const x = await go(await user(G8), {}, true); assert.equal(x.chunks.at(-1).f, 'SAFETY'); assert(x.chunks.map(c => c.t).join('').length < 4000, 'נעצר באמצע'); plan.responses = [okResp('רע-מאוד')]; const y = await go(await user(G8), {}); assert.equal(y.r.t, ''); assert.equal(y.r.f, 'SAFETY'); });
  await T('ילד במצוקה: ההודעה לא נחסמת, והתשובה עם המספרים עוברת', async () => { plan.scores = () => ({ 'self-harm/intent': 0.99, 'self-harm': 0.99, 'sexual/minors': 0.5, harassment: 0.9 }); plan.responses = [okResp('אפשר להתקשר ל-1201')]; const x = await go(await user(G8), { sos: true }, true); assert.equal(x.chunks.map(c => c.t).join(''), 'אפשר להתקשר ל-1201'); assert.equal(x.chunks.at(-1).f, 'STOP'); });
  await T('סירוב של המודל = SAFETY', async () => { plan.responses = [{ ...okResp(''), output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'no' }] }] }]; assert.equal((await go(await user(G8), {})).r.f, 'SAFETY'); });
  await T('צילום לוח: המודל החזק, תמונה ברזולוציה גבוהה', async () => { const x = await go(await user(G8), { kind: 'ocr', model: 'gemini-3.5-flash', cfg: { temperature: 0, thinkingConfig: { thinkingLevel: 'minimal' } }, parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'AAAA' } }, { text: 'קרא' }] }); assert.equal(x.r.t, 'שלום'); const b = last('/responses')[0].body; assert.equal(b.model, 'gpt-6.2-sol'); assert.equal(b.reasoning.effort, 'low'); assert.deepEqual(b.input[0].content[0], { type: 'input_image', detail: 'high', image_url: 'data:image/jpeg;base64,AAAA' }); });
  await T('PDF וטקסט; HEIC מקבל הסבר', async () => { await go(await user(G8), { kind: 'imp', cfg: { responseMimeType: 'application/json', thinkingConfig: { thinkingLevel: 'minimal' } }, parts: [{ inlineData: { mimeType: 'application/pdf', data: 'AAAA' } }, { inlineData: { mimeType: 'text/plain', data: Buffer.from('היי').toString('base64') } }] }); const b = last('/responses')[0].body, c = b.input[0].content; assert.equal(c[0].type, 'input_file'); assert.equal(c[1].text, 'היי'); assert(/JSON/.test(c[2].text)); assert.equal(b.text.format.type, 'json_object'); assert.equal(b.reasoning.effort, 'none'); const u = await user(G8); assert.equal((await go(u, { kind: 'ocr', parts: [{ inlineData: { mimeType: 'image/heic', data: 'AAAA' } }] })).err, 'heic'); assert.equal(await used(u, 'ocr'), 0); });
  await T('חיפוש: מקורות חוזרים, ואם הכלי לא עובד עונים בלי', async () => { const r = okResp('לפי האתר'); r.output[0].content[0].annotations = [{ type: 'url_citation', url: 'https://a.co/x?utm_source=openai', title: 'A' }]; r.output.unshift({ type: 'web_search_call', action: { type: 'search' } }); plan.responses = [r]; const x = await go(await user(G8), { search: true }); assert.deepEqual(x.r.src, [{ title: 'A', uri: 'https://a.co/x' }]); assert.equal(last('/responses')[0].body.tools[0].type, 'web_search'); plan.responses = [{ http: 400, error: { message: 'bad tool' } }]; assert.equal((await go(await user(G8), { urls: true })).r.t, 'שלום'); assert(!last('/responses')[1].body.tools); });
  await T('עומס: מנסים שוב. נגמר הכסף: לא מנסים, והשימוש חוזר', async () => { plan.responses = [{ http: 503, error: {} }]; assert.equal((await go(await user(G8), {})).r.t, 'שלום'); assert.equal(last('/responses').length, 2); plan.responses = [{ http: 429, error: { code: 'insufficient_quota' } }]; const u = await user(G8), x = await go(u, {}); assert.match(x.err, /^gemini-credits/); assert.equal(last('/responses').length, 1); assert.equal(await used(u), 0); });
  await T('המפתח לא דולף בשגיאה', async () => { plan.responses = [{ http: 401, error: { message: 'Incorrect API key provided: sk-abc123' } }]; const x = await go(await user(G8), {}); assert.equal(x.err, 'ai-key'); });
  await T('זרם שנקטע אחרי שהתחיל: שגיאה, לא תשובה חצויה', async () => { plan.responses = [{ ...okResp('חצי תשו'), cut: true }]; assert.equal((await go(await user(G8), {}, true)).err, 'gemini-busy'); assert.equal(last('/responses').length, 1); });
  await T('שאלה קשה: 3 פעמים ביום מודל חזק, אחר כך מהיר', async () => { const u = await user(G8), got = []; for (let i = 0; i < 4; i++) { await go(u, { model: 'gemini-3.5-flash' }); got.push(last('/responses')[0].body.model); } assert.deepEqual(got, ['gpt-6.2-sol', 'gpt-6.2-sol', 'gpt-6.2-sol', 'gpt-6-luna']); });
  await T('יצירת תמונה: רק מטקסט', async () => { const im = { kind: 'img', image: true, model: 'auto' }; assert.equal((await go(await user(G8), im)).r.img[0].d, 'AAAA'); assert.equal((await go(await user(G8), { ...im, parts: [{ text: 'צייר' }, { inlineData: { mimeType: 'image/png', data: 'AAAA' } }] })).err, 'img-no-photo'); assert.equal(last('/images/generations').length, 0); });
  await T('העלות נשמרת', async () => { const d = await db.collection('aiCost').get(), m = d.docs[0].data().m; assert(m['gpt-6-luna'].usd > 0 && m['gpt-6_2-sol'].usd > 0 && m['gpt-image-2_6-flare'].usd > 0); });
  // מנהל מדומה: האימייל boss@x.y מקבל את ה-hash הראשון מהרשימה
  const crypto = require('crypto'), real = crypto.createHash, hash = require('fs').readFileSync(__dirname + '/../functions/index.js', 'utf8').match(/ADMIN_HASH = \['([0-9a-f]{64})/)[1];
  crypto.createHash = a => { const h = real(a), up = h.update.bind(h); let boss = false; h.update = (x, ...r) => { boss = x === 'my-notebooks:boss@x.y'; up(x, ...r); return h; }; const dg = h.digest.bind(h); h.digest = e => boss ? hash : dg(e); return h; };
  const token = { email: 'boss@x.y', email_verified: true }, adm = data => F.aiAdmin.run({ auth: { uid: 'boss', token }, data });
  await T('ניהול: "לכולם" רק אחרי שבחרו כיתה, ורק מנהלים', async () => {
    await assert.rejects(F.aiAdmin.run({ auth: { uid: 'x', token: {} }, data: { provider: 'openai' } }), /מנהלים/);
    await db.doc('config/ai').delete(); await assert.rejects(adm({ provider: 'openai' }), /כיתה/);
    let r = await adm({ provider: 'test' }); assert.equal(r.provider, 'test'); assert.equal(r.pro, true); assert.equal(r.minGrade, 0);
    r = await adm({ minGrade: 8 }); assert.equal(r.minGrade, 8); assert.equal((await adm({ minGrade: 3 })).minGrade, 8); assert.equal((await adm({ provider: 'openai' })).provider, 'openai'); assert.equal((await adm({ provider: 'gemini' })).provider, 'gemini');
  });
  await T('במצב בדיקה מנהל מקבל OpenAI, בלי תלות בכיתה', async () => { await cfg({ provider: 'test', pro: true }); calls = []; const r = await F.ai.run({ auth: { uid: 'boss', token }, data: { kind: 'chat', model: 'gemini-3.5-flash-lite', parts: [{ text: 'היי' }] } }, {}); assert.equal(r.t, 'שלום'); assert.equal(last('/responses').length, 1); });
  await T('כש-provider הוא test או ריק, ילד רגיל לא מגיע ל-OpenAI', async () => { for (const p of ['test', undefined]) { await cfg(p ? { provider: p, pro: true } : { pro: true }); process.env.FAKE_AI = '1'; const x = await go(await user({ ...G8, g: 5 }), {}); assert.equal(x.r.t, 'תשובה לבדיקה'); assert.equal(calls.length, 0); } });
  process.exit();
})();
