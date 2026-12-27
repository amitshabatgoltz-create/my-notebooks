// בדיקת איות בעברית – הכול רץ בדפדפן, שום מילה לא נשלחת לשום מקום.
// המילון (he.dat) נטען רק כשפותחים מחברת. איך הוא נבנה ומה הרישיון שלו: README.md בתיקייה הזאת.
const ALPH = 'אבגדהוזחטיךכלםמןנסעףפץצקרשת\'"', IX = {};
[...ALPH].forEach((c, i) => { IX[c] = i; });
const FINAL = { 'ך': 'כ', 'ם': 'מ', 'ן': 'נ', 'ף': 'פ', 'ץ': 'צ' };
// אותיות שמתבלבלים ביניהן כי הן נשמעות או נראות אותו דבר – מחיר נמוך
const NEAR = {};
[['ט', 'ת', .4], ['כ', 'ק', .4], ['א', 'ע', .45], ['א', 'ה', .45], ['ע', 'ה', .55], ['ח', 'כ', .45], ['ח', 'ך', .45], ['ש', 'ס', .45], ['ב', 'ו', .55], ['צ', 'ס', .8], ['ז', 'ס', .8], ['ג', 'ז', .8], ['ד', 'ט', .85], ['ך', 'ק', .4]]
  .forEach(([a, b, c]) => { NEAR[a + b] = c; NEAR[b + a] = c; });
Object.entries(FINAL).forEach(([a, b]) => { NEAR[a + b] = .15; NEAR[b + a] = .15; });
const SOFT = { 'י': .4, 'ו': .4, 'א': .6, 'ה': .6, 'ע': .7, "'": .3 };
const sub = (a, b) => a === b ? 0 : NEAR[a + b] || 1;
const gap = (c, near) => c === near ? .45 : SOFT[c] || 1;

export async function openSpell(url) {
  let res, box = null;
  // במטמון משלו, כדי שגרסה חדשה של האתר לא תוריד את המילון שוב
  try { box = await caches.open('spell-1'); res = await box.match(url); } catch {}
  if (!res) {
    res = await fetch(url); if (!res.ok) throw new Error('spell ' + res.status);
    if (box) box.put(url, res.clone()).catch(() => {});
  }
  return makeSpell(await res.arrayBuffer());
}

