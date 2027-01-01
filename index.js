// J.A.R.V.I.S · сервер воронки «Monoclo · Свій принт» (Railway).
// Працює без відкритої вкладки KeyCRM: раз на CYCLE_MINUTES синхронізує картки (публічний API),
// читає переписку кожної відкритої картки від імені технічного користувача (внутрішній API KeyCRM),
// рухає етапи, ставить «Нагадування», знаходить причини відмов і шле в Telegram кнопки «Закрити» / «Оплачено».
// Логіка воронки — той самий funnel.js, що й у розширенні (npm run sync копіює його з ../funnel.js).

'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const vm = require('vm');

const ENV = process.env;
const SUB = (ENV.KEYCRM_SUB || 'morningstar').trim();
const OPENAPI = 'https://openapi.keycrm.app/v1';
const INTERNAL = `https://${SUB}.api.keycrm.app`;
const DATA_DIR = ENV.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const CYCLE_MIN = Math.max(3, Number(ENV.CYCLE_MINUTES) || 10);
const TG = ENV.TG_BOT_TOKEN ? `https://api.telegram.org/bot${ENV.TG_BOT_TOKEN.trim()}` : '';
const TG_CHAT = String(ENV.TG_CHAT_ID || '').trim();

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Сховище (замість chrome.storage.local) ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
let store = {};
try { store = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (_) { store = {}; }
let saveTimer = null;
function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(store));
      fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
    } catch (e) { log('state save failed', e.message); }
  }, 300);
}
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const chrome = {
  storage: {
    local: {
      async get(keys) {
        const list = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : typeof keys === 'string' ? [keys] : Object.keys(keys);
        const out = {};
        for (const k of list) if (store[k] !== undefined) out[k] = clone(store[k]);
        return out;
      },
      async set(obj) { Object.assign(store, clone(obj)); persist(); },
      async remove(keys) { for (const k of [].concat(keys)) delete store[k]; persist(); }
    }
  },
  alarms: { onAlarm: { addListener() {} }, create() {} },
  tabs: { async query() { return []; }, async sendMessage() {} },
  runtime: { onMessage: { addListener() {} } }
};

// Налаштування воронки за замовчуванням (як у розширенні).
store.funnelOn = true;
if (ENV.FUNNEL_NAME) store.funnelName = ENV.FUNNEL_NAME;
if (store.funnelCreatesOrder === undefined) store.funnelCreatesOrder = false;   // у воронці «Тільки зміна статусу»

// ---------- Публічний API KeyCRM ----------
const kcCalls = [];
let kcQueue = Promise.resolve();
function kcSlot() {
  const next = kcQueue.then(async () => {
    for (;;) {
      const now = Date.now();
      while (kcCalls.length && now - kcCalls[0] > 60000) kcCalls.shift();
      if (kcCalls.length < 20) { kcCalls.push(now); return; }
      await sleep(60000 - (now - kcCalls[0]) + 200);
    }
  });
  kcQueue = next.catch(() => {});
  return next;
}
async function getKeycrmKey() { return (ENV.KEYCRM_API_KEY || '').trim(); }
async function keycrmOnce(p, { method = 'GET', body } = {}) {
  const k = await getKeycrmKey();
  if (!k) throw new Error('Немає KEYCRM_API_KEY.');
  await kcSlot();
  const res = await fetch(OPENAPI + p, {
    method,
    headers: { authorization: 'Bearer ' + k, accept: 'application/json', 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch (_) { /* порожня відповідь */ }
  if (!res.ok) {
    if (res.status === 429) { const e = new Error('KeyCRM 429'); e.code = 429; throw e; }
    const msg = data && (data.message || (data.errors && JSON.stringify(data.errors)));
    throw new Error(`KeyCRM ${res.status}: ${msg || ''}`);
  }
  return data;
}
async function keycrm(p, opts = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return await keycrmOnce(p, opts); } catch (e) {
      if (e && e.code === 429 && attempt < 2) { await sleep(15000); continue; }
      throw e;
    }
  }
}
async function keycrmOffer(sku) {
  const data = await keycrm(`/offers?filter[sku]=${encodeURIComponent(sku)}&include=product&limit=5`);
  const rows = (data && data.data) || [];
  return rows.find((o) => String(o.sku) === String(sku)) || null;
}
function kcTime(v) {
  if (!v) return 0;
  const s = String(v).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)(\.\d+)?$/);
  const d = new Date(m ? `${m[1]}T${m[2]}${m[3] || ''}Z` : s);
  return isNaN(d.getTime()) ? 0 : d.getTime();
}

