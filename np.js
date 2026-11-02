// J.A.R.V.I.S · антиневикуп.
// Раз на 2 години (09:00–20:00) звіряє ТТН свіжих замовлень Monoclo з Новою Поштою:
// • посилка на відділенні 3-й і 5-й день → у Telegram готовий текст нагадування клієнту;
// • відмова від посилки → сповіщення і позначка «ризиковий» (за телефоном);
// • нове замовлення від «ризикового» → попередження, щоб умови оплати погодити самому.
'use strict';

const DAY = 86400000;
const ARRIVED = new Set([7, 8]);            // прибув у відділення / поштомат
const RECEIVED = new Set([9, 10, 11, 106]); // отримано
const REFUSED = new Set([102, 103, 108]);   // відмова одержувача

module.exports = function makeNp(ctx) {
  const { store, persist, keycrm, kcTime, tgSend, esc, log } = ctx;
  const ENV = process.env;
  const KEY = (ENV.NP_API_KEY || '').trim();
  const SOURCE_RE = new RegExp(ENV.MONOCLO_SOURCE_RE || 'mono', 'i');
  const status = { on: !!KEY, lastRunAt: null, lastError: null, orders: 0, tracked: 0, waiting: 0, sourceNote: null };

  const pick = (...v) => v.find((x) => x !== undefined && x !== null && x !== '');
  const listOf = (d) => (Array.isArray(d) ? d : Array.isArray(d && d.data) ? d.data : []);
  const digits = (p) => String(p || '').replace(/\D/g, '').slice(-9);
  const kcStamp = (ts) => new Date(ts).toISOString().slice(0, 19).replace('T', ' ');

  async function monocloSources() {
    const mem = store.npSources;
    if (mem && Date.now() - mem.at < 12 * 3600000) return new Set(mem.ids);
    const rows = listOf(await keycrm('/order/source?limit=50'));
    const ids = rows.filter((s) => SOURCE_RE.test(`${s.name || ''} ${s.alias || ''}`)).map((s) => String(s.id));
    status.sourceNote = ids.length ? null : `джерел з «${SOURCE_RE.source}» у назві немає, перевіряю всі замовлення`;
    store.npSources = { at: Date.now(), ids }; persist();
    return new Set(ids);
  }

  async function recentOrders(days = 21) {
    const from = kcStamp(Date.now() - days * DAY), to = kcStamp(Date.now() + DAY);
    const out = [];
    for (let page = 1; page <= 6; page++) {
      let d;
      try { d = await keycrm(`/order?include=shipping,buyer&limit=50&page=${page}&filter[created_between]=${encodeURIComponent(`${from},${to}`)}`); }
      catch (e) { if (page === 1) d = await keycrm(`/order?include=shipping,buyer&limit=50&page=${page}&sort=-id`); else break; }
      const rows = listOf(d);
      out.push(...rows);
      if (rows.length < 50) break;
    }
    return out;
  }

  async function npStatuses(docs) {
    const res = [];
    for (let i = 0; i < docs.length; i += 100) {
      const r = await fetch('https://api.novaposhta.ua/v2.0/json/', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ apiKey: KEY, modelName: 'TrackingDocument', calledMethod: 'getStatusDocuments', methodProperties: { Documents: docs.slice(i, i + 100).map((d) => ({ DocumentNumber: d.ttn, Phone: d.phone })) } })
      });
      const j = await r.json().catch(() => null);
      if (!j || j.success === false) throw new Error((j && j.errors && j.errors.join('; ')) || `НП ${r.status}`);
      res.push(...(j.data || []));
      await new Promise((ok) => setTimeout(ok, 500));
    }
    return res;
  }

  const npDate = (s) => { const t = kcTime(String(s || '').replace(/^(\d{2})\.(\d{2})\.(\d{4})/, '$3-$2-$1')); return t || 0; };
  const fmtDay = (ts) => new Date(ts).toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv', day: 'numeric', month: 'long' });

  function clientText(day, freeUntil) {
    const until = freeUntil ? `Безкоштовно вона зберігається до ${fmtDay(freeUntil)}, тож краще забрати її найближчими днями.` : 'Краще забрати її найближчими днями, поки діє безкоштовне зберігання.';
    if (day < 5) return `Добрий день! Ваша посилка Monoclo вже чекає у відділенні Нової Пошти. ${until} ${freeUntil ? 'Встигнете забрати до цього часу?' : 'Коли зручно забрати?'}`;
    return `Добрий день! Нагадаю про посилку Monoclo у відділенні Нової Пошти 🖤 ${until} Якщо щось змінилося, напишіть мені, і я підкажу, як бути. Заберете найближчим часом?`;
  }

  async function run() {
    if (!KEY) return;
    const k = ctx.kyivParts(Date.now());
    if (k.h < 9 || k.h >= 20) return;
    if (store.npRunAt && Date.now() - store.npRunAt < 2 * 3600000) return;
    store.npRunAt = Date.now(); persist();
    status.lastRunAt = Date.now();
    try {
      const sources = await monocloSources();
      const orders = (await recentOrders()).filter((o) => !sources.size || sources.has(String(o.source_id)));
      status.orders = orders.length;
      const risky = store.npRisky || (store.npRisky = {});
      const seen = store.npOrdersSeen || (store.npOrdersSeen = {});
      const first = !Object.keys(seen).length;
      const warn = [];
      const docs = [];
      for (const o of orders) {
        const sh = o.shipping || {}; const b = o.buyer || {};
        const phone = pick(sh.recipient_phone, b.phone, o.buyer_phone);
        const name = String(pick(sh.recipient_full_name, b.full_name, `замовлення ${o.id}`)).trim();
        if (!seen[o.id]) {
          seen[o.id] = Date.now();
          const r = risky[digits(phone)];
          if (!first && r) warn.push(`⚠️ <b>${esc(name)}</b>: нове замовлення №${o.id}. ${fmtDay(r.at)} була відмова від посилки (№${r.orderId}). Умови оплати краще погодити самому: повна передоплата або передоплата 200 грн.`);
        }
        const ttn = String(pick(sh.tracking_code, sh.ttn, '') || '').replace(/\s/g, '');
        if (/^\d{14}$/.test(ttn)) docs.push({ ttn, phone: digits(phone) ? '380' + digits(phone) : '', orderId: o.id, name });
      }
      for (const [id, t] of Object.entries(seen)) if (Date.now() - t > 45 * DAY) delete seen[id];
      status.tracked = docs.length;
      const st = docs.length ? await npStatuses(docs) : [];
      const track = store.npTrack || (store.npTrack = {});
      const remind = [], refused = [];
      let waiting = 0;
      for (const s of st) {
        const d = docs.find((x) => x.ttn === String(s.Number));
        if (!d) continue;
        const code = Number(s.StatusCode);
        const t = track[d.ttn] || (track[d.ttn] = { orderId: d.orderId });
        if (ARRIVED.has(code)) {
          waiting++;
          const arrived = npDate(s.ActualDeliveryDate) || npDate(s.RecipientDateTime) || t.arrivedAt || Date.now();
          t.arrivedAt = arrived;
          const paidFrom = npDate(s.DateFirstDayStorage);
          const freeUntil = paidFrom ? paidFrom - DAY : 0;
          const day = Math.floor((Date.now() - arrived) / DAY);
          const step = day >= 5 ? 5 : day >= 3 ? 3 : 0;
          if (step && !(t.sent || []).includes(step)) {
            t.sent = (t.sent || []).concat(step);
            const cod = Number(s.RedeliverySum || s.AfterpaymentOnGoodsCost || 0);
            remind.push(`<b>${esc(d.name)}</b> · ${day}-й день на відділенні${cod ? ` · післяплата ${cod} грн` : ''}\nТТН ${d.ttn}${s.WarehouseRecipient ? ` · ${esc(s.WarehouseRecipient)}` : ''}\n<code>${esc(clientText(day, freeUntil))}</code>`);
          }
        } else if (REFUSED.has(code) && !t.refused) {
          t.refused = Date.now();
          if (d.phone) risky[digits(d.phone)] = { at: Date.now(), orderId: d.orderId };
          refused.push(`🚫 <b>${esc(d.name)}</b>: відмова від посилки (замовлення №${d.orderId}, ТТН ${d.ttn}). Позначив як «ризикового»: наступного разу попереджу.`);
        } else if (RECEIVED.has(code)) delete track[d.ttn];
      }
      for (const [ttn, t] of Object.entries(track)) if (!docs.some((d) => d.ttn === ttn)) delete track[ttn];
      for (const [p, r] of Object.entries(risky)) if (Date.now() - r.at > 365 * DAY) delete risky[p];
      status.waiting = waiting; status.lastError = null;
      persist();
      if (remind.length) await tgSend(`📦 <b>Посилки чекають на відділенні</b>. Текст натисни, щоб скопіювати, і надішли клієнту:\n\n${remind.join('\n\n')}`, null, true);
      for (const t of [...refused, ...warn]) await tgSend(t, null, true);
      log(`np: orders ${orders.length}, ttn ${docs.length}, waiting ${waiting}, remind ${remind.length}, refused ${refused.length}`);
    } catch (e) {
      status.lastError = e.message;
      log('np', e.message);
    }
  }

  return { status, run };
};
