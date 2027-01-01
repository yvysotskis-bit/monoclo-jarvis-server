'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const load = require('./load-funnel');
const { stamp } = load;
const H = 3600000, D = 24 * H;
const NOON = Date.parse('2027-01-05T10:00:00Z');   // 12:00 за Києвом
const c = (text, at = 1, x = {}) => Object.assign({ mine: false, text, at, img: false }, x);
const m = (text, at = 0, x = {}) => Object.assign({ mine: true, text, at, img: false, sender: '1' }, x);
const kind = (...msgs) => { const f = load().get('chatOutcome'); assert.ok(f, 'chatOutcome не існує'); return f(msgs).kind; };

// ---------- Чим закінчилась розмова ----------
for (const [text, want] of [
  ['Дякую', 'bye'], ['Дякую, навзаєм!', 'bye'], ['Добре, дякую вам', 'bye'], ['👍', 'bye'], ['Ок', 'bye'], ['Гарного дня', 'bye'],
  ['Подумаю, дякую', 'think'], ['Я напишу пізніше', 'think'], ['Пораджусь з чоловіком', 'think'],
  ['Не актуально', 'refuse'], ['Дякую, ні', 'refuse'], ['вже замовив в іншому місці', 'refuse'],
  ['А скільки коштує худі?', 'question'], ['коли буде готово', 'question'], ['Дякую, а коли відправите?', 'question'], ['а можна чорну', 'question'],
  ['Зріст 180, вага 75', 'answer'], ['Хочу худі з фото мого авто', 'answer'],
  ['Мені прийшов не той розмір', 'complaint'], ['Принт потріскався після прання', 'complaint'], ['Поверніть гроші', 'complaint'], ['Прислали не те худі, що я замовляв?', 'complaint'],
  ['Повідомлення було видалено', 'none'], ['Відреагував(-ла) на ваше повідомлення ❤️', 'none']
]) test(`розмова: «${text}» → ${want}`, () => assert.equal(kind(m('Вітаю! Який розмір?'), c(text)), want));

test('розмова: нормальне питання про обмін до покупки не є скаргою', () => assert.equal(kind(m('Вітаю'), c('А якщо розмір не підійде, можна обміняти?')), 'question'));
for (const q of ['Чи не потріскається принт після прання?', 'Якщо не сподобається, можна повернути гроші?', 'А принт не злазить?', 'Чи є повернення коштів, якщо не підійде?'])
  test(`розмова: «${q}» до покупки є питанням`, () => assert.equal(kind(m('Вітаю'), c(q)), 'question'));
test('розмова: «злазить принт» є скаргою', () => assert.equal(kind(m('Вітаю'), c('Після прання злазить принт')), 'complaint'));
test('розмова: фото без тексту чекає відповіді', () => assert.equal(kind(m('Надішліть фото'), c('', 1, { img: true })), 'answer'));
test('розмова: після нашої відповіді клієнт не чекає', () => assert.equal(kind(c('Скільки коштує?'), m('2450 грн', 2)), 'ours'));
test('розмова: питання не губиться за «дякую» наступним повідомленням', () => assert.equal(kind(m('Вітаю'), c('Коли відправите?', 1), c('Дякую', 2)), 'question'));

// ---------- Етапи ----------
const mine = (t) => [...load().get('classifyMine')(t, false)];
test('етап: «дизайнер малює саме під вас» у тексті з ціною не є ескізом у роботі', () => {
  const r = mine('Худі зі своїм принтом коштує 2450 грн, дизайнер малює саме під вас. Який колір?');
  assert.ok(!r.includes('sketch')); assert.ok(r.includes('price'));
});
test('етап: «дизайнер уже працює» лишається ескізом у роботі', () => {
  assert.ok(mine('Дизайнер уже працює над вашим ескізом').includes('sketch'));
  assert.ok(mine('Передоплату отримав, дякую').includes('sketch'));
});
test('етап: «Прийняли ваше замовлення» є оплатою', () => assert.ok(mine('Прийняли ваше замовлення, очікуйте ТТН').includes('paid')));

// ---------- Таймери ----------
function world(stage, st, age = 3 * D, extra = {}) {
  const cards = [{ id: 1, title: 'Чат з Тест', contact: { client_id: 9, full_name: 'Тест' }, products: [] }];
  const w = load({ cards, state: { 1: st }, store: extra });
  Object.assign(cards[0], { status_id: w.idOf(stage), status_changed_at: stamp(Date.now() - age), created_at: stamp(Date.now() - age) });
  return w;
}
const stageAfterTick = async (w) => { await w.get('funnelTick')(true); return w.store.funnelCards[1].key; };
function at(t, now = NOON) { t.mock.timers.enable({ apis: ['Date'], now }); }