// ---------- Telegram ----------
function esc(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function shortList(items, n = 6) {
  const head = items.slice(0, n).join(', ');
  return items.length > n ? `${head} і ще ${items.length - n}` : head;
}
async function tgCall(method, body) {
  if (!TG) throw new Error('Немає TG_BOT_TOKEN.');
  const res = await fetch(`${TG}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const d = await res.json().catch(() => ({ ok: false }));
  if (!d.ok) throw new Error('Telegram: ' + (d.description || method));
  return d.result;
}
async function tgSend(text, _cfg, html = false, extra = {}) {
  if (!TG || !TG_CHAT) return 0;
  const body = Object.assign({ chat_id: TG_CHAT, text: String(text).slice(0, 4000), disable_web_page_preview: true }, html ? { parse_mode: 'HTML' } : {}, extra);
  await tgCall('sendMessage', body);
  return 1;
}

// ---------- Заглушки для частин розширення, яких на сервері немає ----------
const HANDLERS = {};
let buildBriefing = async () => '';
let generate = async () => ({});
async function designerBrief() { throw new Error('ТЗ дизайнеру на сервері не готується'); }

globalThis.SERVER_MODE = true;
Object.assign(globalThis, { chrome, keycrm, keycrmOffer, kcTime, getKeycrmKey, tgSend, esc, shortList, HANDLERS, designerBrief });
globalThis.buildBriefing = buildBriefing;
globalThis.generate = generate;

// ---------- Логіка воронки з розширення ----------
const FUNNEL_EXPORTS = 'syncFunnel, onHistory, funnelTick, setStageManual, fstate, setFstate, funnelMeta, funnelStatsText, STAGE, OPEN_KEYS, REASON_LABEL, HOT_MARK, nameKey, dismissSuggest, lossFor, NEEDS_REPLY';
const funnelSrc = fs.readFileSync(path.join(__dirname, 'funnel.js'), 'utf8') + `\n;globalThis.__F = { ${FUNNEL_EXPORTS} };\n`;
vm.runInThisContext(funnelSrc, { filename: 'funnel.js' });
const F = globalThis.__F;

// ---------- Обіцянки клієнтам (спільний promises.js з розширення) ----------
const PR = require('./promises.js');
const W = require('./waiting');
const PROMISE_TIME = (ENV.PROMISE_TIME || '18:00').trim();

// Нові обіцянки менеджерів у переписці картки + автоматичне закриття, коли менеджер згодом відповів.
async function trackPromises(card, msgs) {
  const all = store.promises || (store.promises = {});
  const ignored = store.promisesIgnored || (store.promisesIgnored = {});
  const since = Date.now() - 7 * 86400000;
  for (const m of msgs) {
    if (m.mine !== true || !m.sender || m.at < since || !m.text) continue;   // бот (без автора) не обіцяє
    const key = `${card.id}:${m.at}`;
    if (all[key] || ignored[key]) continue;
    const p = PR.detectPromise(m.text, m.at);
    if (!p) continue;
    all[key] = { key, cardId: card.id, name: nm(card), sender: m.sender, quote: p.quote, at: p.at, due: p.due, done: false };
  }
  const mine = Object.values(all).filter((p) => p.cardId === card.id);
  PR.resolvePromises(mine, msgs, (m) => m.mine === true && !!m.sender);
  const cut = Date.now() - 14 * 86400000;
  for (const [k, p] of Object.entries(all)) if (p.at < cut) delete all[k];
  for (const [k, t] of Object.entries(ignored)) if (t < cut) delete ignored[k];
  persist();
}

async function promiseLine(p) {
  const who = await managerName(p.sender);
  const late = p.due < PR.kyivDay(Date.now()) ? ` · <b>прострочено з ${PR.fmtDay(p.due)}</b>` : '';
  return `<b>${esc(p.name)}</b> · ${PR.fmtDay(PR.kyivDay(p.at))}, ${esc(who)}${late}\n«${esc(p.quote)}»`;
}

// Ранковий блок: що пообіцяли зробити сьогодні (і що вже прострочено).
async function promisesBrief() {
  const due = PR.duePromises(Object.values(store.promises || {})).slice(0, 10);
  if (!due.length) return '';
  const lines = [];
  for (const p of due) lines.push(await promiseLine(p));
  return `🤝 <b>Обіцяно клієнтам на сьогодні: ${due.length}</b>\n\n${lines.join('\n\n')}`;
}

// Вечірнє нагадування: обіцянки на сьогодні, на які ще ніхто не відповів. Кнопки: виконано / на завтра.
async function maybePromiseAlert() {
  const k = kyivParts(Date.now());
  const hm = `${String(k.h).padStart(2, '0')}:${String(k.m).padStart(2, '0')}`;
  if (store.promiseAlertDay === k.day || hm < PROMISE_TIME) return;
  store.promiseAlertDay = k.day; persist();
  const due = PR.duePromises(Object.values(store.promises || {})).slice(0, 8);
  if (!due.length) return;
  const lines = [];
  for (const p of due) lines.push(await promiseLine(p));
  const kb = due.map((p) => [
    { text: `✅ ${p.name}`.slice(0, 40), callback_data: `pd:${p.key}` },
    { text: '⏭ На завтра', callback_data: `pz:${p.key}` }
  ]);
  try {
    await tgSend(`🤝 <b>Обіцянки без відповіді клієнту</b> (термін сьогодні або раніше)\n\n${lines.join('\n\n')}`, null, true, { reply_markup: { inline_keyboard: kb } });
  } catch (e) { log('tg promises', e.message); }
}

// ---------- Внутрішній API KeyCRM (переписка) від імені технічного користувача ----------
const auth = { access: store.kcAccess || '', refresh: store.kcRefresh || '' };
function saveTokens(d) {
  const t = (d && (d.access_token ? d : d.data)) || {};
  if (!t.access_token) throw new Error('KeyCRM не повернув токен' + (d && (d.two_factor || d.need_2fa || d['2fa']) ? ': увімкнено двофакторну перевірку, вимкніть її для технічного користувача' : ''));
  auth.access = t.access_token;
  auth.refresh = t.refresh_token || auth.refresh;
  store.kcAccess = auth.access; store.kcRefresh = auth.refresh; persist();
}
async function internalLogin() {
  if (!ENV.KEYCRM_USER || !ENV.KEYCRM_PASS) throw new Error('Немає KEYCRM_USER / KEYCRM_PASS.');
  const res = await fetch(`${INTERNAL}/auth/login`, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ username: ENV.KEYCRM_USER.trim(), password: ENV.KEYCRM_PASS })
  });
  const d = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Вхід у KeyCRM не вдався (${res.status})${d && d.message ? ': ' + d.message : ''}`);
  saveTokens(d);
  log('internal: logged in');
}
async function internalRefresh() {
  if (!auth.refresh) return internalLogin();
  const res = await fetch(`${INTERNAL}/auth/refresh`, {
    method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify({ token: auth.refresh })
  });
  if (!res.ok) return internalLogin();
  saveTokens(await res.json());
}
async function internalGet(p, retry = true) {
  if (!auth.access) await internalLogin();
  const res = await fetch(INTERNAL + p, { headers: { accept: 'application/json', authorization: 'Bearer ' + auth.access } });
  if (res.status === 401 && retry) { await internalRefresh(); return internalGet(p, false); }
  if (!res.ok) { const e = new Error(`internal ${res.status}`); e.status = res.status; throw e; }
  return res.json();
}

// Нормалізація повідомлень (як у funnel-content.js).
function pickBool(m) {
  for (const k of ['is_outgoing', 'outgoing', 'from_me', 'is_me', 'is_manager', 'by_manager', 'is_operator']) if (typeof m[k] === 'boolean') return m[k];
  for (const k of ['is_incoming', 'incoming', 'from_client', 'is_client']) if (typeof m[k] === 'boolean') return !m[k];
  const dir = m.direction || m.type || m.message_type;
  if (typeof dir === 'string' && /^(out|outgoing|outbound|sent)$/i.test(dir)) return true;
  if (typeof dir === 'string' && /^(in|incoming|inbound|received)$/i.test(dir)) return false;
  const st = m.sender_type || m.author_type || (m.sender && m.sender.type) || (m.author && m.author.type);
  if (typeof st === 'string') return /user|manager|operator|employee|admin|agent|bot/i.test(st) && !/client|contact|customer/i.test(st);
  if (m.user_id || m.manager_id || m.operator_id) return true;
  return undefined;
}
function normMsgs(d) {
  const arr = Array.isArray(d) ? d : (d && (Array.isArray(d.data) ? d.data : Array.isArray(d.messages) ? d.messages : d.data && Array.isArray(d.data.data) ? d.data.data : [])) || [];
  return arr.map((m) => {
    const raw = m.message_body ?? m.text ?? m.message ?? m.body ?? m.content ?? (m.payload && m.payload.text) ?? '';
    const text = typeof raw === 'string' ? raw.replace(/<[^>]+>/g, ' ').trim() : '';
    const files = [].concat(m.attachments || [], m.files || [], m.media || []);
    const img = /image|photo|picture/i.test(String(m.message_type || '')) || files.some((f) => /image|photo|jpe?g|png|webp/i.test(String((f && (f.type || f.mime_type || f.mime || f.url || f.file_url)) || f)));
    const sender = m.sender_id ?? m.user_id ?? (m.sender && m.sender.id) ?? null;
    return { mine: pickBool(m), text, img, at: kcTime(m.created_at || m.date || m.sent_at || m.timestamp), sender: sender == null ? null : String(sender) };
  }).sort((a, b) => a.at - b.at);
}

// ---------- Картки для клієнтів, що пишуть знову ----------
const NC = require('./newcards')({ store, persist, internalGet, keycrm, normMsgs, kcTime, F, tgSend, esc, log, get empty() { return EC; } });

// ---------- Цикл ----------
const status = { startedAt: Date.now(), lastCycleAt: 0, lastOkAt: 0, lastError: '', cards: 0, read: 0, moved: 0 };

const nm = (c) => String(c.title || '').replace(F.HOT_MARK, '').replace(/^Чат з\s+/i, '').trim() || `картка ${c.id}`;

// ---------- Чернетки, самоперевірка, журнал автодій, антиневикуп ----------
const MCTX = { store, persist, keycrm, internalGet, normMsgs, tgSend, esc, log, F, kcTime, nm, kyivParts, status, CYCLE_MIN };
const DR = require('./drafts')(MCTX);
const NP = require('./np')(MCTX);
MCTX.np = NP;
const OPS = require('./ops')(MCTX);
const OPS_FEATURES = require('./ops').missingFeatures;
const EC = require('./empty')(MCTX);   // порожні чати з самим автопривітанням
const AC = require('./adclients')(MCTX); // клієнти, що прийшли в Директ з реклами (для звіту n8n)

async function notifyChanges(before) {
  const { funnelState = {}, funnelCards = {} } = await chrome.storage.local.get(['funnelState', 'funnelCards']);
  const reminds = [], asks = [], complaints = [];
  for (const [id, st] of Object.entries(funnelState)) {
    const card = funnelCards[id];
    if (!card) continue;
    const old = before.state[id] || {};
    // Нова пропозиція закрити або «Оплачено»: окреме повідомлення з кнопками.
    if (st.suggest && st.suggest !== old.suggest && F.STAGE[st.suggest]) {
      const label = F.STAGE[st.suggest].label;
      const why = st.reasonQuote ? `Клієнт написав: «${esc(st.reasonQuote)}»` : st.suggest === 'paid' ? 'Схоже, клієнт оплатив.' : '3 нагадування без відповіді.';
      const btn = st.suggest === 'paid' ? `✅ Оплачено` : `✖️ Закрити: ${label}`;
      asks.push({ name: nm(card), why, label, btn, id, key: st.suggest });
    }
    // Нова скарга: окреме сповіщення, не чекаючи ранкового списку.
    const o = st.outcome || {};
    if (o.kind === 'complaint' && o.at > (st.complaintSentAt || 0) && o.at > Date.now() - 2 * 86400000) complaints.push({ id, card, o });
    // Щойно перейшла в «Нагадування».
    const prevCard = before.cards[id];
    if (card.key === 'remind' && prevCard && prevCard.key !== 'remind') reminds.push(card);
  }
  if (complaints.length && isAwake()) {
    for (const c of complaints.slice(0, 5)) {
      try {
        await tgSend(`🚨 <b>Скарга: ${esc(nm(c.card))}</b>\n«${esc(c.o.quote)}»`, null, true, { reply_markup: { inline_keyboard: [[{ text: '✅ Уже відповів', callback_data: `wd:${c.id}` }, { text: '💬 Відкрити KeyCRM', url: SUB_URL }]] } });
        await F.setFstate(c.id, { complaintSentAt: c.o.at });
      } catch (e) { log('tg', e.message); }
    }
  }
  // Кілька пропозицій одразу не розсипаємо на окремі повідомлення: вони прийдуть разом у ранковому списку.
  if (asks.length <= 3) {
    for (const a of asks) {
      try {
        await tgSend(`🎯 <b>${esc(a.name)}</b>\n${a.why}\nПеревести картку в «${esc(a.label)}»?`, null, true, {
          reply_markup: { inline_keyboard: [[{ text: a.btn, callback_data: `s:${a.id}:${a.key}` }, { text: 'Лишити', callback_data: `x:${a.id}` }]] }
        });
      } catch (e) { log('tg', e.message); }
    }
  } else {
    try { await tgSend(`🎯 Знайшов ${asks.length} карток, які можна закрити або позначити оплаченими. Вони будуть у ранковому списку.`); } catch (e) { log('tg', e.message); }
  }
  if (reminds.length) {
    try { await tgSend(reminderDigest(reminds), null, true); } catch (e) { log('tg', e.message); }
  }
}

let cycling = false;
async function cycle() {
  if (cycling) return;
  cycling = true;
  status.lastCycleAt = Date.now();
  try {
    const before = { state: clone(store.funnelState || {}), cards: clone(store.funnelCards || {}) };
    let cards = await F.syncFunnel(true);
    // Спершу заводимо картки тим, хто написав знову без відкритої картки, потім перечитуємо воронку.
    const nc = await NC.run();
    if (nc.created.length) cards = await F.syncFunnel(false);
    const list = Object.values(cards);
    status.cards = list.length;
    let read = 0;
    for (const c of list) {
      try {
        const raw = normMsgs(await internalGet(`/conversations/messages/by_lead/${c.id}`));
        OPS.noteMessages(raw);
        EC.note(c, raw);
        // Автопривітання — не відповідь менеджера: інакше порожній чат їде в «Консультація / бриф».
        const msgs = EC.real(raw);
        if (msgs.length) {
          DR.measure(c.id, msgs);
          await F.onHistory({ cardId: c.id, messages: msgs });
          recordResponses(c.id, msgs);
          try { await trackPromises(c, msgs); } catch (e) { log('promises', c.id, e.message); }
          read++;
        }
      } catch (e) {
        if (/Вхід|токен|KEYCRM_USER/.test(e.message)) throw e;   // без входу далі немає сенсу
        log('history', c.id, e.message);
      }
      await sleep(400);
    }
    status.read = read;
    before.cards = clone(store.funnelCards || {});   // етапи після читання історії: так видно, кого перевів саме таймер
    store.funnelTickAt = 0;
    store.funnelTickErr = null; store.funnelLastPutErr = null;
    const t = await F.funnelTick(true);
    status.moved = (t && t.moved) || 0;
    await notifyChanges(before);
    await OPS.digestAuto();
    await EC.run();
    await EC.sendDigest();
    await NP.run();
    // Діагностика таймера: чому картки, що чекають на клієнта, ще не в «Нагадуванні».
    try {
      const fl = store.funnelLog || [];
      const stageAt = {};
      for (const e of fl) if (e.id && e.at > (stageAt[e.id] || 0)) stageAt[e.id] = e.at;
      const iso = (t) => (t ? new Date(t).toISOString().slice(5, 16) : '-');
      const rows = Object.values(store.funnelCards || {}).filter((c) => c.inNew && ['price', 'sketch_sent', 'invoice'].includes(c.key)).map((c) => {
        const st = (store.funnelState || {})[c.id] || {};
        return `${c.id}:${c.key} mine=${iso(st.lastMineAt)} client=${iso(st.lastClientAt)} statusAt=${iso(c.statusAt)} stageAt=${iso(stageAt[c.id])} changed=${iso(c.changedAt)}`;
      });
      log('wait-cards ' + rows.length + '\n' + rows.join('\n'));
    } catch (e) { log('diag', e.message); }
    status.lastOkAt = Date.now();
    status.lastError = '';
    log(`cycle ok: cards ${list.length}, read ${read}, moved ${status.moved}` + (store.funnelTickErr ? ` · tick error ${store.funnelTickErr}` : '') + (store.funnelLastPutErr ? ` · put error ${store.funnelLastPutErr}` : ''));
  } catch (e) {
    status.lastError = e.message;
    log('cycle error:', e.message);
    if (!store.lastErrorSentAt || Date.now() - store.lastErrorSentAt > 6 * 3600 * 1000) {
      store.lastErrorSentAt = Date.now(); persist();
      try { await tgSend(`⚠️ J.A.R.V.I.S (сервер воронки): ${e.message}`); } catch (_) { /* ignore */ }
    }
  } finally { cycling = false; }
}


// ---------- Робочий час (10:00–20:00 Київ) ----------
const WORK_FROM = 10, WORK_TO = 20;
function kyivParts(ts) {
  const f = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Kyiv', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short' });
  const o = {}; for (const p of f.formatToParts(new Date(ts))) o[p.type] = p.value;
  const wd = new Date(ts).toLocaleDateString('en-US', { timeZone: 'Europe/Kyiv', weekday: 'short' });
  return { day: `${o.year}-${o.month}-${o.day}`, h: Number(o.hour) % 24, m: Number(o.minute), wd };
}
// Коли відлік відповіді реально почався: повідомлення вночі рахуємо з 10:00.
function workStart(ts) {
  const k = kyivParts(ts);
  if (k.h >= WORK_FROM && k.h < WORK_TO) return ts;
  const minsToTen = ((WORK_FROM - k.h + 24) % 24) * 60 - k.m;
  return ts + minsToTen * 60000;
}
// Найближчі 9:00 за Києвом: до ранкового списку о 9:30.
function nextMorning(now = Date.now()) { const k = kyivParts(now); return now + (((9 - k.h + 24) % 24) || 24) * 3600000 - k.m * 60000; }
const isAwake = () => { const k = kyivParts(Date.now()); return k.h >= 9 && k.h < 21; };
const isWorkNow = () => { const k = kyivParts(Date.now()); return k.h >= WORK_FROM && k.h < WORK_TO; };

