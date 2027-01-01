// J.A.R.V.I.S · самоперевірка сервера і журнал автоматичних дій з кнопкою «скасувати».
'use strict';

const HOUR = 3600000;

// Функції, які мовчки вимкнені, бо на сервері не задано змінних.
const FEATURES = [
  { name: 'чернетки відповідей у Telegram', need: ['ANTHROPIC_API_KEY'] },
  { name: 'контроль посилок Нової Пошти', need: ['NP_API_KEY'] },
  { name: 'спільний з розширенням скрипт', need: ['BRAIN_URL', 'BRAIN_TOKEN'] },
  { name: 'зв\'язок розширення із сервером', need: ['JARVIS_TOKEN'] }
];
function missingFeatures(env) {
  return FEATURES.map((f) => ({ name: f.name, vars: f.need.filter((k) => !String(env[k] || '').trim()) })).filter((f) => f.vars.length);
}

module.exports = function makeOps(ctx) {
  const { store, persist, keycrm, internalGet, tgSend, esc, log, F, status: cycleStatus, CYCLE_MIN } = ctx;
  const ENV = process.env;

  // ---------- Самоперевірка ----------
  // Кожна перевірка повертає null (усе добре) або текст проблеми. Сповіщаємо при появі проблеми,
  // нагадуємо раз на 6 годин, поки не минеться, і окремо пишемо «відновилось».
  const health = { lastRunAt: null, problems: {} };
  const fmt = { total: 0, unknown: 0 };   // напрямок повідомлень, який не вдалося визначити

  function noteMessages(msgs) {
    for (const m of msgs) { fmt.total++; if (m.mine === undefined) fmt.unknown++; }
  }

  async function checks() {
    const out = {};
    try { await keycrm('/pipelines/cards?limit=1'); } catch (e) { out.openapi = `публічний API KeyCRM не відповідає: ${e.message}`; }
    try {
      const d = await internalGet('/conversations/channels');
      const arr = Array.isArray(d) ? d : (d && (d.data || [])) || [];
      if (!Array.isArray(arr) || !arr.length) out.format = 'KeyCRM повернув список каналів у незвичному форматі: читання чатів могло зламатися';
    } catch (e) { out.session = `сесія технічного користувача не працює: ${e.message}`; }
    if (cycleStatus.lastOkAt && Date.now() - cycleStatus.lastOkAt > Math.max(3 * CYCLE_MIN * 60000, 45 * 60000)) {
      out.cycle = `цикл воронки не завершувався успішно ${Math.round((Date.now() - cycleStatus.lastOkAt) / 60000)} хв${cycleStatus.lastError ? ` (${cycleStatus.lastError})` : ''}`;
    }
    if (cycleStatus.cards >= 3 && cycleStatus.read === 0 && cycleStatus.lastOkAt) out.read = `карток у воронці ${cycleStatus.cards}, а переписку не прочитано в жодній`;
    if (fmt.total >= 40 && fmt.unknown / fmt.total > 0.3) out.direction = `у ${Math.round(100 * fmt.unknown / fmt.total)}% повідомлень не видно, хто автор (клієнт чи менеджер): KeyCRM міг змінити формат`;
    fmt.total = 0; fmt.unknown = 0;
    if (ctx.np && ctx.np.status.on && ctx.np.status.lastError) out.np = `Нова Пошта: ${ctx.np.status.lastError}`;
    return out;
  }

  async function runHealth() {
    health.lastRunAt = Date.now();
    let found = {};
    try { found = await checks(); } catch (e) { found = { self: e.message }; }
    const prev = store.healthProblems || {};
    const fresh = [], still = [], gone = [];
    for (const [k, v] of Object.entries(found)) {
      if (!prev[k]) fresh.push(v);
      else if (Date.now() - prev[k].sentAt > 6 * HOUR) still.push(v);
    }
    for (const k of Object.keys(prev)) if (!found[k]) gone.push(prev[k].text);
    const next = {};
    for (const [k, v] of Object.entries(found)) next[k] = { text: v, sentAt: fresh.includes(v) || still.includes(v) ? Date.now() : prev[k].sentAt };
    store.healthProblems = next; persist();
    health.problems = found;
    try {
      if (fresh.length || still.length) await tgSend(`🚨 <b>J.A.R.V.I.S: щось зламалось</b>\n\n${[...fresh, ...still].map((t) => '• ' + esc(t)).join('\n')}\n\nВоронка і нагадування можуть стояти, поки це не виправлено.`, null, true);
      if (gone.length && !fresh.length) await tgSend(`✅ <b>J.A.R.V.I.S відновився</b>\n${gone.map((t) => '• ' + esc(t)).join('\n')}`, null, true);
    } catch (e) { log('health tg', e.message); }
    log('health', Object.keys(found).length ? JSON.stringify(found) : 'ok');
  }

  // ---------- Журнал автоматичних дій ----------
  const AUTO_BY = new Set(['timer', 'reply', 'preview', 'catchup', 'receipt', 'order', 'jarvis', 'migrate']);
  const BY_LABEL = { timer: 'таймер', reply: 'відповідь менеджера', preview: 'превʼю чату', catchup: 'переписка', receipt: 'квитанція', order: 'замовлення', jarvis: 'J.A.R.V.I.S', migrate: 'перенесення' };

  async function digestAuto() {
    if (ENV.UNDO_DIGEST === 'off') return;
    if (store.undoSeenAt == null) { store.undoSeenAt = Date.now(); persist(); return; }   // минуле не показуємо
    const k = ctx.kyivParts(Date.now());
    if (k.h < 9 || k.h >= 21) return;   // уночі копимо, зранку надішлемо разом
    const fl = (store.funnelLog || []).filter((e) => e.at > store.undoSeenAt && AUTO_BY.has(e.by) && F.STAGE[e.to]);
    if (!fl.length) return;
    store.undoSeenAt = Math.max(...fl.map((e) => e.at)); persist();
    // Лише остання автоматична зміна кожної картки.
    const last = {}; for (const e of fl) last[e.id] = e;
    const cards = store.funnelCards || {};
    const rows = Object.values(last).slice(0, 12);
    const undo = store.undoMap || (store.undoMap = {});
    const kb = [];
    const lines = rows.map((e) => {
      const c = cards[e.id] || {};
      const name = ctx.nm(Object.assign({ id: e.id }, c));
      const from = String(e.from || '').replace(/^old:/, '');
      const canUndo = F.STAGE[from] && !String(e.from).startsWith('old:');
      if (canUndo) {
        undo[e.id] = { from, to: e.to, at: e.at };
        kb.push([{ text: `↩️ ${name}`.slice(0, 40), callback_data: `u:${e.id}:${from}` }]);
      }
      return `• <b>${esc(name)}</b>: ${esc(F.STAGE[from] ? F.STAGE[from].label : from || 'нова')} → ${esc(F.STAGE[e.to].label)} <i>(${esc(BY_LABEL[e.by] || e.by)})</i>`;
    });
    for (const [id, u] of Object.entries(undo)) if (Date.now() - u.at > 3 * 86400000) delete undo[id];
    persist();
    try {
      await tgSend(`🤖 <b>Що J.A.R.V.I.S змінив сам</b>\n${lines.join('\n')}${kb.length ? '\n\nНе так? Натисни картку, і я поверну попередній етап.' : ''}`, null, true, kb.length ? { reply_markup: { inline_keyboard: kb } } : {});
    } catch (e) { log('undo tg', e.message); }
  }

  async function undoStage(cardId, from) {
    const u = (store.undoMap || {})[cardId];
    const card = (store.funnelCards || {})[cardId];
    if (!u || !card) return 'Цю зміну вже не скасувати';
    if (card.key !== u.to) return `Картка вже на етапі «${F.STAGE[card.key] ? F.STAGE[card.key].label : card.key}», не чіпаю`;
    await F.setStageManual({ cardId: Number(cardId), key: from });
    await F.setFstate(Number(cardId), { holdUntil: Date.now() + 86400000 });
    delete store.undoMap[cardId]; persist();
    return `Повернув «${F.STAGE[from].label}»`;
  }

  return { health, runHealth, noteMessages, digestAuto, undoStage };
};
module.exports.missingFeatures = missingFeatures;
