/**
 * مصاريف البيت — v4 (API)
 * الشيت = قاعدة البيانات. الكود ده بقى API بيكلّمه الأبلكيشن اللي على GitHub Pages.
 *
 * النشر: Execute as: Me — Who has access: Anyone
 * الحماية:
 *   1) الدخول بجوجل: الأبلكيشن بيبعت "ID token" من جوجل، والكود بيتأكد منه عند جوجل نفسها،
 *      وإن الإيميل موجود في شيت الأشخاص.
 *   2) بعدها بنطلّع "session" (كود طويل عشوائي) الأبلكيشن بيحفظه، وكل طلب لازم يكون معاه.
 *   الـ sessions والـ Client ID محفوظين في Script Properties، مش في الشيت.
 * أي دالة اسمها بينتهي بـ _ مش ممكن حد يناديها من برّه.
 */

const TZ = 'Africa/Cairo';

const SHEETS = {
  EXP: 'المصاريف',
  BUD: 'ميزانية البيت',
  CAT: 'الفئات',
  PPL: 'الأشخاص',
  PAY: 'أيام القبض',
};

const EXP_HEADERS = ['ID', 'التاريخ', 'المبلغ', 'الفئة', 'الوصف', 'طريقة الدفع', 'سجّلها', 'وقت التسجيل'];
const BUD_HEADERS = ['الشهر (YYYY-MM)', 'ميزانية الشهر', 'ملاحظات'];
const CAT_HEADERS = ['الفئة', 'الأيقونة'];
const PPL_HEADERS = ['الإيميل', 'الاسم'];
const PAY_HEADERS = ['تاريخ القبض', 'سجّلها', 'وقت التسجيل'];

const DEFAULT_CATS = [
  ['البيت والأكل', '🛒'], ['صيانة البيت', '🔧'], ['فواتير', '💡'], ['الأولاد', '🎒'],
  ['العربية', '🚗'], ['صحة', '💊'], ['لبس', '👕'], ['خروجات', '🎉'],
  ['الشغل', '💼'], ['أقساط', '💳'], ['متفرقات', '📦'],
];

// اللي بيستخدم الأبلكيشن في الطلب الحالي (بيتحدد من كود الدخول)
let CURRENT = null;
// ذاكرة مؤقتة جوه الطلب الواحد: الشيت بيتقري مرة واحدة حتى لو الطلب فيه كذا حاجة
let MEMO = {};

/* ================= API ================= */

/**
 * الأبلكيشن بيبعت POST فيه: { code, action, args }
 * بنستخدم text/plain في الطلب عشان المتصفح ما يعملش "preflight" (CORS) — Apps Script مش بيرد عليه.
 */