// ---------- Імена менеджерів ----------
let usersMap = null, usersAt = 0;
async function managerName(id) {
  if (!id) return 'бот / без автора';
  if (!usersMap || Date.now() - usersAt > 12 * 3600 * 1000) {
    usersMap = {}; usersAt = Date.now();
    try {
      const d = await internalGet('/users?limit=200');
      const arr = Array.isArray(d) ? d : (d && (d.data || (d.data && d.data.data))) || [];
      for (const u of arr) usersMap[String(u.id)] = (u.full_name || [u.first_name, u.last_name].filter(Boolean).join(' ') || u.name || u.email || '').trim();
    } catch (e) { log('users', e.message); }
  }
  return usersMap[String(id)] || `менеджер #${id}`;
}

// ---------- Швидкість відповіді ----------
// Для кожної «першої репліки клієнта» після нашої відповіді — скільки хвилин до наступної відповіді менеджера.
function recordResponses(cardId, msgs) {
  const log2 = store.respLog || (store.respLog = {});
  let waitFrom = null;
  for (const m of msgs) {
    if (m.mine === false) { if (waitFrom == null) waitFrom = m.at; continue; }
    if (m.mine === true && waitFrom != null) {
      if (m.sender) {   // відповіді бота не рахуємо
        const key = `${cardId}:${waitFrom}`;
        if (!log2[key]) log2[key] = { at: waitFrom, mins: Math.max(0, Math.round((m.at - workStart(waitFrom)) / 60000)), sender: m.sender };
      }
      waitFrom = null;
    }
  }
  const cut = Date.now() - 60 * 86400000;
  for (const [k, v] of Object.entries(log2)) if (v.at < cut) delete log2[k];
  persist();
}