export async function makeSpell(buf) {
  let b = new Uint8Array(buf);
  if (b[0] === 0x1f && b[1] === 0x8b) b = new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  const dv = new DataView(b.buffer, b.byteOffset), n1 = dv.getUint32(4, true), n2 = dv.getUint32(8, true), ml = dv.getUint32(12, true);
  if (dv.getUint32(0, true) !== 0x5048) throw new Error('spell file');
  const meta = JSON.parse(new TextDecoder().decode(b.subarray(16, 16 + ml)));
  const graph = (at, n) => { const g = new Uint32Array(n); for (let i = 0; i < n; i++) g[i] = b[at + i] | b[at + n + i] << 8 | b[at + 2 * n + i] << 16 | b[at + 3 * n + i] << 24; return g; };
  const DICT = graph(16 + ml, n1), FREQ = graph(16 + ml + n1 * 4, n2);
  const PRE = {}; for (const k in meta.pre) PRE[k] = new Set(meta.pre[k]);
  const FIX = new Map(Object.entries(meta.fix)), NEVER = new Set(meta.never), mine = new Set();
  // קשת: 5 סיביות אות, 1 אחרונה, 4 סוג המילה (0 = לא סוף מילה), 22 לאן ממשיכים
  const find = (g, w) => {
    let at = 1, k = 0;
    for (let i = 0; i < w.length; i++) {
      const c = IX[w[i]]; if (c === undefined || !at) return 0;
      for (;; at++) { const e = g[at]; if ((e & 31) === c) { k = e >>> 6 & 15; at = e >>> 10; break; } if (e & 32) return 0; }
    }
    return k;
  };
  const alone = k => k && k !== 6 && k !== 8;   // 6 ו-8: צורות שבאות רק אחרי תחילית (להגיד, בהגיד)
  const inDict = w => {
    if (alone(find(DICT, w))) return true;
    for (let i = 1; i <= 8 && i < w.length; i++) {
      const p = w.slice(0, i), r = w.slice(i);
      if (PRE[find(DICT, r)]?.has(p)) return true;
      if (r.startsWith('וו') && PRE[find(DICT, r.slice(1))]?.has(p)) return true;
    }
    return false;
  };
  const LEAD = ['ה', 'ב', 'ל', 'מ', 'ש', 'ו', 'כ', 'וה', 'שה', 'מה', 'כש', 'וב', 'ול', 'של', 'שב', 'וש', 'וכש', 'כשה', 'ומה'];
  const fixOf = w => {
    if (FIX.has(w)) return FIX.get(w);
    for (const p of LEAD) if (w.startsWith(p) && FIX.has(w.slice(p.length))) { const f = FIX.get(w.slice(p.length)); return p + (f[0] === 'ו' && p !== 'ו' ? 'ו' : '') + f; }
    return '';
  };
  const norm = s => s.replace(/[\u0591-\u05C7]/g, '').replace(/[׳’‘`]/g, "'").replace(/[״“”]/g, '"');
  const memo = new Map();
  // האם המילה כתובה נכון (או שאי אפשר לדעת: ראשי תיבות, אות אחת)
  function ok(raw) {
    const w = norm(raw).replace(/'+$/, m => (raw.length < 5 ? m : ''));
    if (memo.has(w)) return memo.get(w);
    const r = w.length < 2 || w.length > 22 || w.includes('"') || w.endsWith("'") || mine.has(w) || (!FIX.has(w) && (inDict(w) || LEAD.some(p => w.startsWith(p) && mine.has(w.slice(p.length)))));
    if (memo.size > 20000) memo.clear();
    memo.set(w, r); return r;
  }
  // הולכים על עץ המילים ושומרים רק ענפים שעדיין קרובים למילה שנכתבה
  function near(g, w, max, hit) {
    const n = w.length, first = [0]; for (let i = 1; i <= n; i++) first[i] = first[i - 1] + gap(w[i - 1], w[i - 2]);
    const walk = (at, s, row, prev) => {
      for (;; at++) {
        const e = g[at], c = ALPH[e & 31], last = s[s.length - 1], cur = [row[0] + gap(c, last)]; let low = cur[0];
        for (let i = 1; i <= n; i++) {
          let v = Math.min(row[i - 1] + sub(w[i - 1], c), row[i] + gap(c, last), cur[i - 1] + gap(w[i - 1], w[i - 2]));
          if (prev && i > 1 && c === w[i - 2] && last === w[i - 1]) v = Math.min(v, prev[i - 2] + .7);
          cur[i] = v; if (v < low) low = v;
        }
        const k = e >>> 6 & 15, to = e >>> 10, t = s + c;
        if (k && cur[n] <= max) hit(t, cur[n], k);
        if (to && low <= max) walk(to, t, cur, row);
        if (e & 32) return;
      }
    };
    walk(1, '', first, null);
  }
  function suggest(raw, top = 4) {
    const w = norm(raw), best = new Map(), max = w.length < 4 ? 1.05 : w.length < 6 ? 1.35 : 1.75;
    const put = (t, score) => { if (t !== w && !NEVER.has(t) && !(best.get(t) <= score)) best.set(t, score); };
    const f = fixOf(w); if (f) put(f, -9);
    near(FREQ, w, max, (t, c, k) => put(t, c - k * .07));
    for (const p of ['', ...LEAD]) {
      if (p && (!w.startsWith(p) || w.length - p.length < 3)) continue;
      const r = w.slice(p.length);
      near(DICT, r, Math.min(max, 1.1), (t, c, k) => { if (t.length > 1 && (p ? PRE[k]?.has(p) : alone(k))) put(p + (t[0] === 'ו' && t[1] !== 'ו' && p && p !== 'ו' ? 'ו' : '') + t, c + .12 + (p ? .05 : 0)); });
    }
    // שתי מילים שנדבקו
    for (let i = 2; i <= w.length - 2; i++) { const a = find(FREQ, w.slice(0, i)), b2 = find(FREQ, w.slice(i)); if (a > 5 && b2 > 5) put(w.slice(0, i) + ' ' + w.slice(i), 1.05 - (a + b2) * .035); }
    const list = [...best].sort((x, y) => x[1] - y[1]), lead = list.length ? list[0][1] : 0;
    return list.filter(x => f ? x[1] < -.1 || x[1] === -9 : x[1] < lead + .75).slice(0, f ? 3 : top).map(x => x[0]);
  }
  return { ok, suggest, norm, learn(w) { mine.add(norm(w)); memo.clear(); }, forget(w) { mine.delete(norm(w)); memo.clear(); }, setMine(l) { mine.clear(); (l || []).forEach(w => mine.add(norm(w))); memo.clear(); } };
}
export const WORD = /[א-ת][א-ת\u0591-\u05BD\u05BF-\u05C7]*(?:["'״׳’][א-ת][א-ת\u0591-\u05BD\u05BF-\u05C7]*)*['׳’]?/g;