function doPost(e) {
  let out;
  try {
    MEMO = {};
    const req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (req.action === 'login') {
      out = { ok: true, data: login_(req.idToken) };
      return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
    }
    CURRENT = userForSession_(req.session);
    if (!CURRENT) { out = { ok: false, auth: true, error: 'لازم تسجل دخول تاني' }; throw null; }
    if (req.action === 'logout') { endSession_(req.session); out = { ok: true }; throw null; }
    // batch: كذا طلب في رحلة واحدة للسيرفر — [[action, args], ...]
    // كل طلب ليه نتيجته لوحده، فلو واحد فشل الباقي بيكمل
    if (req.action === 'batch') {
      out = { ok: true, data: (req.args || []).map(r => {
        const f = ACTIONS_[r && r[0]];
        if (!f) return { ok: false, error: 'طلب مش معروف' };
        try { return { ok: true, data: f.apply(null, r[1] || []) }; }
        catch (err) { return { ok: false, error: String(err && err.message || err) }; }
      }) };
      throw null;
    }
    const fn = ACTIONS_[req.action];
    if (!fn) throw new Error('طلب مش معروف');
    out = { ok: true, data: fn.apply(null, req.args || []) };
  } catch (err) {
    if (err) out = { ok: false, error: String(err && err.message || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

/** لو حد فتح اللينك في المتصفح: مفيش أي بيانات، بس رسالة */
function doGet() {
  return ContentService.createTextOutput('مصاريف البيت API').setMimeType(ContentService.MimeType.TEXT);
}

const ACTIONS_ = {
  init: () => init_(),
  add: e => addExpense_(e),
  update: (id, e) => updateExpense_(id, e),
  remove: id => deleteExpense_(id),
  budget: (ym, amount) => setBudget_(ym, amount),
  month: ym => getMonthData_(ym),
  year: y => getYearData_(y),
  payday: (date, on) => setPayday_(date, on),
};

/* ================= الدخول بجوجل + الـ sessions ================= */

/**
 * شغّلها من المحرر مرة واحدة بعد ما تعمل OAuth Client في Google Cloud:
 * اكتب الـ Client ID مكان النص اللي بين العلامتين.
 */
function setClientId() {
  const id = 'PASTE_CLIENT_ID_HERE';
  PropertiesService.getScriptProperties().setProperty('CLIENT_ID', id);
  Logger.log('Client ID اتحفظ');
}

/** لو موبايل اتسرق أو عايز تخرّج الكل: بتلغي كل الـ sessions، وكل واحد يسجل بجوجل تاني */
function resetSessions() {
  PropertiesService.getScriptProperties().deleteProperty('SESSIONS');
  Logger.log('اتلغت كل الـ sessions');
}

/**
 * بنتأكد من الـ ID token عند جوجل نفسها (tokeninfo):
 * - إنه طالع لأبلكيشننا إحنا (aud = Client ID بتاعنا)
 * - وإن الإيميل متأكد منه
 * - وإن الإيميل موجود في شيت الأشخاص
 */
function login_(idToken) {
  if (!idToken) throw new Error('مفيش تسجيل دخول');
  const clientId = PropertiesService.getScriptProperties().getProperty('CLIENT_ID');
  const res = UrlFetchApp.fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken), { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('جوجل رفض تسجيل الدخول — جرّب تاني');
  const info = JSON.parse(res.getContentText());
  if (!clientId || info.aud !== clientId) throw new Error('تسجيل الدخول مش طالع للأبلكيشن ده');
  if (String(info.email_verified) !== 'true') throw new Error('الإيميل مش متأكد منه عند جوجل');

  const email = String(info.email || '').toLowerCase();
  const allowed = readRows_(SHEETS.PPL).some(r => String(r[0] || '').trim().toLowerCase() === email);
  if (!allowed) throw new Error('الإيميل ده (' + email + ') مش مسموح له يدخل');

  const key = email.split('@')[0];
  const session = Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '');
  withLock_(() => {
    const props = PropertiesService.getScriptProperties();
    const all = JSON.parse(props.getProperty('SESSIONS') || '{}');
    all[session] = { key: key, at: Date.now() };
    props.setProperty('SESSIONS', JSON.stringify(all));
  });
  return { session: session, name: peopleMap_()[key] || key, email: email };
}

function userForSession_(session) {
  if (!session) return null;
  const all = JSON.parse(PropertiesService.getScriptProperties().getProperty('SESSIONS') || '{}');
  const s = all[session];
  return s ? { key: s.key, name: peopleMap_()[s.key] || s.key } : null;
}

function endSession_(session) {
  withLock_(() => {
    const props = PropertiesService.getScriptProperties();
    const all = JSON.parse(props.getProperty('SESSIONS') || '{}');
    delete all[session];
    props.setProperty('SESSIONS', JSON.stringify(all));
  });
}

/* ================= الدوال ================= */

function init_() {
  ensureSetup_();
  const all = readExpenses_();
  const cats = readRows_(SHEETS.CAT)
    .filter(r => String(r[0]).trim() !== '')
    .map((r, i) => ({ name: String(r[0]).trim(), icon: String(r[1] || '').trim() || '📦', order: i }));

  const since = fmt_(new Date(Date.now() - 90 * 864e5));
  const recentAll = all.filter(x => x.date >= since);

  // ترتيب الفئات: الأكتر استخدام في آخر 90 يوم الأول
  const uses = {};
  recentAll.forEach(x => { uses[x.category] = (uses[x.category] || 0) + 1; });
  cats.sort((a, b) => (uses[b.name] || 0) - (uses[a.name] || 0) || a.order - b.order);

  return {
    period: periodKey_(fmt_(new Date()), cycles_()),
    cats: cats,
    user: CURRENT.name,
    today: fmt_(new Date()),
    recent: recent_(all),
    suggest: suggestions_(recentAll),
  };
}

/**
 * اقتراحات الوصف: أكتر 3 أوصاف اتكتبت في كل فئة.
 * "خضار وفاكهة" و"فاكهه وخضار" بيتحسبوا واحد: بنشيل الفرق بين ة/ه وبنرتب الكلمات.
 * وبنعرض آخر طريقة اتكتب بيها الوصف، ومعاه آخر مبلغ اتدفع فيه (عشان الدوسة تملا المبلغ).
 */
function suggestions_(list) {
  const byCat = {};
  list.forEach((x, i) => {
    const note = x.note.trim().replace(/\s+/g, ' ');
    if (!note) return;
    const key = note.replace(/ة/g, 'ه').replace(/[أإآ]/g, 'ا').split(' ').filter(w => w !== 'و').map(w => w.replace(/^و/, '')).sort().join(' ');
    const c = byCat[x.category] = byCat[x.category] || {};
    const s = c[key] = c[key] || { text: note, n: 0, ts: '', amount: 0 };
    s.n++;
    if (x.ts >= s.ts) { s.ts = x.ts; s.text = note; s.amount = x.amount; }
  });
  const out = {};
  Object.keys(byCat).forEach(cat => {
    out[cat] = Object.keys(byCat[cat]).map(k => byCat[cat][k])
      .sort((a, b) => b.n - a.n || b.ts.localeCompare(a.ts))
      .slice(0, 3).map(s => ({ t: s.text, a: s.amount }));
  });
  return out;
}

function recent_(all) {
  return all.map((x, i) => ({ x: x, i: i }))
    .sort((a, b) => b.x.ts.localeCompare(a.x.ts) || b.i - a.i)
    .slice(0, 3).map(o => o.x);
}

/**
 * الأبلكيشن بيعمل الـ ID بنفسه وبيبعته، عشان لو النت قطع وبعت نفس المصروف تاني
 * ما يتسجلش مرتين: لو الـ ID موجود قبل كده بنرجّعه من غير ما نضيف.
 */
function addExpense_(e) {
  const v = validate_(e);
  const given = String(e && e.id || '');
  const id = /^E[0-9a-z]{10,16}$/.test(given) ? given : 'E' + Utilities.getUuid().replace(/-/g, '').slice(0, 10);
  withLock_(() => {
    if (findRow_(id)) return;
    sheet_(SHEETS.EXP).appendRow([id, v.date, v.amount, v.category, v.note, v.method, CURRENT.key, new Date()]);
    delete MEMO.exp;
  });
  return id;
}

function updateExpense_(id, e) {
  const v = validate_(e);
  return withLock_(() => {
    const row = findRow_(id);
    if (!row) throw new Error('المصروف ده مش موجود — ممكن يكون اتمسح');
    sheet_(SHEETS.EXP).getRange(row, 2, 1, 5).setValues([[v.date, v.amount, v.category, v.note, v.method]]);
    delete MEMO.exp;
    return true;
  });
}

function deleteExpense_(id) {
  return withLock_(() => {
    const row = findRow_(id);
    if (!row) return false;
    sheet_(SHEETS.EXP).deleteRow(row);
    delete MEMO.exp;
    return true;
  });
}

function setBudget_(ym, amount) {
  if (!/^\d{4}-\d{2}$/.test(ym)) throw new Error('شهر غلط');
  amount = Number(amount) || 0;
  return withLock_(() => {
    const sh = sheet_(SHEETS.BUD);
    const n = sh.getLastRow() - 1;
    const rows = n > 0 ? sh.getRange(2, 1, n, 2).getValues() : [];
    for (let i = 0; i < rows.length; i++) {
      if (monthKeyOf_(rows[i][0]) === ym) {
        sh.getRange(i + 2, 2).setValue(amount > 0 ? amount : '');
        return true;
      }
    }
    if (amount > 0) sh.appendRow([ym, amount, '']);
    return true;
  });
}

function getMonthData_(ym) {
  const all = readExpenses_();
  const cycles = cycles_();
  const totals = monthTotals_(all, cycles);
  const exp = all.filter(x => periodKey_(x.date, cycles) === ym);
  const totalExp = sum_(exp);
  const range = periodRange_(ym, cycles);

  const byCat = {};
  exp.forEach(x => { byCat[x.category] = (byCat[x.category] || 0) + x.amount; });
  const cats = Object.keys(byCat).map(k => ({ name: k, spent: byCat[k] })).sort((a, b) => b.spent - a.spent);

  // متوسط اليوم: عدد الأيام اللي فاتت من الشهر ده لحد النهارده
  const today = fmt_(new Date());
  let days = 0;
  if (range && range.start <= today) {
    const last = range.end && range.end < today ? range.end : today;
    days = daysBetween_(range.start, last) + 1;
  }
  const paydays = readPaydays_();

  return {
    ym: ym,
    range: range,
    payday: { last: paydays[paydays.length - 1] || '', today: today, current: periodKey_(today, cycles) },
    totalExp: totalExp,
    prevExp: totals[shiftYm_(ym, -1)] || 0,
    dailyAvg: days ? totalExp / days : 0,
    cats: cats,
    entries: exp.sort((a, b) => b.date.localeCompare(a.date) || b.ts.localeCompare(a.ts)),
    budget: budgetFor_(ym, totals),
  };
}

function getYearData_(y) {
  y = Number(y);
  const all = readExpenses_();
  const cycles = cycles_();
  const months = [];
  for (let i = 1; i <= 12; i++) months.push({ m: i, exp: 0 });
  const cats = {};
  all.forEach(x => {
    const k = periodKey_(x.date, cycles);
    if (Number(k.slice(0, 4)) !== y) return;
    months[Number(k.slice(5, 7)) - 1].exp += x.amount;
    cats[x.category] = (cats[x.category] || 0) + x.amount;
  });
  const curYm = periodKey_(fmt_(new Date()), cycles);
  let basis = months.filter(x => x.exp > 0 && ymOf_(y, x.m) < curYm);
  const partial = basis.length === 0;
  if (partial) basis = months.filter(x => x.exp > 0);
  const vals = basis.map(x => x.exp);
  return {
    year: y, months: months,
    total: months.reduce((s, x) => s + x.exp, 0),
    avg: vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : 0,
    min: vals.length ? Math.min.apply(null, vals) : 0,
    max: vals.length ? Math.max.apply(null, vals) : 0,
    basisCount: vals.length,
    activeCount: months.filter(x => x.exp > 0).length,
    partial: partial, curYm: curYm,
    cats: Object.keys(cats).map(k => ({ name: k, total: cats[k] })).sort((a, b) => b.total - a.total),
  };
}

/* ================= الميزانية والترحيل ================= */

function budgetFor_(ym, totals) {
  const budgets = readBudgets_();
  if (!budgets[ym]) return null;
  let start = ym;
  while (budgets[shiftYm_(start, -1)]) start = shiftYm_(start, -1);
  let carry = 0;
  for (let cur = start; ; cur = shiftYm_(cur, 1)) {
    const available = budgets[cur] + carry;
    if (cur === ym) {
      const spent = totals[ym] || 0;
      return { budget: budgets[ym], carry: carry, available: available, spent: spent, left: available - spent };
    }
    carry = available - (totals[cur] || 0);
  }
}

function readBudgets_() {
  const out = {};
  readRows_(SHEETS.BUD).forEach(r => {
    const k = monthKeyOf_(r[0]);
    const v = Number(r[1]) || 0;
    if (k && v > 0) out[k] = v;
  });
  return out;
}

/* ================= Helpers ================= */

function setup() { ensureSetup_(); }

function ss_() { return SpreadsheetApp.getActiveSpreadsheet(); }

function sheet_(name) {
  const sh = ss_().getSheetByName(name);
  if (!sh) throw new Error('شيت "' + name + '" مش موجود');
  return sh;
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try { return fn(); } finally { lock.releaseLock(); }
}

function validate_(e) {
  const amount = Number(e && e.amount);
  if (!(amount > 0)) throw new Error('المبلغ لازم يكون رقم أكبر من صفر');
  if (!e.category) throw new Error('اختار الفئة');
  return {
    amount: amount, category: String(e.category),
    date: toDate_(e.date) || new Date(),
    note: String(e.note || '').slice(0, 300),
    method: e.method || 'كاش',
  };
}

function findRow_(id) {
  if (!id) return 0;
  const sh = sheet_(SHEETS.EXP);
  const n = sh.getLastRow() - 1;
  if (n < 1) return 0;
  const ids = sh.getRange(2, 1, n, 1).getValues();
  for (let i = 0; i < n; i++) if (String(ids[i][0]) === String(id)) return i + 2;
  return 0;
}

function ensureSetup_() {
  const ss = ss_();
  ensureSheet_(ss, SHEETS.EXP, EXP_HEADERS, sh => {
    sh.getRange('B2:B').setNumberFormat('yyyy-mm-dd');
    sh.getRange('C2:C').setNumberFormat('#,##0.##');
  });
  ensureSheet_(ss, SHEETS.BUD, BUD_HEADERS, sh => { sh.getRange('A2:A').setNumberFormat('@'); });
  ensureSheet_(ss, SHEETS.CAT, CAT_HEADERS, sh => { sh.getRange(2, 1, DEFAULT_CATS.length, 2).setValues(DEFAULT_CATS); });
  ensureSheet_(ss, SHEETS.PPL, PPL_HEADERS, null);
  ensureSheet_(ss, SHEETS.PAY, PAY_HEADERS, sh => { sh.getRange('A2:A').setNumberFormat('yyyy-mm-dd'); });
}

function ensureSheet_(ss, name, headers, onCreate) {
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, headers.length).setValues([headers])
      .setFontWeight('bold').setBackground('#0f766e').setFontColor('#ffffff');
    sh.setFrozenRows(1);
    sh.setRightToLeft(true);
    if (onCreate) onCreate(sh);
  }
  return sh;
}

function readRows_(name) {
  const sh = sheet_(name);
  const n = sh.getLastRow() - 1;
  if (n < 1) return [];
  return sh.getRange(2, 1, n, sh.getLastColumn()).getValues();
}

function readExpenses_() {
  if (MEMO.exp) return MEMO.exp.map(x => Object.assign({}, x));
  const names = peopleMap_();
  MEMO.exp = readRows_(SHEETS.EXP).map(r => {
    const d = toDate_(r[1]);
    const amount = Number(String(r[2]).replace(/,/g, '')) || 0;
    if (!d || !(amount > 0)) return null;
    const by = String(r[6] || '');
    return {
      id: String(r[0] || ''), date: fmt_(d), amount: amount,
      category: String(r[3] || 'متفرقات'), note: String(r[4] || ''),
      method: String(r[5] || ''), by: names[by] || by, ts: tsStr_(r[7]),
    };
  }).filter(Boolean);
  return MEMO.exp.map(x => Object.assign({}, x));
}

/** الأسماء بتتقري من الشيت مرة كل 10 دقايق بس (Cache Service) — بتتطلب في كل طلب */
function peopleMap_() {
  if (MEMO.ppl) return MEMO.ppl;
  const cache = CacheService.getScriptCache();
  const hit = cache.get('PPL');
  if (hit) return (MEMO.ppl = JSON.parse(hit));
  const out = {};
  const sh = ss_().getSheetByName(SHEETS.PPL);
  if (!sh || sh.getLastRow() < 2) return out;
  sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(r => {
    const key = String(r[0] || '').split('@')[0].trim();
    const name = String(r[1] || '').trim();
    if (key && name) out[key] = name;
  });
  cache.put('PPL', JSON.stringify(out), 600);
  return (MEMO.ppl = out);
}

function monthTotals_(all, cycles) {
  const t = {};
  all.forEach(x => { const k = periodKey_(x.date, cycles); t[k] = (t[k] || 0) + x.amount; });
  return t;
}

/* ================= أيام القبض: الشهر بيبدأ من يوم القبض ================= */
/*
 * قبل أول يوم قبض متسجل: الشهور عادية (من 1 لآخر الشهر).
 * بعده: كل "شهر" من يوم قبض لحد اليوم اللي قبل القبض اللي بعده.
 * اسم الشهر (YYYY-MM) = الشهر اللي فيه بعد 14 يوم من القبض، يعني الشهر اللي واخد أغلب الأيام.
 * الاسم ثابت حتى بعد ما القبض الجاي يتسجل، عشان الميزانية متربوطة بيه.
 */

function setPayday_(date, on) {
  date = String(date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('تاريخ غلط');
  if (date > fmt_(new Date())) throw new Error('التاريخ ده لسه ما جاش');
  ensureSetup_();
  return withLock_(() => {
    const sh = sheet_(SHEETS.PAY);
    const n = sh.getLastRow() - 1;
    const rows = n > 0 ? sh.getRange(2, 1, n, 1).getValues() : [];
    const idx = [];
    rows.forEach((r, i) => { const d = toDate_(r[0]); if (d && fmt_(d) === date) idx.push(i + 2); });
    if (on && !idx.length) sh.appendRow([date, CURRENT.key, new Date()]);
    if (!on) idx.reverse().forEach(row => sh.deleteRow(row));
    delete MEMO.pay;
    return true;
  });
}

function readPaydays_() {
  if (MEMO.pay) return MEMO.pay.slice();
  const sh = ss_().getSheetByName(SHEETS.PAY);
  if (!sh || sh.getLastRow() < 2) return [];
  const set = {};
  sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().forEach(r => { const d = toDate_(r[0]); if (d) set[fmt_(d)] = 1; });
  MEMO.pay = Object.keys(set).sort();
  return MEMO.pay.slice();
}

/** [{key, start, end}] — end فاضي يعني الشهر لسه شغال */
function cycles_() {
  const days = readPaydays_();
  const out = [];
  days.forEach((start, i) => {
    let key = addDays_(start, 14).slice(0, 7);
    // أول شهر: لو فيه أيام قبله في نفس الشهر، الأيام دي ليها شهر عادي باسم الشهر ده
    const min = i === 0 ? (start.slice(8) === '01' ? start.slice(0, 7) : shiftYm_(start.slice(0, 7), 1)) : shiftYm_(out[i - 1].key, 1);
    if (key < min) key = min;
    out.push({ key: key, start: start, end: days[i + 1] ? addDays_(days[i + 1], -1) : '' });
  });
  return out;
}

function periodKey_(date, cycles) {
  if (!cycles.length || date < cycles[0].start) return date.slice(0, 7);
  let k = cycles[0].key;
  for (let i = 0; i < cycles.length && cycles[i].start <= date; i++) k = cycles[i].key;
  return k;
}

function periodRange_(ym, cycles) {
  const c = cycles.filter(x => x.key === ym)[0];
  if (c) return { start: c.start, end: c.end, payday: true };
  const start = ym + '-01';
  const [y, m] = ym.split('-').map(Number);
  let end = ym + '-' + ('0' + new Date(y, m, 0).getDate()).slice(-2);
  if (cycles.length) {
    if (start >= cycles[0].start) return null;     // شهر مفيهوش قبض متسجل
    if (end >= cycles[0].start) end = addDays_(cycles[0].start, -1);
  }
  return { start: start, end: end, payday: false };
}

function addDays_(date, n) {
  const p = date.split('-').map(Number);
  const d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n));
  return d.toISOString().slice(0, 10);
}