// Відповідь з телефона: разом зі сповіщенням про клієнта, що чекає, приходить готова чернетка.
const SUB_URL = `https://${SUB}.keycrm.app`;
async function phoneAlert(card, msgs, head, variant = 0) {
  if (!DR.status.on || ENV.PHONE_DRAFTS === 'off') return tgSend(head, null, true);
  let body = '';
  try {
    const [kind, d] = await Promise.all([DR.classify(msgs), DR.makeDraft(card, msgs, { variant })]);
    DR.remember(card.id, d.text, 'phone', kind);
    const warn = d.issues.length ? `\n⚠️ <i>${esc(d.issues.map((x) => x.msg).join('; '))}</i>` : '';
    body = `\n\n✍️ <b>Чернетка</b> (${esc(kind)}). Натисни, щоб скопіювати:\n<code>${esc(d.text)}</code>${warn}`;
  } catch (e) { DR.status.lastError = e.message; log('draft', e.message); body = `\n\n<i>Чернетку не вдалося зробити: ${esc(e.message)}</i>`; }
  return tgSend(head + body, null, true, { reply_markup: { inline_keyboard: [[
    { text: '🔄 Інший варіант', callback_data: `rd:${card.id}` },
    { text: '💬 Відкрити KeyCRM', url: SUB_URL }
  ]] } });
}

