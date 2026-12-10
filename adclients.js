// J.A.R.V.I.S · хто з клієнтів прийшов у Директ з реклами.
// Ознака: у переписці клієнта є автопривітання реклами «Раді допомогти з …» (GREETING_RE).
// Юрій (10.12.2026): це привітання бачать лише ті, хто натиснув рекламу.
// n8n («Звіт реклами → таблиця · розширення») щодня надсилає id покупців із замовлень з Директу
// і ділить ці замовлення на рекламні (привітання було до замовлення) та органічні.
//
// POST /ad-clients  {clients:[client_id,…]}  (заголовок x-jarvis-token)
//   → {clients:{"123":{ad:true,at:"ISO першого привітання"}|{ad:false}}, checked:N, pending:M}
// Результат кешується в store.adClients; «ні» перевіряється знову через 3 дні.
// За один виклик читається не більше AD_CLIENTS_MAX переписок (решта — у pending, n8n повторить).
'use strict';

const DAY = 86400000;

module.exports = function makeAdClients(ctx) {
  const { store, persist, internalGet, normMsgs, log } = ctx;
  const ENV = process.env;
  const GREETING_RE = new RegExp(ENV.GREETING_RE || 'раді допомогти з (вашим індивідуальним замовленням|вибором подарунка)', 'i');
  const MAX = Number(ENV.AD_CLIENTS_MAX) || 120;
  const RECHECK = (Number(ENV.AD_CLIENTS_RECHECK_DAYS) || 3) * DAY;
  const status = { lastRunAt: null, checked: 0, pending: 0, cached: 0, error: null };

  async function check(ids) {
    const cache = store.adClients || (store.adClients = {});
    const out = {};
    let n = 0, pending = 0;
    for (const raw of ids) {
      const id = String(raw == null ? '' : raw).replace(/[^0-9]/g, '');
      if (!id || out[id]) continue;
      let c = cache[id];
      const stale = !c || (!c.ad && Date.now() - (c.checked || 0) > RECHECK);
      if (stale) {
        if (n >= MAX) { pending++; if (c) out[id] = { ad: false }; continue; }
        n++;
        try {
          const msgs = normMsgs(await internalGet(`/conversations/messages/by_client/${id}`));
          const g = msgs.find((m) => m.mine !== false && GREETING_RE.test(m.text || ''));
          c = cache[id] = g ? { ad: true, at: g.at, checked: Date.now() } : { ad: false, checked: Date.now() };
        } catch (e) {
          if (e.status === 404) c = cache[id] = { ad: false, checked: Date.now() };
          else { pending++; status.error = e.message; continue; }
        }
      }
      out[id] = c.ad ? { ad: true, at: c.at ? new Date(c.at).toISOString() : null } : { ad: false };
    }
    if (n) persist();
    Object.assign(status, { lastRunAt: new Date().toISOString(), checked: n, pending, cached: Object.keys(cache).length });
    if (n) log('ad-clients: перевірено', n, 'у черзі', pending);
    return { clients: out, checked: n, pending };
  }

  return { check, status };
};