function daysBetween_(a, b) {
  const pa = a.split('-').map(Number), pb = b.split('-').map(Number);
  return Math.round((Date.UTC(pb[0], pb[1] - 1, pb[2]) - Date.UTC(pa[0], pa[1] - 1, pa[2])) / 864e5);
}

function monthKeyOf_(v) {
  if (v instanceof Date && !isNaN(v.getTime())) return Utilities.formatDate(v, TZ, 'yyyy-MM');
  const m = String(v || '').trim().match(/^(\d{4})[-/](\d{1,2})/);
  return m ? m[1] + '-' + ('0' + m[2]).slice(-2) : '';
}

function shiftYm_(ym, d) {
  let [y, m] = ym.split('-').map(Number);
  m += d;
  while (m < 1) { m += 12; y--; }
  while (m > 12) { m -= 12; y++; }
  return ymOf_(y, m);
}

function ymOf_(y, m) { return y + '-' + ('0' + m).slice(-2); }

function toDate_(v) {
  if (v instanceof Date && !isNaN(v.getTime())) return v;
  if (typeof v === 'string' && /^\d{4}-\d{1,2}-\d{1,2}/.test(v)) {
    const p = v.split(/[-T ]/).map(Number);
    return new Date(p[0], p[1] - 1, p[2], 12);
  }
  return null;
}

function fmt_(d) { return Utilities.formatDate(d, TZ, 'yyyy-MM-dd'); }

function tsStr_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd HH:mm:ss');
  const s = String(v || '');
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s : '';
}

function sum_(arr) { return arr.reduce((s, x) => s + x.amount, 0); }