const SPEED_LIMIT_MIN = Math.max(5, Number(ENV.SPEED_ALERT_MINUTES) || 15);
let fastBusy = false;
async function fastCheck() {
  if (fastBusy || cycling || !isWorkNow()) return;
  fastBusy = true;
  try {
    const cards = await F.syncFunnel(false);
    const st = store.funnelState || {};
    const alerted = store.speedAlerted || (store.speedAlerted = {});
    for (const c of Object.values(cards)) {
      const s0 = st[c.id] || {};
      const fresh = c.createdAt && Date.now() - c.createdAt < 3 * 3600000 && !s0.lastMineAt;
      const waiting = (s0.lastClientAt || 0) > (s0.lastMineAt || 0);
      if (!fresh && !waiting) continue;
      let msgs = [];
      try { msgs = normMsgs(await internalGet(`/conversations/messages/by_lead/${c.id}`)); } catch (e) { continue; }
      if (!msgs.length) continue;
      OPS.noteMessages(msgs);
      DR.measure(c.id, msgs);
      await F.onHistory({ cardId: c.id, messages: msgs });
      recordResponses(c.id, msgs);
      try { await trackPromises(c, msgs); } catch (e) { log('promises', c.id, e.message); }
      const last = msgs[msgs.length - 1];
      if (last.mine !== false) continue;
      const now0 = (store.funnelState || {})[c.id] || {};
      if (now0.outcome && !F.NEEDS_REPLY.includes(now0.outcome.kind)) continue;   // «дякую» чи «подумаю»: відповідати нема на що
      if ((now0.handledAt || 0) >= last.at) continue;
      // Перша репліка клієнта в поточному «очікуванні».
      let i = msgs.length - 1; while (i > 0 && msgs[i - 1].mine === false) i--;
      const first = msgs[i];
      if (Date.now() - first.at > 48 * 3600000) continue;          // давні — не сповіщаємо
      const waited = Math.round((Date.now() - workStart(first.at)) / 60000);
      if (waited < SPEED_LIMIT_MIN || alerted[c.id] === first.at) continue;
      alerted[c.id] = first.at; persist();
      const quote = (last.text || (last.img ? '[фото]' : '')).replace(/\s+/g, ' ').slice(0, 120);
      try { await phoneAlert(c, msgs, `⏱ <b>${esc(nm(c))}</b> чекає відповіді ${waited} хв${quote ? `:\n«${esc(quote)}»` : ''}`); } catch (e) { log('tg', e.message); }
      await sleep(300);
    }
  } catch (e) { log('fast', e.message); } finally { fastBusy = false; }
}

// ---------- Тексти нагадувань A/B ----------
function itemOf(card) {
  const names = (card.products || []).map((p) => String(p.name || '').toLowerCase()).join(' ');
  // «Індивідуальний Принт Monoclo» один товар на худі й футболку: розрізняємо за ціною.
  const prices = (card.products || []).map((p) => Number(p.price) || 0);
  if (/футболк/.test(names) || prices.some((x) => x === 1450 || x === 999)) return { acc: 'вашу футболку', inst: 'футболкою', total: 1450 };
  if (/постер/.test(names)) return { acc: 'ваш постер', inst: 'постером', total: 0 };
  return { acc: 'ваше худі', inst: 'худі', total: 2450 };
}
function abText(variant, card) {
  const it = itemOf(card);
  const total = card.total || it.total;
  if (variant === 'B') {
    const part = total ? `Оплатити можна частинами monobank, наприклад ${Math.round(total / 10)} грн на місяць, 10 платежів без переплати. ` : '';
    return `Добрий день! Ще думаєте над ${it.inst} зі своїм принтом? ${part}А ось відгуки тих, хто вже замовив свій принт: https://monoclo.com.ua/pages/reviews. Запустимо ескіз?`;
  }
  return `Добрий день! Нагадаю про ${it.acc} 🖤 Дизайнер може взятися за ескіз уже сьогодні: передоплата 300 грн, і якщо ескіз не сподобається, я поверну її. Починаємо?`;
}

// Картки, що вже стоять у «Нагадуванні» після ціни без тесту: роздаємо варіанти по черзі.
async function abBackfill() {
  const st = store.funnelState || {};
  let next = store.abNext || 'A';
  let n = 0;
  for (const c of Object.values(store.funnelCards || {})) {
    const s0 = st[c.id];
    if (!c.inNew || c.key !== 'remind' || !s0 || s0.prev !== 'price' || s0.abVar || (s0.nudges || 0) > 0) continue;
    await F.setFstate(c.id, { abVar: next, abAt: Date.now() });
    next = next === 'A' ? 'B' : 'A'; n++;
  }
  store.abNext = next; persist();
  return n;
}

