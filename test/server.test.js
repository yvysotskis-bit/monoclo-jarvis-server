// Увесь сервер від запуску до ранкового списку, з підміненою мережею.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), os = require('os'), path = require('path');
const { spawn } = require('child_process');
const H = 3600000;
const st = (ms) => new Date(Date.now() - ms).toISOString().slice(0, 19).replace('T', ' ');
const TITLES = ['Новий', 'Консультація / бриф', 'Ціна названа', 'Ескіз у роботі', 'Ескіз надіслано', 'Виставлено рахунок', 'Нагадування', 'Оплачено', 'Інше', 'Ігнор'];
const wait = async (f, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } throw new Error('не дочекались'); };

test('сервер: скарга, питання, оплата і «дякую» потрапляють у правильні місця', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-'));
  const f = (n) => path.join(dir, n);
  const card = (id, name, stage) => ({ id, title: 'Чат з ' + name, status_id: 100 + stage, products: [], contact: { client_id: id }, created_at: st(90 * H), status_changed_at: st(90 * H) });
  const msg = (client, text, h) => ({ direction: client ? 'incoming' : 'outgoing', user_id: client ? null : 5, text, created_at: st(h * H) });
  fs.writeFileSync(f('data.json'), JSON.stringify({
    statuses: TITLES.map((title, i) => ({ id: 100 + i, title })),
    cards: [card(1, 'Альфа', 1), card(2, 'Бета', 2), card(3, 'Гамма', 5), card(4, 'Дельта', 2)],
    messages: { 1: [msg(0, 'Вітаю', 60), msg(1, 'Прийшов не той розмір', 50)], 2: [msg(0, 'Худі 2450 грн', 80), msg(1, 'А чорне є?', 70)], 3: [msg(0, 'Замовлення прийнято!', 40)], 4: [msg(0, 'Худі 2450 грн', 30), msg(1, 'Дякую', 29)] }
  }));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const env = { PATH: process.env.PATH, PORT: String(port), DATA_DIR: f('state'), FAKE_DATA: f('data.json'), FAKE_OUT: f('out'), FAKE_PRESS: f('press'), KEYCRM_API_KEY: 'x', KEYCRM_USER: 'u', KEYCRM_PASS: 'p', TG_BOT_TOKEN: 't', TG_CHAT_ID: '7', BRIEF_TIME: '00:00', JARVIS_TOKEN: 'sekret' };
  fs.writeFileSync(f('out'), '');
  const p = spawn(process.execPath, ['-r', path.join(__dirname, 'fake-net.js'), path.join(__dirname, '..', 'index.js')], { env });
  let logs = ''; p.stdout.on('data', (d) => { logs += d; }); p.stderr.on('data', (d) => { logs += d; });
  t.after(() => p.kill());
  const page = async (h = {}) => (await fetch(`http://127.0.0.1:${port}/`, { headers: h })).json();
  await wait(() => /cycle (ok|error)/.test(logs)); assert.match(logs, /cycle ok/, logs);
  assert.doesNotMatch(logs, /Альфа|Бета|Гамма|Дельта/, 'імена клієнтів у журналі');
  const state = await wait(() => { try { const s = JSON.parse(fs.readFileSync(path.join(f('state'), 'state.json'), 'utf8')); return s.funnelState && s.funnelState[4] && s; } catch (_) { return null; } });
  assert.equal(state.funnelState[1].outcome.kind, 'complaint');
  assert.equal(state.funnelState[2].outcome.kind, 'question');
  assert.equal(state.funnelState[3].suggest, 'paid');
  assert.equal(state.funnelState[4].outcome.kind, 'bye');
  const open = await page();
  assert.equal(open.cards, 4); assert.equal(open.autoCards, undefined); assert.equal(open.health, undefined);
  assert.ok((await page({ 'x-jarvis-token': 'sekret' })).autoCards);
  // Кнопка «уже відповів» прибирає лише свій рядок.
  const kb = [[{ text: 'a', callback_data: 'wd:2' }], [{ text: 'b', callback_data: 'wd:1' }]];
  fs.writeFileSync(f('press'), JSON.stringify({ update_id: 1, callback_query: { id: 'q', data: 'wd:2', message: { message_id: 3, chat: { id: 7 }, reply_markup: { inline_keyboard: kb } } } }));
  const sent = () => fs.readFileSync(f('out'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  const edit = await wait(() => sent().find((x) => x.tg === 'editMessageReplyMarkup'));
  assert.deepEqual(edit.body.reply_markup.inline_keyboard, [kb[1]]);
});
