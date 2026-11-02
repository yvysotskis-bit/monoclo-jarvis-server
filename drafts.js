// J.A.R.V.I.S · чернетки на сервері і вимірювання їхньої якості.
// 1) Чернетка для відповіді з телефона: клієнт чекає → у Telegram приходить готовий текст.
// 2) Показник «надіслано без правок»: кожну чернетку (серверну або з розширення через POST /drafts)
//    звіряємо з тим, що менеджер реально надіслав у цей чат.
// 3) Прості задачі (тип ситуації) віддаємо швидкій моделі; незмінну частину запиту (скрипт) кешуємо.
'use strict';
const fs = require('fs');
const path = require('path');
const { lint, editRatio, editBucket } = require('./lint');

const DAY = 86400000;
const KINDS = ['розмір', 'ціна', 'ескіз', 'оплата', 'доставка', 'обмін', 'каталог', 'інше'];

module.exports = function makeDrafts(ctx) {
  const { store, persist, log } = ctx;
  const ENV = process.env;
  const KEY = (ENV.ANTHROPIC_API_KEY || '').trim();
  const DRAFT_MODEL = (ENV.DRAFT_MODEL || 'claude-sonnet-5-5').trim();
  const FAST_MODEL = (ENV.FAST_MODEL || 'claude-haiku-5-5').trim();
  const status = { on: !!KEY, made: 0, lastError: null, cacheRead: 0, cacheWrite: 0, inputTokens: 0, outputTokens: 0 };

  // ---------- Скрипт: єдине джерело правил ----------
  const SCRIPT_FILE = path.join(__dirname, 'script', 'monoclo-script.md');
  let scriptMem = { at: 0, text: '' };
  // Головне джерело — «мозок» у @monoclo_store_bot (той самий скрипт, що в розширенні, з правилами з «Запам'ятати»).
  // Файл script/monoclo-script.md — запасний, якщо бот недоступний або BRAIN_URL не задано.
  const BRAIN_URL = (ENV.BRAIN_URL || '').trim().replace(/\/+$/, '').replace(/\/brain$/, '');
  const BRAIN_TOKEN = (ENV.BRAIN_TOKEN || '').trim();
  let brain = { at: 0, text: '', busy: false };
  status.scriptSource = BRAIN_URL ? 'brain' : 'file';
  async function refreshBrain() {
    if (!BRAIN_URL || !BRAIN_TOKEN || brain.busy || Date.now() - brain.at < 15 * 60000) return;
    brain.busy = true;
    try {
      const r = await fetch(BRAIN_URL + '/brain', { headers: { 'X-Brain-Token': BRAIN_TOKEN } });
      const d = await r.json().catch(() => null);
      const t = d && d.docs && d.docs.script && d.docs.script.data;
      if (typeof t === 'string' && t.trim().length > 500) { brain.text = t; status.scriptFrom = 'brain'; }
      else status.scriptFrom = 'file (у боті скрипт порожній)';
    } catch (e) { status.scriptFrom = 'file (бот недоступний: ' + e.message + ')'; }
    brain.at = Date.now(); brain.busy = false;
  }
  function script() {
    refreshBrain();
    if (brain.text) return brain.text;
    try {
      const st = fs.statSync(SCRIPT_FILE);
      if (st.mtimeMs !== scriptMem.at) scriptMem = { at: st.mtimeMs, text: fs.readFileSync(SCRIPT_FILE, 'utf8') };
    } catch (e) { log('script', e.message); }
    return scriptMem.text;
  }
  function rules() {
    const extra = Object.values(store.scriptRules || {}).map((r) => `- ${r.text}`);
    return extra.length ? `${script()}\n\n## Нові правила (додані через J.A.R.V.I.S, перенести в скрипт)\n${extra.join('\n')}` : script();
  }

  // ---------- Claude API ----------
  async function claude({ model, system, messages, max = 900 }) {
    if (!KEY) throw new Error('Немає ANTHROPIC_API_KEY.');
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: max, system, messages })
    });
    const d = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`Claude ${res.status}: ${(d && d.error && d.error.message) || ''}`);
    const u = d.usage || {};
    status.inputTokens += u.input_tokens || 0; status.outputTokens += u.output_tokens || 0;
    status.cacheRead += u.cache_read_input_tokens || 0; status.cacheWrite += u.cache_creation_input_tokens || 0;
    return (d.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
  }

  const fmtMsg = (m) => `${m.mine === false ? 'Клієнт' : m.sender ? 'Менеджер' : 'Бот'}: ${m.text || (m.img ? '[фото]' : '')}`;
  const transcript = (msgs, n = 30) => msgs.slice(-n).filter((m) => m.text || m.img).map(fmtMsg).join('\n');

  // Тип ситуації швидкою моделлю: для статистики правок і порад «де J.A.R.V.I.S слабкий».
  async function classify(msgs) {
    const last = msgs.filter((m) => m.mine === false).slice(-3).map((m) => m.text).join(' ').slice(0, 600);
    if (!last.trim()) return 'інше';
    if (!KEY) return guessKind(last);
    try {
      const out = await claude({
        model: FAST_MODEL, max: 10,
        system: `Визнач тему повідомлення клієнта магазину одягу. Відповідай одним словом зі списку: ${KINDS.join(', ')}.`,
        messages: [{ role: 'user', content: last }]
      });
      const k = KINDS.find((x) => out.toLowerCase().includes(x));
      return k || guessKind(last);
    } catch (e) { return guessKind(last); }
  }
  function guessKind(t) {
    if (/зріст|вага|розмір|\b(xs|s|m|l|xl|xxl)\b|сяде/i.test(t)) return 'розмір';
    if (/скільки|ціна|вартість|коштує|дорого/i.test(t)) return 'ціна';
    if (/ескіз|макет|принт|фото авто/i.test(t)) return 'ескіз';
    if (/оплат|карт|реквізит|частин|квитанц/i.test(t)) return 'оплата';
    if (/доставк|пошт|ттн|відділен|посилк/i.test(t)) return 'доставка';
    if (/обмін|поверн/i.test(t)) return 'обмін';
    return 'інше';
  }

  async function makeDraft(card, msgs, { variant = 0 } = {}) {
    const k = ctx.kyivParts(Date.now());
    const system = [
      { type: 'text', text: rules(), cache_control: { type: 'ephemeral' } },
      { type: 'text', text: `Зараз ${k.day} ${String(k.h).padStart(2, '0')}:${String(k.m).padStart(2, '0')} за Києвом. Напиши ОДНЕ готове повідомлення клієнту від імені Юрія, без пояснень і лапок. Якщо бракує фактів, вставляй [уточнити: що саме].${variant ? ' Дай інший варіант, ніж зазвичай: інша структура і перше речення.' : ''}` }
    ];
    const text = await claude({
      model: DRAFT_MODEL, system,
      messages: [{ role: 'user', content: `Картка: ${card.title || ''}\nЕтап воронки: ${card.key || '?'}\n\nПереписка (останні повідомлення):\n${transcript(msgs)}\n\nНапиши наступне повідомлення менеджера.` }]
    });
    status.made++;
    const customPrint = /свій принт|ескіз|індивідуальн/i.test(transcript(msgs, 60)) || ['price', 'sketch', 'sketch_sent', 'invoice'].includes(card.key);
    return { text, issues: lint(text, { customPrint }) };
  }

  // ---------- Облік чернеток і правок ----------
  function remember(cardId, text, src, kind) {
    const all = store.drafts || (store.drafts = {});
    (all[cardId] = all[cardId] || []).push({ at: Date.now(), text: String(text).slice(0, 3000), src, kind: kind || null });
    all[cardId] = all[cardId].slice(-5);
    persist();
  }

  // Зіставлення: перше повідомлення менеджера після чернетки (до 3 годин) — це те, що пішло клієнту.
  function measure(cardId, msgs) {
    const all = store.drafts || {};
    const list = all[cardId];
    if (!list || !list.length) return;
    const stats = store.draftStats || (store.draftStats = []);
    const keep = [];
    for (const d of list) {
      const sent = msgs.find((m) => m.mine === true && m.sender && m.at > d.at - 60000 && m.at < d.at + 3 * 3600000 && m.text);
      if (sent) {
        const r = editRatio(d.text, sent.text);
        stats.push({ at: sent.at, src: d.src, kind: d.kind || 'інше', ratio: Math.round(r * 100) / 100 });
      } else if (Date.now() - d.at > 3 * 3600000) {
        stats.push({ at: d.at, src: d.src, kind: d.kind || 'інше', ratio: null });   // не використали
      } else keep.push(d);
    }
    if (keep.length) all[cardId] = keep; else delete all[cardId];
    const cut = Date.now() - 90 * DAY;
    store.draftStats = stats.filter((s) => s.at > cut).slice(-4000);
    persist();
  }

  function report(days = 7) {
    const since = Date.now() - days * DAY;
    const rows = (store.draftStats || []).filter((s) => s.at >= since);
    if (!rows.length) return '';
    const own = rows.filter((s) => s.own).length;
    const used = rows.filter((s) => s.ratio != null && !s.own);
    const b = { asis: 0, light: 0, rewritten: 0 };
    for (const s of used) b[editBucket(s.ratio)]++;
    const pct = (n) => (used.length ? Math.round(100 * n / used.length) : 0);
    const lines = [`✍️ <b>Чернетки за ${days} днів:</b> ${rows.length}, надіслано ${used.length} · без правок ${pct(b.asis)}% · дрібні правки ${pct(b.light)}% · переписано ${pct(b.rewritten)}%`];
    // Де найбільше переписуєте: теми з найвищою середньою часткою правок.
    const byKind = {};
    for (const s of used) (byKind[s.kind] = byKind[s.kind] || []).push(s.ratio);
    const weak = Object.entries(byKind).filter(([, a]) => a.length >= 3).map(([k, a]) => [k, a.reduce((x, y) => x + y, 0) / a.length, a.length]).sort((a, b2) => b2[1] - a[1]).slice(0, 3);
    if (weak.length) lines.push('Найбільше правок: ' + weak.map(([k, avg, n]) => `${k} ${Math.round(avg * 100)}% (${n})`).join(' · '));
    const src = {}; for (const s of used) src[s.src] = (src[s.src] || 0) + 1;
    lines.push('Джерела: ' + Object.entries(src).map(([k, n]) => `${k === 'ext' ? 'розширення' : 'телефон'} ${n}`).join(' · ') + (own ? ` · написано самим без чернетки: ${own}` : ''));
    if (status.cacheRead + status.cacheWrite) lines.push(`Кеш скрипту: ${Math.round(100 * status.cacheRead / (status.cacheRead + status.cacheWrite + status.inputTokens))}% токенів запиту з кешу`);
    return lines.join('\n');
  }

  // Пара «чернетка → надіслано» з розширення (у момент відправки): одразу в статистику.
  function recordEdit({ draft, sent, client }) {
    const stats = store.draftStats || (store.draftStats = []);
    const ratio = draft ? Math.round(editRatio(draft, sent) * 100) / 100 : 1;
    stats.push({ at: Date.now(), src: 'ext', kind: guessKind(String(client || '') + ' ' + String(sent || '')), ratio, own: !draft });
    store.draftStats = stats.slice(-4000);
    persist();
    return ratio;
  }

  return { status, script, rules, recordEdit, refreshBrain, claude, classify, makeDraft, remember, measure, report, transcript };
};