// Текст нагадування: після ціни варіант A/B, далі інший варіант; на решті етапів свій короткий текст лише для першого разу.
function remindText(card, st) {
  const n = st.nudges || 0;
  if (st.prev === 'price' || (!st.prev && st.abVar)) return n === 0 ? abText(st.abVar || 'A', card) : n === 1 ? abText(st.abVar === 'B' ? 'A' : 'B', card) : '';
  return n === 0 ? W.STAGE_TEXT[st.prev] || '' : '';
}

function reminderDigest(cards) {
  const st = store.funnelState || {};
  const blocks = cards.map((c) => {
    const s0 = st[c.id] || {};
    const text = remindText(c, s0), left = W.windowText(s0, (store.clientChannel || {})[c.clientId], Date.now());
    return `<b>${esc(nm(c))}</b>${s0.abVar ? ` · варіант ${s0.abVar}` : ''}${left ? `\n${left}` : ''}${text ? `\n<code>${esc(text)}</code>` : ''}`;
  });
  // Telegram приймає до 4000 символів: зайві картки будуть у ранковому списку.
  const shown = []; let size = 0;
  for (const b of blocks) { if (size + b.length > 3500) break; shown.push(b); size += b.length + 2; }
  const rest = blocks.length - shown.length;
  return `⏰ <b>Нагадати сьогодні</b> (мовчать після нашої відповіді). Текст натисніть, щоб скопіювати:\n\n${shown.join('\n\n')}${rest ? `\n\n… і ще ${rest}, вони будуть у ранковому списку` : ''}`;
}

// ---------- Тижневий звіт ----------
function median(a) { if (!a.length) return null; const s = a.slice().sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); }
async function weeklyReport() {
  const WEEK = 7 * 86400000, since = Date.now() - WEEK;
  const cards = Object.values(store.funnelCards || {});
  const closed = ((store.funnelClosed || {}).cards || []);
  const all = [...cards, ...closed.filter((x) => !cards.some((c) => c.id === x.id))];
  const st = store.funnelState || {};
  const lines = ['📊 <b>Тиждень у воронці «Свій принт»</b>'];
  const fresh = all.filter((c) => c.createdAt >= since);
  lines.push(`Нових звернень: <b>${fresh.length}</b>`);
  // Переходи за тиждень.
  const logw = (store.funnelLog || []).filter((e) => e.at >= since);
  const reached = (k) => new Set(logw.filter((e) => e.to === k).map((e) => e.id)).size;
  lines.push(`Дійшли до ціни: ${reached('price')} · до ескізу: ${reached('sketch')} · до рахунку: ${reached('invoice')} · оплачено: ${reached('paid')}`);
  const lost = {}; for (const e of logw) if (F.STAGE[e.to] && F.STAGE[e.to].lost) lost[e.to] = (lost[e.to] || 0) + 1;
  if (Object.keys(lost).length) lines.push('Втрачено: ' + Object.entries(lost).map(([k, n]) => `${F.STAGE[k].label} ${n}`).join(' · '));
  // Причини з чатів.
  const rs = {}; const quotes = [];
  for (const s0 of Object.values(st)) if (s0 && s0.reason && (s0.reasonAt || 0) >= since) { rs[s0.reason] = (rs[s0.reason] || 0) + 1; if (s0.reasonQuote && quotes.length < 4) quotes.push(s0.reasonQuote.slice(0, 60)); }
  if (Object.keys(rs).length) lines.push('Причини: ' + Object.entries(rs).map(([k, n]) => `${F.REASON_LABEL[k] || k} ${n}`).join(' · ') + (quotes.length ? `\n<i>${quotes.map((q) => `«${esc(q)}»`).join(' ')}</i>` : ''));
  // Гроші в роботі.
  const open = cards.filter((c) => c.inNew && F.OPEN_KEYS.includes(c.key));
  const sum = (l) => Math.round(l.reduce((a, c) => a + (c.total || 0), 0)).toLocaleString('uk-UA');
  const hot = open.filter((c) => ['sketch', 'sketch_sent', 'invoice'].includes(c.key));
  lines.push(`Карток у роботі: ${open.length} · сума в них ${sum(open)} грн · гарячі ${hot.length} (${sum(hot)} грн)`);
  // Завислі.
  const stuck = open.filter((c) => { const s0 = st[c.id] || {}; return (c.key === 'remind' && (s0.nudges || 0) >= 3) || (['sketch', 'sketch_sent', 'invoice'].includes(c.key) && Date.now() - (s0.lastMineAt || c.changedAt || 0) > 3 * 86400000); });
  if (stuck.length) lines.push(`Завислі: ${esc(shortList(stuck.map(nm), 8))}`);
  // Швидкість відповіді.
  const resp = Object.values(store.respLog || {}).filter((r) => r.at >= since);
  if (resp.length) {
    const by = {};
    for (const r of resp) (by[r.sender] = by[r.sender] || []).push(r.mins);
    const rows = [];
    for (const [id, arr] of Object.entries(by).sort((a, b) => b[1].length - a[1].length)) {
      const within = Math.round(100 * arr.filter((x) => x <= SPEED_LIMIT_MIN).length / arr.length);
      rows.push(`${esc(await managerName(id))}: медіана ${median(arr)} хв, до ${SPEED_LIMIT_MIN} хв ${within}% (${arr.length})`);
    }
    lines.push('⏱ Перша відповідь (робочий час):\n' + rows.join('\n'));
  }
  // A/B нагадувань.
  const ab = { A: [0, 0], B: [0, 0] };
  for (const s0 of Object.values(st)) if (s0 && s0.abVar && ab[s0.abVar]) { ab[s0.abVar][0]++; if (s0.abWon) ab[s0.abVar][1]++; }
  if (ab.A[0] + ab.B[0]) {
    const pct = (x) => (x[0] ? Math.round(100 * x[1] / x[0]) : 0);
    lines.push(`🧪 Нагадування після ціни: A «ескіз сьогодні» ${ab.A[1]}/${ab.A[0]} (${pct(ab.A)}%) · B «частини + відгуки» ${ab.B[1]}/${ab.B[0]} (${pct(ab.B)}%)` + (ab.A[0] >= 15 && ab.B[0] >= 15 ? `\nПереможець поки: ${pct(ab.A) >= pct(ab.B) ? 'A' : 'B'}` : '\nДля висновку треба хоча б по 15 карток на варіант.'));
  }
  const dr = DR.report(7);
  if (dr) lines.push(dr);
  const pending = Object.values(store.scriptRules || {});
  if (pending.length) lines.push(`📌 Нові правила, ще не перенесені в скрипт (${pending.length}):\n` + pending.slice(0, 8).map((r) => '• ' + esc(r.text)).join('\n'));
  return lines.join('\n\n');
}
async function maybeWeekly() {
  const k = kyivParts(Date.now());
  const want = (ENV.WEEKLY_TIME || '10:00').trim();
  const hm = `${String(k.h).padStart(2, '0')}:${String(k.m).padStart(2, '0')}`;
  if (k.wd !== 'Mon') return;
  if (store.weeklyDay === k.day || hm < want) return;
  store.weeklyDay = k.day; persist();
  try { await tgSend(await weeklyReport(), null, true); } catch (e) { log('weekly', e.message); }
}

