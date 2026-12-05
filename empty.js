// J.A.R.V.I.S · порожні чати: клієнт натиснув рекламу в Instagram, отримав наше автопривітання і нічого не написав.
// 1) Автопривітання не вважаємо відповіддю менеджера, тож такі чати більше не їдуть у «Консультація / бриф».
// 2) Якщо за EMPTY_CHATS_HOURS (24 год) клієнт нічого не написав, картку переносимо на етап відмови «Ігнор» (як кнопка «Відхилити лід → Ігнор»).
// 3) Раз на день у Telegram «🧹 Прибрав порожні чати» з кнопками «↩️ Ім'я».
// 4) Якщо клієнт напише пізніше, newcards.js повертає цю ж картку в «Новий» замість нової.
'use strict';

const HOUR = 3600000;

module.exports = function makeEmpty(ctx) {
  const { store, persist, keycrm, tgSend, esc, log, F, nm, kyivParts, internalGet, normMsgs, kcTime } = ctx;
  const ENV = process.env;
  const MODE = (ENV.EMPTY_CHATS || 'on').trim();   // on | dry (лише рахувати) | off
  const WAIT = (Number(ENV.EMPTY_CHATS_HOURS) || 24) * HOUR;
  const MAX_PER_CYCLE = Number(ENV.EMPTY_CHATS_MAX) || 60;
  const BACKLOG_READS = Number(ENV.EMPTY_BACKLOG_READS) || 60;   // скільки старих карток поза основним циклом читати за раз
  const GREETING_RE = new RegExp(ENV.GREETING_RE || 'раді допомогти з вашим індивідуальним замовленням', 'i');
  const STAGE_RE = new RegExp(ENV.EMPTY_STAGE_RE || '^\\s*(ігнор|без відповіді)\\s*$', 'i');
  const status = { mode: MODE, stage: null, candidates: 0, movedThisCycle: 0, movedTotal: 0, lastError: null };

  const isGreeting = (m) => m.mine !== false && GREETING_RE.test(m.text || '');
  // Повідомлення без автопривітання: їх і читає логіка воронки.
  const real = (msgs) => msgs.filter((m) => !isGreeting(m));

  let stageMem = null;
  let stageName = 'Ігнор';
  async function stageId() {
    if (stageMem && Date.now() - stageMem.at < 30 * 60000) return stageMem.id;
    const meta = await F.funnelMeta();
    const d = await keycrm(`/pipelines/${meta.pipelineId}/statuses?limit=50`);
    const rows = Array.isArray(d) ? d : (d && d.data) || [];
    const st = rows.find((s) => STAGE_RE.test(String(s.title || s.name || '')));
    stageMem = { at: Date.now(), id: st ? st.id : null };
    stageName = st ? String(st.title || st.name) : 'Ігнор';
    status.stage = st ? `${st.id}:${st.title || st.name}` : null;
    return stageMem.id;
  }

  // Порожній чат: є наше автопривітання, немає жодного слова клієнта і жодної живої відповіді менеджера.
  function isEmptyChat(card, msgs) {
    if (!card || !card.inNew || !['new', 'consult'].includes(card.key)) return false;
    if (!msgs.some(isGreeting)) return false;
    if (msgs.some((m) => m.mine === false)) return false;
    if (real(msgs).length) return false;
    const first = Math.min(...msgs.map((m) => m.at || Infinity), card.createdAt || Infinity);
    return Number.isFinite(first) && Date.now() - first >= WAIT;
  }

  let pending = [];
  function note(card, msgs) {
    if ((store.emptyKeep || {})[card.id]) return;   // повернули руками: більше не чіпаємо
    if (isEmptyChat(card, msgs)) pending.push(card);
  }

  // Основний цикл бачить лише 200 відкритих карток. Тут окремо гортаємо старші за добу «Новий» і «Консультація / бриф».
  async function backlog() {
    const meta = await F.funnelMeta();
    const ids = ['new', 'consult'].map((k) => meta.ids[k]).filter(Boolean);
    if (!ids.length) return;
    const checked = store.emptyChecked || (store.emptyChecked = {});
    for (const [id, t] of Object.entries(checked)) if (Date.now() - t > 24 * HOUR) delete checked[id];
    const seen = new Set(pending.map((c) => String(c.id)));
    const keep = store.emptyKeep || {};
    const until = new Date(Date.now() - WAIT).toISOString().slice(0, 19).replace('T', ' ');
    const from = new Date(Date.now() - 120 * 24 * HOUR).toISOString().slice(0, 19).replace('T', ' ');
    let reads = 0;
    for (let page = 1; page <= 6 && reads < BACKLOG_READS; page++) {
      const q = `filter[pipeline_id]=${meta.pipelineId}&filter[status_id]=${encodeURIComponent(ids.join(','))}&filter[created_between]=${encodeURIComponent(from + ', ' + until)}`;
      const d = await keycrm(`/pipelines/cards?limit=50&page=${page}&include=contact&${q}`);
      const rows = Array.isArray(d) ? d : (d && d.data) || [];
      for (const c of rows) {
        if (reads >= BACKLOG_READS) break;
        const id = String(c.id);
        if (seen.has(id) || checked[id] || keep[id]) continue;
        const key = meta.byId[c.status_id];
        const card = { id: c.id, title: c.title || '', key, inNew: true, statusId: c.status_id, clientId: (c.contact && (c.contact.client_id || (c.contact.client && c.contact.client.id))) || null, createdAt: kcTime(c.created_at) };
        let msgs = [];
        try { msgs = normMsgs(await internalGet(`/conversations/messages/by_lead/${c.id}`)); } catch (e) { continue; }
        reads++;
        seen.add(id);
        if (isEmptyChat(card, msgs)) pending.push(card); else checked[id] = Date.now();
        await new Promise((r) => setTimeout(r, 300));
      }
      if (rows.length < 50) break;
    }
    status.backlogReads = reads;
    persist();
  }

  // Етап порожніх чатів змінили (напр. «Ігнор» → «Спам»): картки, які бот переніс раніше, переводимо в новий етап.
  // Чіпаємо лише ті, що досі стоять у старому етапі бота; якщо менеджер їх кудись переніс, лишаємо.
  const OLD_STAGE_RE = new RegExp(ENV.EMPTY_OLD_STAGE_RE || '^\\s*(ігнор|без відповіді|спам)\\s*$', 'i');
  const RESTAGE_PER_CYCLE = Number(ENV.EMPTY_RESTAGE_MAX) || 30;
  async function restage() {
    const swept = store.emptySwept || {};
    const todo = Object.entries(swept).filter(([, s]) => !s.restageDone);
    if (!todo.length) return;
    const sid = await stageId();
    if (!sid) return;
    const meta = await F.funnelMeta();
    const d = await keycrm(`/pipelines/${meta.pipelineId}/statuses?limit=50`);
    const rows = Array.isArray(d) ? d : (d && d.data) || [];
    const oldIds = new Set(rows.filter((r) => String(r.id) !== String(sid) && OLD_STAGE_RE.test(String(r.title || r.name || ''))).map((r) => String(r.id)));
    let moved = 0, kept = 0;
    for (const [id, s] of todo.slice(0, RESTAGE_PER_CYCLE)) {
      if (String(s.stageId) === String(sid)) { s.restageDone = true; continue; }
      try {
        const c = await keycrm(`/pipelines/cards/${id}`);
        const cur = String((c && (c.status_id || (c.data && c.data.status_id))) || '');
        if (cur && oldIds.has(cur)) { await keycrm(`/pipelines/cards/${id}`, { method: 'PUT', body: { status_id: sid } }); moved++; }
        else kept++;
        s.stageId = sid; s.restageDone = true;
      } catch (e) { log('empty-chats restage', id, e.message); }
    }
    status.restaged = (status.restaged || 0) + moved;
    status.restageLeft = Object.values(swept).filter((s) => !s.restageDone).length;
    persist();
    log(`empty-chats: переведено в «${stageName}» ${moved}, не чіпав (вже там або менеджер переніс) ${kept}, залишилось ${status.restageLeft}`);
  }

  async function run() {
    if (MODE === 'on') { try { await restage(); } catch (e) { log('empty-chats restage', e.message); } }
    if (MODE !== 'off') { try { await backlog(); } catch (e) { log('empty-chats backlog', e.message); } }
    const list = pending; pending = [];
    status.candidates = list.length; status.movedThisCycle = 0; status.lastError = null;
    if (MODE === 'off' || !list.length) return;
    try {
      const sid = await stageId();
      if (!sid || MODE === 'dry') { log(`empty-chats: ${list.length} порожніх, ${sid ? 'dry' : 'немає етапу «Ігнор»'}`); return; }
      const swept = store.emptySwept || (store.emptySwept = {});
      const digest = store.emptyDigest || (store.emptyDigest = []);
      for (const card of list.slice(0, MAX_PER_CYCLE)) {
        try {
          await keycrm(`/pipelines/cards/${card.id}`, { method: 'PUT', body: { status_id: sid } });
          swept[card.id] = { at: Date.now(), stageId: sid, restageDone: true, from: card.key, fromStatusId: card.statusId, clientId: card.clientId || null, name: nm(card) };
          digest.push(card.id);
          delete (store.funnelCards || {})[card.id];
          status.movedThisCycle++; status.movedTotal++;
        } catch (e) { status.lastError = `${card.id}: ${e.message}`; log('empty-chats put', card.id, e.message); }
      }
      for (const [id, s] of Object.entries(swept)) if (Date.now() - s.at > 60 * 24 * HOUR) delete swept[id];
      persist();
      log(`empty-chats: перенесено ${status.movedThisCycle} з ${list.length}`);
    } catch (e) { status.lastError = e.message; log('empty-chats', e.message); }
  }

  // Раз на день (9:00–21:00), коли черга вже розібрана.
  async function sendDigest() {
    const ids = store.emptyDigest || [];
    if (!ids.length || status.candidates > status.movedThisCycle) return;
    const k = kyivParts(Date.now());
    if (k.h < 9 || k.h >= 21) return;
    if (store.emptyDigestAt && Date.now() - store.emptyDigestAt < 20 * HOUR) return;
    const swept = store.emptySwept || {};
    const rows = ids.map((id) => [id, swept[id]]).filter(([, s]) => s);
    store.emptyDigest = []; store.emptyDigestAt = Date.now(); persist();
    if (!rows.length) return;
    const names = rows.map(([, s]) => s.name);
    const shown = names.slice(0, 30).map(esc).join(', ') + (names.length > 30 ? ` і ще ${names.length - 30}` : '');
    const kb = rows.slice(-20).map(([id, s]) => [{ text: `↩️ ${s.name}`.slice(0, 40), callback_data: `eu:${id}` }]);
    try {
      await tgSend(`🧹 <b>Прибрав порожні чати: ${rows.length}</b>\nКлієнт отримав автопривітання і за ${Math.round(WAIT / HOUR)} год нічого не написав → «${esc(stageName)}».\n${shown}\n\nЯкщо клієнт напише, картка сама повернеться в «Новий».${kb.length ? ' Помилка? Натисни ім\'я, і я поверну картку.' : ''}`, null, true, kb.length ? { reply_markup: { inline_keyboard: kb } } : {});
    } catch (e) { log('empty-chats tg', e.message); }
  }

  async function putBack(id, why) {
    const s = (store.emptySwept || {})[id];
    if (!s) return null;
    const meta = await F.funnelMeta();
    const to = meta.ids.new || s.fromStatusId;
    await keycrm(`/pipelines/cards/${id}`, { method: 'PUT', body: { status_id: to } });
    delete store.emptySwept[id];
    persist();
    log('empty-chats back', id, why);
    return s;
  }

  // Кнопка «↩️» у Telegram.
  async function undo(id) {
    const s = await putBack(id, 'undo');
    if (!s) return 'Цю картку вже не повернути звідси';
    (store.emptyKeep || (store.emptyKeep = {}))[id] = Date.now(); persist();
    return `Повернув «${s.name}» у «Новий»`;
  }

  // Клієнт написав після перенесення: повертаємо його ж картку замість створення нової.
  async function revive(clientId) {
    if (!clientId) return null;
    const hit = Object.entries(store.emptySwept || {}).find(([, s]) => String(s.clientId) === String(clientId));
    if (!hit) return null;
    return putBack(hit[0], 'client wrote');
  }

  return { real, note, run, sendDigest, undo, revive, status };
};
