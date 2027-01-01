// Піднімає справжній funnel.js зі сховищем у пам'яті. Підміняємо лише мережу KeyCRM.
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm');
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const STATUSES = ['Новий', 'Консультація / бриф', 'Ціна названа', 'Ескіз у роботі', 'Ескіз надіслано', 'Виставлено рахунок', 'Нагадування', 'Оплачено', 'Зник після ціни', 'Зник після ескізу', 'Розмір', 'Дорого', 'Інше'].map((title, i) => ({ id: 100 + i, title }));
const idOf = (t) => STATUSES.find((s) => s.title === t).id;
module.exports = function loadFunnel({ cards = [], state = {}, store: extra = {} } = {}) {
  const store = Object.assign({ funnelState: clone(state), funnelCreatesOrder: false }, extra);
  const puts = [];
  const chrome = {
    storage: { local: {
      async get(keys) { const o = {}; for (const k of [].concat(keys)) if (store[k] !== undefined) o[k] = clone(store[k]); return o; },
      async set(o) { Object.assign(store, clone(o)); }, async remove(k) { for (const x of [].concat(k)) delete store[x]; }
    } },
    alarms: { onAlarm: { addListener() {} } }, tabs: { async query() { return []; } }
  };
  const kcTime = (v) => (v ? new Date(String(v).replace(' ', 'T') + 'Z').getTime() : 0);
  async function keycrm(p, { method = 'GET', body } = {}) {
    if (method === 'PUT') { const id = Number(p.split('/').pop()); puts.push({ id, body }); const c = cards.find((x) => x.id === id); if (c && body.status_id) c.status_id = body.status_id; return {}; }
    if (/^\/pipelines\/\d+\/statuses/.test(p)) return { data: STATUSES };
    if (/^\/pipelines\/cards/.test(p)) {
      const u = new URL(p, 'http://x'), page = Number(u.searchParams.get('page') || 1);
      const ids = (u.searchParams.get('filter[status_id]') || '').split(',').map(Number);
      return { data: cards.filter((c) => ids.includes(c.status_id)).slice((page - 1) * 50, page * 50) };
    }
    if (/^\/pipelines/.test(p)) return { data: [{ id: 1, title: 'Monoclo · Свій принт' }] };
    return { data: [] };
  }
  const box = { chrome, keycrm, kcTime, keycrmOffer: async () => null, getKeycrmKey: async () => 'k', tgSend: async () => 0, esc: String, shortList: (a) => a.join(', '), HANDLERS: {}, designerBrief: async () => ({}), buildBriefing: async () => '', generate: async () => ({}), SERVER_MODE: true, console, Date, setTimeout, clearTimeout, URL, Intl };
  vm.createContext(box);
  const src = fs.readFileSync(path.join(__dirname, '..', 'funnel.js'), 'utf8');
  vm.runInContext(`${src}\n;globalThis.__T = (code) => eval(code);`, box, { filename: 'funnel.js' });
  return { get: (name) => box.__T(`typeof ${name} === 'undefined' ? undefined : ${name}`), store, puts, cards, idOf };
};
module.exports.stamp = (ts) => new Date(ts).toISOString().slice(0, 19).replace('T', ' ');
