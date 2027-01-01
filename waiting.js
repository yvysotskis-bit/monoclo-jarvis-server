// J.A.R.V.I.S · щоденний список «Чекають на нас»: скарги, питання без відповіді, кому нагадати, що закрити.
// Чисті функції: збирають розділи з карток і стану воронки та роблять з них повідомлення з кнопками.
'use strict';

const HOUR = 3600000, DAY = 24 * HOUR;
const IG_WINDOW = 7 * DAY;              // Instagram: менеджер може відповісти через KeyCRM до 7 днів від повідомлення клієнта
const NUDGE_GAPS = [0, 4 * DAY, 8 * DAY];   // як у funnel.js
const SKETCH_STUCK = 3 * DAY;
const LIMIT = 8;                        // карток з кнопками в одному розділі

const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Тексти для етапів, де немає тесту A/B (після ціни працюють варіанти A і B з index.js).
const STAGE_TEXT = {
  consult: 'Добрий день! Повертаюся до вашої ідеї з принтом 🖤 Надішліть, будь ласка, фото або опишіть задум кількома словами, і я підкажу, як це виглядатиме на худі чи футболці. Що хотіли б бачити на принті?',
  price: 'Добрий день! Нагадаю про ваше худі 🖤 Дизайнер може взятися за ескіз уже сьогодні. Продовжимо?',
  sketch_sent: 'Добрий день! Ви вже подивилися ескіз? Якщо хочеться щось змінити, напишіть, і я передам дизайнеру. Що скажете?',
  invoice: 'Добрий день! Бачу, що замовлення ще чекає на оплату. Допомогти з реквізитами чи уточнити щось по розміру?'
};

function collect({ cards, state, now, channels = {} }) {
  const out = { complaints: [], unanswered: [], remind: [], paid: [], lost: [], stuckSketch: [] };
  for (const card of cards) {
    if (!card.inNew) continue;
    const st = state[card.id] || {};
    if ((st.snoozeUntil || 0) > now) continue;
    const o = st.outcome || {};
    const row = { card, st, channel: channels[card.clientId] };
    const open = (o.at || 0) > (st.handledAt || 0);
    if (o.kind === 'complaint' && open) { out.complaints.push(row); continue; }
    if (['question', 'answer'].includes(o.kind) && open) { out.unanswered.push(row); continue; }
    if (st.suggest === 'paid') { out.paid.push(row); continue; }
    if (st.suggest) { out.lost.push(row); continue; }
    if (card.key === 'remind') {
      const n = st.nudges || 0;
      if (n < NUDGE_GAPS.length && (!n || now - (st.lastNudgeAt || 0) >= NUDGE_GAPS[n])) out.remind.push(row);
    } else if (card.key === 'sketch' && !st.paidSeen && now - (st.lastMineAt || card.changedAt || now) > SKETCH_STUCK) out.stuckSketch.push(row);
  }
  const byWait = (a, b) => (a.st.outcome.at || 0) - (b.st.outcome.at || 0);
  out.complaints.sort(byWait); out.unanswered.sort(byWait);
  // Спершу ті, у кого вікно Instagram закриється найближчим часом, потім ті, в кого вже закрилось.
  const left = (r) => { const l = (r.st.lastClientAt || 0) + IG_WINDOW - now; return l > 0 ? l : IG_WINDOW - l; };
  out.remind.sort((a, b) => left(a) - left(b));
  return out;
}

const ago = (ms) => (ms < DAY ? `${Math.max(1, Math.round(ms / HOUR))} год` : `${Math.floor(ms / DAY)} дн`);

function windowText(st, channel, now) {
  if (channel === 'telegram' || channel === 'other' || !st.lastClientAt) return '';
  const left = st.lastClientAt + IG_WINDOW - now;
  const pre = channel === 'instagram' || channel === 'facebook' ? '' : 'якщо це Instagram: ';
  if (left <= 0) return channel === 'facebook' ? '⌛ 7 днів минуло, у KeyCRM може не піти' : `⌛ ${pre}7 днів минуло, пишіть через застосунок Instagram`;
  return `⏳ ${pre}через KeyCRM можна писати ще ${left < 2 * DAY ? `${Math.max(1, Math.floor(left / HOUR))} год` : ago(left)}`;
}

