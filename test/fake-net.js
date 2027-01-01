// Підміна мережі для перевірки всього сервера: KeyCRM і Telegram у пам'яті. Запити назовні неможливі.
'use strict';
const fs = require('fs');
const S = JSON.parse(fs.readFileSync(process.env.FAKE_DATA, 'utf8'));
const out = (o) => fs.appendFileSync(process.env.FAKE_OUT, JSON.stringify(o) + '\n');
const json = (d, status = 200) => ({ ok: status < 400, status, json: async () => d });
let pressed = false;
global.fetch = async (url, o = {}) => {
  const u = new URL(url), p = u.pathname, body = o.body ? JSON.parse(o.body) : null;
  if (u.host === 'api.telegram.org') {
    if (p.endsWith('/getUpdates')) {
      const press = fs.existsSync(process.env.FAKE_PRESS) && !pressed;
      if (press) { pressed = true; return json({ ok: true, result: [JSON.parse(fs.readFileSync(process.env.FAKE_PRESS, 'utf8'))] }); }
      await new Promise((r) => setTimeout(r, 100)); return json({ ok: true, result: [] });
    }
    out({ tg: p.split('/').pop(), body }); return json({ ok: true, result: {} });
  }
  if (u.host === 'openapi.keycrm.app') {
    if (o.method === 'PUT') { out({ put: p, body }); const c = S.cards.find((x) => p.endsWith('/' + x.id)); if (c && body.status_id) c.status_id = body.status_id; return json({}); }
    if (/statuses/.test(p)) return json({ data: S.statuses });
    if (/cards$/.test(p)) { const ids = (u.searchParams.get('filter[status_id]') || '').split(',').map(Number); return json({ data: S.cards.filter((c) => ids.includes(c.status_id)) }); }
    if (/pipelines$/.test(p)) return json({ data: [{ id: 1, title: 'Monoclo · Свій принт' }] });
    return json({ data: [] });
  }
  if (u.host.endsWith('.api.keycrm.app')) {
    if (/auth/.test(p)) return json({ access_token: 'a', refresh_token: 'b' });
    if (/channels/.test(p)) return json([{ id: 6, name: 'Instagram | MonoClo' }]);
    const m = p.match(/by_lead\/(\d+)/); if (m) return json({ data: S.messages[m[1]] || [] });
    return json({ data: [] });
  }
  throw new Error('заборонений запит: ' + url);
};
