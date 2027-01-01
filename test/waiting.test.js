'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('../waiting');
const { lint } = require('../lint');
const H = 3600000, D = 24 * H, NOW = Date.parse('2027-01-05T10:00:00Z');
const card = (id, key, x = {}) => Object.assign({ id, key, title: 'Чат з К' + id, inNew: true, changedAt: NOW - D }, x);
const run = (cards, state, x = {}) => W.collect(Object.assign({ cards, state, now: NOW, channels: {} }, x));
const ids = (a) => a.map((x) => x.card.id);

test('список: скарги окремо, питання від найдавнішого без обмеження 48 год', () => {
  const r = run([card(1, 'consult'), card(2, 'price'), card(3, 'new')], {
    1: { outcome: { kind: 'question', at: NOW - 2 * H } }, 2: { outcome: { kind: 'question', at: NOW - 9 * D } }, 3: { outcome: { kind: 'complaint', at: NOW - H } } });
  assert.deepEqual(ids(r.complaints), [3]); assert.deepEqual(ids(r.unanswered), [2, 1]);
});
test('список: «дякую» не чекає відповіді', () => assert.equal(run([card(1, 'price')], { 1: { outcome: { kind: 'bye', at: 1 } } }).unanswered.length, 0));
test('список: «Уже відповів» ховає картку до нового повідомлення', () => {
  const st = (at) => ({ 1: { handledAt: NOW - 2 * H, outcome: { kind: 'question', at } } });
  assert.equal(run([card(1, 'price')], st(NOW - 3 * H)).unanswered.length, 0);
  assert.equal(run([card(1, 'price')], st(NOW - H)).unanswered.length, 1);
});
test('список: «Завтра» ховає картку до наступного дня', () => assert.equal(run([card(1, 'price')], { 1: { snoozeUntil: NOW + H, outcome: { kind: 'question', at: 1 } } }).unanswered.length, 0));
test('нагадування: перше одразу, друге через 4 дні, третє через 8', () => {
  const s = (nudges, ago) => ({ 1: { nudges, lastNudgeAt: NOW - ago, outcome: { kind: 'ours' } } });
  const n = (x) => run([card(1, 'remind')], x).remind.length;
  assert.equal(n(s(0, 0)), 1); assert.equal(n(s(1, 3 * D)), 0); assert.equal(n(s(1, 4 * D)), 1);
  assert.equal(n(s(2, 7 * D)), 0); assert.equal(n(s(2, 8 * D)), 1); assert.equal(n(s(3, 30 * D)), 0);
});
test('вікно Instagram: скільки лишилось, коли минуло, і без обмеження в Telegram', () => {
  assert.match(W.windowText({ lastClientAt: NOW - 2 * D }, 'instagram', NOW), /ще 5 дн/);
  assert.match(W.windowText({ lastClientAt: NOW - 6.5 * D }, 'instagram', NOW), /ще 12 год/);
  assert.match(W.windowText({ lastClientAt: NOW - 8 * D }, 'instagram', NOW), /застосунок Instagram/);
  assert.equal(W.windowText({ lastClientAt: NOW - 30 * D }, 'telegram', NOW), '');
  assert.match(W.windowText({ lastClientAt: NOW - 8 * D }, undefined, NOW), /якщо це Instagram/i);
});
test('закрити: оплачені, відмови і ескізи без руху', () => {
  const r = run([card(1, 'invoice'), card(2, 'price'), card(3, 'sketch'), card(4, 'sketch')], {
    1: { suggest: 'paid' }, 2: { suggest: 'lost_other' }, 3: { lastMineAt: NOW - 4 * D }, 4: { lastMineAt: NOW - D } });
  assert.deepEqual(ids(r.paid), [1]); assert.deepEqual(ids(r.lost), [2]); assert.deepEqual(ids(r.stuckSketch), [3]);
});
test('повідомлення: до 4000 символів, лічить решту, кнопки лише для показаних', () => {
  const cards = Array.from({ length: 60 }, (_, i) => card(i + 1, 'price', { title: 'Чат з <b>' + 'я'.repeat(60) }));
  const state = Object.fromEntries(cards.map((c) => [c.id, { outcome: { kind: 'question', at: NOW - c.id * H, quote: '<&'.repeat(50) } }]));
  const msgs = W.render(run(cards, state), { now: NOW, nm: (c) => c.title, textFor: () => 'x'.repeat(300), stageLabel: (k) => k });
  assert.ok(msgs.length); for (const m of msgs) assert.ok(m.text.length <= 4000, String(m.text.length));
  assert.match(msgs[0].text, /і ще 5\d/); assert.ok(!/<b><b>|«<&/.test(msgs[0].text));
  for (const row of msgs[0].keyboard) for (const b of row) assert.ok(Buffer.byteLength(b.callback_data) <= 64);
});
test('повідомлення: коли нікого немає, список порожній', () => assert.deepEqual(W.render(run([], {}), { now: NOW, nm: String, textFor: () => '', stageLabel: String }), []));
test('кнопки: натиск прибирає лише свій рядок', () => {
  const kb = [[{ text: 'a', callback_data: 'wd:1' }, { text: 'b', callback_data: 'wz:1' }], [{ text: 'c', callback_data: 'wd:2' }]];
  assert.deepEqual(W.dropRow(kb, 'wz:1'), [kb[1]]); assert.deepEqual(W.dropRow(kb.slice(1), 'wd:2'), []);
});
test('тексти нагадувань проходять перевірку скрипту', () => {
  for (const k of ['consult', 'price', 'sketch_sent', 'invoice']) assert.deepEqual(lint(W.STAGE_TEXT[k]), [], k);
});
test('перевірка тексту: знижку 10% дозволено лише за фото чи відгук', () => {
  const has = (t) => lint(t).some((x) => x.id === 'discount');
  assert.ok(has('Зроблю вам знижку 10% на худі. Оформлюємо?')); assert.ok(has('Для вас знижка 7%. Беремо?'));
  assert.ok(!has('Надішліть фото, а я дам промокод -10% на наступне замовлення. Поділитеся?'));
});
test('самоперевірка: називає вимкнені функції і змінні', () => {
  const { missingFeatures } = require('../ops');
  const list = missingFeatures({ NP_API_KEY: 'x' });
  assert.ok(list.some((x) => x.vars.includes('ANTHROPIC_API_KEY'))); assert.ok(!list.some((x) => x.vars.includes('NP_API_KEY')));
  assert.ok(list.some((x) => x.vars.includes('BRAIN_TOKEN')));
  assert.deepEqual(missingFeatures({ ANTHROPIC_API_KEY: 'x', NP_API_KEY: 'x', BRAIN_URL: 'x', BRAIN_TOKEN: 'x', JARVIS_TOKEN: 'x' }), []);
});
test('передоплата за ескіз: 300 грн проходить, стара сума 200 грн дає попередження', () => {
  const ids = (t) => lint(t).map((x) => x.id);
  assert.deepEqual(ids('Передоплата за ескіз 300 грн. Надіслати реквізити?'), []);
  assert.deepEqual(ids('Передоплата 200 грн, і дизайнер починає. Надіслати реквізити?'), ['old_prepay']);
  assert.deepEqual(ids('Рукав додає 200 грн. Додаємо принт на рукав?'), []);
});