// ---------- Ранковий звіт воронки ----------
function kyivHM() {
  const s = new Date().toLocaleTimeString('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', hour12: false });
  const day = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' });
  return { hm: s, day };
}
async function maybeBrief() {
  const want = (ENV.BRIEF_TIME || '09:30').trim();
  const { hm, day } = kyivHM();
  if (store.briefDay === day || hm < want) return;
  store.briefDay = day; persist();
  try {
    const lists = W.render(W.collect({ cards: Object.values(store.funnelCards || {}), state: store.funnelState || {}, now: Date.now(), channels: store.clientChannel || {} }),
      { now: Date.now(), nm, textFor: remindText, stageLabel: (k) => (F.STAGE[k] ? F.STAGE[k].label : k) });
    for (const m of lists) await tgSend(m.text, null, true, { reply_markup: { inline_keyboard: m.keyboard } });
    const off = OPS_FEATURES(ENV);
    const offText = off.length ? `⚙️ <b>Вимкнено:</b>\n${off.map((f) => `• ${esc(f.name)} (немає ${f.vars.join(', ')})`).join('\n')}` : '';
    const stats = await F.funnelStatsText().catch(() => '');
    const prom = await promisesBrief().catch(() => '');
    const body = [lists.length ? '' : '🎯 <b>Воронка Monoclo</b>\nУсі картки на своїх місцях.', prom, offText].filter(Boolean).join('\n\n');
    if (body || stats) await tgSend(`${body}${stats ? `\n\n<i>${esc(stats)}</i>` : ''}`, null, true);
  } catch (e) { log('brief', e.message); }
}

// ---------- Кнопки в Telegram ----------
let tgOffset = store.tgOffset || 0;
async function pollTelegram() {
  if (!TG) return;
  for (;;) {
    try {
      const res = await fetch(`${TG}/getUpdates?timeout=50&offset=${tgOffset}&allowed_updates=${encodeURIComponent('["callback_query"]')}`);
      const d = await res.json();
      for (const u of (d.result || [])) {
        tgOffset = u.update_id + 1; store.tgOffset = tgOffset; persist();
        const q = u.callback_query;
        if (!q || String(q.message && q.message.chat && q.message.chat.id) !== TG_CHAT) continue;
        const [act, cardId, key] = String(q.data || '').split(':');
        let note = '';
        try {
          if (act === 'pd' || act === 'pz') {
            const p = (store.promises || {})[`${cardId}:${key}`];
            if (!p) note = 'Обіцянку вже прибрано';
            else if (act === 'pd') { p.done = 'manual'; p.doneAt = Date.now(); note = `Виконано: ${p.name}`; }
            else { p.due = PR.addDays(PR.kyivDay(Date.now()), 1); note = `Перенесено на ${PR.fmtDay(p.due)}: ${p.name}`; }
            persist();
          } else if (act === 's') {
            const r = await F.setStageManual({ cardId: Number(cardId), key });
            note = `Готово: «${F.STAGE[key].label}»`;
            log('tg set', cardId, key, r && r.card && r.card.key);
          } else if (act === 'eu') {
            note = await EC.undo(cardId);
          } else if (act === 'u') {
            note = await OPS.undoStage(cardId, key);
          } else if (act === 'rd') {
            const card = (store.funnelCards || {})[cardId];
            if (!card) note = 'Картки вже немає у воронці';
            else {
              const msgs = normMsgs(await internalGet(`/conversations/messages/by_lead/${cardId}`));
              await phoneAlert(card, msgs, `🔄 <b>${esc(nm(card))}</b>: інший варіант`, 1);
              note = 'Надіслав інший варіант';
            }
          } else if (act === 'x') {
            await F.dismissSuggest(Number(cardId));
            note = 'Лишив як є, більше про це не питатиму';
          } else if (act === 'wd' || act === 'wz' || act === 'wc') {
            const card = (store.funnelCards || {})[cardId];
            if (!card) note = 'Картки вже немає у воронці';
            else if (act === 'wd') { await F.setFstate(Number(cardId), { handledAt: Date.now() }); note = `Прибрав зі списку: ${nm(card)}`; }
            else if (act === 'wz') { await F.setFstate(Number(cardId), { snoozeUntil: nextMorning() }); note = `Нагадаю завтра: ${nm(card)}`; }
            else {
              const s0 = (store.funnelState || {})[cardId] || {};
              const to = F.lossFor(s0.prev || card.key, s0.reason);
              await F.setStageManual({ cardId: Number(cardId), key: to });
              note = `Закрив «${nm(card)}»: ${F.STAGE[to].label}`;
            }
          }
        } catch (e) { note = 'Помилка: ' + e.message; }
        try {
          await tgCall('answerCallbackQuery', { callback_query_id: q.id, text: note.slice(0, 190) });
          if (act !== 'rd' && !note.startsWith('Помилка')) {
            await tgCall('editMessageReplyMarkup', { chat_id: TG_CHAT, message_id: q.message.message_id, reply_markup: { inline_keyboard: W.dropRow(((q.message || {}).reply_markup || {}).inline_keyboard, q.data) } });
            await tgCall('sendMessage', { chat_id: TG_CHAT, text: note, reply_to_message_id: q.message.message_id });
          }
        } catch (_) { /* ignore */ }
      }
    } catch (e) { log('tg poll', e.message); await sleep(5000); }
  }
}

