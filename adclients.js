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
// 10.12: by_client для покупців повертає порожньо/404, тож шукаємо ще й картки воронки клієнта
// (публічний /pipelines/cards?include=contact → contact.client_id) і читаємо їх by_lead, як empty.js.
// Індекс «клієнт → картки» будується частинами (AD_CARDS_PAGES сторінок за виклик), поки він не готовий,
// «ні» не кешується (клієнт лишається в pending).
'use strict';

const DAY = 86400000;

module.exports = function makeAdClients(ctx) {
  const { store, persist, internalGet, normMsgs, log, keycrm, F } = ctx;
  const ENV = process.env;
  const GREETING_RE = new RegExp(ENV.GREETING_RE || 'раді допомогти з (вашим індивідуальним замовленням|вибором подарунка)', 'i');
  const MAX = Number(ENV.AD_CLIENTS_MAX) || 120;
  const RECHECK = (Number(ENV.AD_CLIENTS_RECHECK_DAYS) || 3) * DAY;
  const PAGES = Number(ENV.AD_CARDS_PAGES) || 60;
  const SINCE = ENV.AD_CARDS_SINCE || '2026-08-25 00:00:00';
  const status = { lastRunAt: null, checked: 0, pending: 0, cached: 0, error: null, byClient: { ok: 0, empty: 0, notFound: 0, err: 0 }, byLead: 0, found: 0, idx: null };
  const fmt = (d) => d.toISOString().slice(0, 19).replace('T', ' ');

  // Індекс client_id → id карток воронки (дописується від останньої синхронізації).
  async function syncIdx() {
    const idx = store.adCardIdx || (store.adCardIdx = { map: {}, syncedTo: null, done: 0, job: null, cards: 0 });
    if (!idx.job) {
      if (idx.done && Date.now() - idx.done < 30 * 60000) return idx;
      idx.job = { from: idx.syncedTo || SINCE, until: fmt(new Date()), page: 1 };
    }
    const meta = await F.funnelMeta();
    for (let n = 0; n < PAGES; n++) {
      const q = `filter[pipeline_id]=${meta.pipelineId}&filter[created_between]=${encodeURIComponent(idx.job.from + ', ' + idx.job.until)}`;
      const d = await keycrm(`/pipelines/cards?limit=50&page=${idx.job.page}&include=contact&${q}`);
      const rows = Array.isArray(d) ? d : (d && d.data) || [];
      for (const c of rows) {
        const cid = c.contact && (c.contact.client_id || (c.contact.client && c.contact.client.id));
        if (!cid) continue;
        const list = idx.map[cid] || (idx.map[cid] = []);
        if (!list.includes(c.id)) { list.push(c.id); idx.cards++; }
      }
      idx.job.page++;
      if (rows.length < 50) { idx.syncedTo = idx.job.until; idx.done = Date.now(); idx.job = null; break; }
    }
    persist();
    return idx;
  }

  async function check(ids) {
    const cache = store.adClients || (store.adClients = {});
    const out = {};
    let n = 0, pending = 0;
    let idx = null;
    try { idx = await syncIdx(); } catch (e) { status.error = 'cards: ' + e.message; }
    const idxReady = !!(idx && !idx.job && idx.done);
    status.idx = idx ? { clients: Object.keys(idx.map).length, cards: idx.cards, ready: idxReady, page: idx.job ? idx.job.page : null, syncedTo: idx.syncedTo } : null;
    for (const raw of ids) {
      const id = String(raw == null ? '' : raw).replace(/[^0-9]/g, '');
      if (!id || out[id]) continue;
      let c = cache[id];
      const stale = !c || (!c.ad && (c.v !== 2 || Date.now() - (c.checked || 0) > RECHECK));
      if (stale) {
        if (n >= MAX) { pending++; if (c) out[id] = { ad: false }; continue; }
        n++;
        try {
          let msgs = [];
          try {
            msgs = normMsgs(await internalGet(`/conversations/messages/by_client/${id}`));
            status.byClient[msgs.length ? 'ok' : 'empty']++;
          } catch (e) {
            if (e.status === 404) status.byClient.notFound++; else { status.byClient.err++; throw e; }
          }
          const isG = (m) => m.mine !== false && GREETING_RE.test(m.text || '');
          let g = msgs.find(isG);
          const cards = (idx && idx.map[id]) || [];
          for (const cardId of cards.slice(-4)) {
            if (g) break;
            try { const lm = normMsgs(await internalGet(`/conversations/messages/by_lead/${cardId}`)); status.byLead++; g = lm.find(isG); } catch (e) { if (e.status !== 404) throw e; }
          }
          if (g) { status.found++; c = cache[id] = { ad: true, at: g.at, checked: Date.now(), v: 2 }; }
          else if (!idxReady) { pending++; continue; }
          else c = cache[id] = { ad: false, checked: Date.now(), v: 2 };
        } catch (e) { pending++; status.error = e.message; continue; }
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