test('таймер: «дякую» від клієнта не зупиняє нагадування', async (t) => {
  at(t); const w = world('Ціна названа', { lastMineAt: NOON - 30 * H, lastClientAt: NOON - 29 * H, outcome: { kind: 'bye' } });
  assert.equal(await stageAfterTick(w), 'remind');
});
test('таймер: питання клієнта лишає картку на етапі', async (t) => {
  at(t); const w = world('Ціна названа', { lastMineAt: NOON - 30 * H, lastClientAt: NOON - 29 * H, outcome: { kind: 'question' } });
  assert.equal(await stageAfterTick(w), 'price');
});
test('таймер: нагадування приходить за 20 год від останнього повідомлення клієнта', async (t) => {
  at(t); const w = world('Ціна названа', { lastMineAt: NOON - 20.5 * H, lastClientAt: NOON - 21 * H, outcome: { kind: 'ours' } });
  assert.equal(await stageAfterTick(w), 'remind');
});
test('таймер: за 10 год ще рано', async (t) => {
  at(t); const w = world('Ціна названа', { lastMineAt: NOON - 9 * H, lastClientAt: NOON - 10 * H, outcome: { kind: 'ours' } });
  assert.equal(await stageAfterTick(w), 'price');
});
test('таймер: уночі картки не рухаються', async (t) => {
  const night = Date.parse('2027-01-05T02:00:00Z'); at(t, night);
  const w = world('Ціна названа', { lastMineAt: night - 30 * H, lastClientAt: night - 31 * H, outcome: { kind: 'ours' } });
  assert.equal(await stageAfterTick(w), 'price');
});
test('таймер: консультація теж іде в нагадування', async (t) => {
  at(t); const w = world('Консультація / бриф', { lastMineAt: NOON - 30 * H, lastClientAt: NOON - 31 * H, outcome: { kind: 'ours' } });
  assert.equal(await stageAfterTick(w), 'remind');
});
test('таймер: давні консультації після оновлення не сиплються всі разом', async (t) => {
  at(t); const w = world('Консультація / бриф', { lastMineAt: NOON - 20 * D, lastClientAt: NOON - 20 * D, outcome: { kind: 'ours' } }, 21 * D);
  assert.equal(await stageAfterTick(w), 'consult');
});
test('таймер: оплаченому клієнту не нагадуємо', async (t) => {
  at(t); const w = world('Виставлено рахунок', { lastMineAt: NOON - 40 * H, lastClientAt: NOON - 41 * H, outcome: { kind: 'ours' }, paidSeen: true });
  assert.equal(await stageAfterTick(w), 'invoice');
});
test('таймер: тому, хто відмовився, не нагадуємо', async (t) => {
  at(t); const w = world('Ціна названа', { lastMineAt: NOON - 40 * H, lastClientAt: NOON - 39 * H, outcome: { kind: 'refuse' }, suggest: 'lost_other' });
  assert.equal(await stageAfterTick(w), 'price');
});

// ---------- Історія ----------
async function history(w, messages) { await w.get('syncFunnel')(false); await w.get('onHistory')({ cardId: 1, messages }); return w.store.funnelState[1]; }
test('історія: «дякую» в «Нагадуванні» не повертає картку на етап', async (t) => {
  at(t); const w = world('Нагадування', { prev: 'price', remindAt: NOON - 5 * H });
  await history(w, [m('Ще думаєте?', NOON - 3 * H), c('Дякую, подумаю', NOON - H)]);
  assert.equal(w.store.funnelCards[1].key, 'remind');
});
test('історія: питання в «Нагадуванні» повертає картку', async (t) => {
  at(t); const w = world('Нагадування', { prev: 'price', remindAt: NOON - 5 * H });
  await history(w, [m('Ще думаєте?', NOON - 3 * H), c('А є чорний колір?', NOON - H)]);
  assert.equal(w.store.funnelCards[1].key, 'price');
});
test('історія: записує, чим закінчилась розмова', async (t) => {
  at(t); const w = world('Консультація / бриф', {});
  const st = await history(w, [m('Вітаю', NOON - 3 * H), c('Прийшло не те худі', NOON - H)]);
  assert.equal(st.outcome.kind, 'complaint'); assert.equal(st.outcome.at, NOON - H);
});
test('«Лишити»: та сама відмова вдруге не пропонується', async (t) => {
  at(t); const w = world('Ціна названа', {});
  const msgs = [m('2450 грн', NOON - 3 * H), c('не актуально', NOON - H)];
  assert.equal((await history(w, msgs)).suggest, 'lost_other');
  await w.get('dismissSuggest')(1);
  assert.equal((await history(w, msgs)).suggest, null);
});
test('«Лишити»: оплата вдруге не пропонується після нового повідомлення', async (t) => {
  at(t); const w = world('Виставлено рахунок', {});
  const msgs = [m('Замовлення прийнято!', NOON - 3 * H)];
  assert.equal((await history(w, msgs)).suggest, 'paid');
  await w.get('dismissSuggest')(1);
  assert.equal((await history(w, [...msgs, m('Гарного дня', NOON - H)])).suggest, null);
});
test('картки: читає більше ніж 200', async () => {
  const cards = Array.from({ length: 430 }, (_, i) => ({ id: i + 1, title: 'К' + i, status_id: 101, products: [], created_at: stamp(Date.now()) }));
  const w = load({ cards }); await w.get('syncFunnel')(false);
  assert.equal(Object.keys(w.store.funnelCards).length, 430);
});
test('таймер: після «Уже відповів» питання більше не тримає картку', async (t) => {
  at(t); const w = world('Ціна названа', { lastMineAt: NOON - 30 * H, lastClientAt: NOON - 29 * H, handledAt: NOON - 28 * H, outcome: { kind: 'question', at: NOON - 29 * H } });
  assert.equal(await stageAfterTick(w), 'remind');
});
test('розширення: відкритий чат з «дякую» не виймає картку з «Нагадування»', async (t) => {
  at(t); const w = world('Нагадування', { prev: 'price' });
  const open = (text) => w.get('onChatOpen')({ name: 'Тест', lastIsClient: true, mine: [], client: [{ text }] });
  await open('Дякую, подумаю'); assert.equal(w.store.funnelCards[1].key, 'remind');
  await open('А чорне є?'); assert.equal(w.store.funnelCards[1].key, 'price');
});
test('етап: отримані 300 грн є початком ескізу, як і давні 200', () => {
  assert.ok(mine('300 грн отримав, дякую').includes('sketch')); assert.ok(mine('200 грн отримав, дякую').includes('sketch'));
});