// ---------- HTTP ----------
// GET /          — стан сервера (для Railway і самоперевірки).
// GET /script    — скрипт відповідей (єдине джерело правил) для розширення. Потрібен JARVIS_TOKEN.
// POST /drafts   — розширення повідомляє чернетку {cardId, text, kind?}: сервер звірить її з відправленим.
// POST /rules    — нове правило з розширення {text}: потрапляє в промпт одразу і в тижневий звіт «перенести в скрипт».
// POST /ad-clients — n8n: {clients:[id…]} → хто з них бачив рекламне автопривітання (Директ з реклами).
const TOKEN = (ENV.JARVIS_TOKEN || '').trim();
function authed(req) {
  const h = String(req.headers['x-jarvis-token'] || req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  return TOKEN && h.length === TOKEN.length && require('crypto').timingSafeEqual(Buffer.from(h), Buffer.from(TOKEN));
}
function readBody(req) {
  return new Promise((ok, bad) => {
    let b = ''; req.on('data', (c) => { b += c; if (b.length > 200000) { bad(new Error('too big')); req.destroy(); } });
    req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { bad(e); } });
  });
}
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, x-jarvis-token, authorization', 'access-control-allow-methods': 'GET, POST, OPTIONS' };
function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, Object.assign({ 'content-type': type }, CORS));
  res.end(typeof body === 'string' ? body : JSON.stringify(body, null, 2));
}
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (req.method === 'OPTIONS') return send(res, 204, '');
    if (url.pathname === '/script') {
      if (!authed(req)) return send(res, 401, { error: 'token' });
      return send(res, 200, DR.rules(), 'text/markdown; charset=utf-8');
    }
    if (url.pathname === '/drafts' && req.method === 'POST') {
      if (!authed(req)) return send(res, 401, { error: 'token' });
      const b = await readBody(req);
      if (!b.cardId || !b.text) return send(res, 400, { error: 'cardId, text' });
      DR.remember(String(b.cardId), b.text, 'ext', b.kind || null);
      return send(res, 200, { ok: true });
    }
    if (url.pathname === '/edits' && req.method === 'POST') {
      if (!authed(req)) return send(res, 401, { error: 'token' });
      const b = await readBody(req);
      if (!b.sent) return send(res, 400, { error: 'sent' });
      return send(res, 200, { ok: true, ratio: DR.recordEdit(b) });
    }
    if (url.pathname === '/ad-clients' && req.method === 'POST') {
      if (!authed(req)) return send(res, 401, { error: 'token' });
      const b = await readBody(req);
      if (!Array.isArray(b.clients)) return send(res, 400, { error: 'clients' });
      return send(res, 200, await AC.check(b.clients.slice(0, 5000)));
    }
    if (url.pathname === '/rules' && req.method === 'POST') {
      if (!authed(req)) return send(res, 401, { error: 'token' });
      const b = await readBody(req);
      const text = String(b.text || '').trim().slice(0, 600);
      if (!text) return send(res, 400, { error: 'text' });
      const r = store.scriptRules || (store.scriptRules = {});
      r[Date.now()] = { text, at: Date.now() }; persist();
      return send(res, 200, { ok: true, pending: Object.keys(r).length });
    }
    const body = {
      ok: !status.lastError && !Object.keys(OPS.health.problems).length,
      startedAt: new Date(status.startedAt).toISOString(),
      lastCycleAt: status.lastCycleAt ? new Date(status.lastCycleAt).toISOString() : null,
      lastOkAt: status.lastOkAt ? new Date(status.lastOkAt).toISOString() : null,
      lastError: status.lastError || null,
      cards: status.cards, historyRead: status.read, movedToRemind: status.moved, cycleMinutes: CYCLE_MIN,
      tickError: store.funnelTickErr || null, putError: store.funnelLastPutErr || null,
      promisesOpen: Object.values(store.promises || {}).filter((p) => !p.done).length,
      health: OPS.health,
      drafts: Object.assign({}, DR.status, { pendingRules: Object.keys(store.scriptRules || {}).length }),
      antiNoPickup: NP.status,
      autoCards: NC.status,
      emptyChats: EC.status,
      adClients: AC.status
    };
    // Сторінка відкрита всім, хто знає адресу: без токена лише стан, без імен клієнтів і деталей.
    if (!authed(req)) return send(res, 200, { ok: body.ok, startedAt: body.startedAt, lastCycleAt: body.lastCycleAt, lastOkAt: body.lastOkAt, cards: body.cards, historyRead: body.historyRead, cycleMinutes: body.cycleMinutes, off: OPS_FEATURES(ENV).map((f) => f.name) });
    return send(res, 200, body);
  } catch (e) { return send(res, 500, { error: e.message }); }
}).listen(Number(ENV.PORT) || 3000, () => log('http on', Number(ENV.PORT) || 3000));

// ---------- Старт ----------
// Railway зупиняє старий контейнер через SIGTERM під час деплою: зберігаємо стан і виходимо з кодом 0,
// інакше npm пише «command failed» і Railway шле лист «Deployment crashed».
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { try { fs.writeFileSync(STATE_FILE, JSON.stringify(store)); } catch (_) { /* ignore */ } process.exit(0); });
(async () => {
  const missing = ['KEYCRM_API_KEY', 'KEYCRM_USER', 'KEYCRM_PASS'].filter((k) => !ENV[k]);
  if (missing.length) log('УВАГА: не задано', missing.join(', '));
  if (!TG || !TG_CHAT) log('УВАГА: Telegram не налаштовано, сповіщень не буде');
  pollTelegram();
  await cycle();
  if (!store.abBackfillDone) {
    const n = await abBackfill().catch(() => 0);
    store.abBackfillDone = true; persist();
    const list = Object.values(store.funnelCards || {}).filter((c) => c.inNew && c.key === 'remind' && ((store.funnelState || {})[c.id] || {}).abVar && !((store.funnelState || {})[c.id] || {}).nudges);
    if (n && list.length) { try { await tgSend(reminderDigest(list), null, true); } catch (e) { log('tg', e.message); } }
  }
  setInterval(cycle, CYCLE_MIN * 60000);
  setInterval(fastCheck, 3 * 60000);
  setInterval(maybeBrief, 60000);
  setInterval(maybeWeekly, 60000);
  setInterval(maybePromiseAlert, 60000);
  setTimeout(() => OPS.runHealth(), 2 * 60000);
  setInterval(() => OPS.runHealth(), 60 * 60000);
})();