function render(sec, { now, nm, textFor, stageLabel }) {
  const msgs = [];
  const name = (r) => esc(nm(r.card).slice(0, 60));
  const btn = (text, data) => ({ text: text.slice(0, 40), callback_data: data });
  // Складає повідомлення з розділів: рядки, що не влізли, рахує словами «і ще N».
  const message = (title, parts) => {
    let text = title; const keyboard = [];
    for (const { head, rows, line, buttons } of parts) {
      if (!rows.length) continue;
      text += `\n\n<b>${head}: ${rows.length}</b>`;
      let shown = 0;
      for (const r of rows.slice(0, LIMIT)) {
        const l = `\n${line(r)}`;
        if (text.length + l.length > 3800) break;
        text += l; keyboard.push(buttons(r)); shown++;
      }
      if (shown < rows.length) text += `\n… і ще ${rows.length - shown}`;
    }
    if (keyboard.length) msgs.push({ text, keyboard });
  };
  const asked = (r) => `• <b>${name(r)}</b>, ${ago(now - (r.st.outcome.at || now))} тому${r.st.outcome.quote ? `\n  «${esc(r.st.outcome.quote.slice(0, 110))}»` : ''}`;
  const reply = (r) => [btn(`✅ ${nm(r.card)}: уже відповів`, `wd:${r.card.id}`), btn('⏰ Завтра', `wz:${r.card.id}`)];
  message('📋 <b>Чекають на нас</b>', [
    { head: '🚨 Скарги', rows: sec.complaints, line: asked, buttons: reply },
    { head: '💬 Без відповіді', rows: sec.unanswered, line: asked, buttons: reply }
  ]);
  message('⏰ <b>Кому нагадати сьогодні</b>\nТекст натисніть, щоб скопіювати.', [
    { head: 'Мовчать після нашої відповіді', rows: sec.remind, buttons: (r) => [btn(`✖️ ${nm(r.card)}: закрити`, `wc:${r.card.id}`), btn('⏰ Завтра', `wz:${r.card.id}`)],
      line: (r) => { const t = textFor(r.card, r.st); const w = windowText(r.st, r.channel, now); return `• <b>${name(r)}</b>, нагадування ${(r.st.nudges || 0) + 1} з 3${w ? `\n  ${w}` : ''}${t ? `\n<code>${esc(t)}</code>` : ''}`; } }
  ]);
  message('🧹 <b>Навести лад у воронці</b>', [
    { head: '💳 Схоже, оплачені', rows: sec.paid, line: (r) => `• ${name(r)}`, buttons: (r) => [btn(`✅ ${nm(r.card)}: оплачено`, `s:${r.card.id}:paid`), btn('Лишити', `x:${r.card.id}`)] },
    { head: '✖️ Можна закрити', rows: sec.lost, line: (r) => `• ${name(r)}: ${esc(stageLabel(r.st.suggest))}${r.st.reasonQuote ? `, «${esc(r.st.reasonQuote.slice(0, 80))}»` : ''}`, buttons: (r) => [btn(`✖️ ${nm(r.card)}: закрити`, `s:${r.card.id}:${r.st.suggest}`), btn('Лишити', `x:${r.card.id}`)] },
    { head: '🎨 «Ескіз у роботі» без руху понад 3 дні', rows: sec.stuckSketch, line: (r) => `• ${name(r)}`, buttons: (r) => [btn(`↩️ ${nm(r.card)}: у «Ціна названа»`, `s:${r.card.id}:price`), btn('⏰ Завтра', `wz:${r.card.id}`)] }
  ]);
  return msgs;
}

// Після натискання прибираємо лише рядок цієї картки: решта кнопок списку мають працювати далі.
const dropRow = (keyboard, data) => (keyboard || []).filter((row) => !row.some((b) => b.callback_data === data));

module.exports = { collect, render, windowText, dropRow, STAGE_TEXT };
