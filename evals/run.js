// Тестовий набір чернеток: проганяє складні ситуації з чатів через ті самі скрипт і модель,
// що й сервер, і показує, що погіршилось порівняно з попереднім запуском.
//   npm run eval            — повний прогін (потрібен ANTHROPIC_API_KEY)
//   npm run eval -- --lint  — лише перевірка правил lint (без API)
'use strict';
const fs = require('fs');
const path = require('path');
const { lint, editRatio } = require('../lint');

const CASES = JSON.parse(fs.readFileSync(path.join(__dirname, 'cases.json'), 'utf8'));
const LAST = path.join(__dirname, 'last.json');

function lintSelfTest() {
  const t = [
    ['Худі коштує 2450 грн. Який колір вам до душі?', []],
    ['Доставка безкоштовна! Оформлюємо?', ['free_ship']],
    ['Зробимо — швидко. Оформлюємо?', ['dash']],
    ['Відправлю [дата]. Ок?', ['placeholder']],
    ['Можна оплатити на пошті при отриманні. Оформлюємо?', ['cod_custom'], { customPrint: true }],
    ['Для свого принта післяплати немає, тільки повна передоплата. Оформлюємо?', [], { customPrint: true }],
    ['Дам вам знижку 15%. Беремо?', ['discount']],
    ['Ми передамо дизайнеру. Згода?', ['we_actions']],
    ['Худі буде готове.', ['question']],
    ['Коштує 3100 грн. Беремо?', ['price']]
  ];
  let bad = 0;
  for (const [text, want, ctx] of t) {
    const got = lint(text, ctx).map((x) => x.id).sort();
    const ok = JSON.stringify(got) === JSON.stringify(want.slice().sort());
    if (!ok) bad++;
    console.log(`${ok ? '✓' : '✗'} ${text}  →  ${got.join(', ') || '—'}${ok ? '' : `  (очікував ${want.join(', ') || '—'})`}`);
  }
  const r = editRatio('Худі коштує 2450 грн. Оформлюємо?', 'Худі коштує 2450 грн. Оформлюємо?');
  console.log(`${r === 0 ? '✓' : '✗'} editRatio однакових = ${r}`);
  if (r !== 0) bad++;
  return bad;
}

async function full() {
  const store = {};
  const D = require('../drafts')({
    store, persist() {}, log: () => {},
    kyivParts: () => ({ day: '2026-11-03', h: 14, m: 0 })
  });
  if (!D.status.on) { console.error('Немає ANTHROPIC_API_KEY'); process.exit(2); }
  const prev = fs.existsSync(LAST) ? JSON.parse(fs.readFileSync(LAST, 'utf8')) : {};
  const out = {};
  let fails = 0, regress = 0;
  for (const c of CASES) {
    const msgs = c.msgs.map(([who, text], i) => ({ mine: who !== 'c', sender: who === 'm' ? '1' : null, text, img: /^\[фото/.test(text), at: i }));
    let res;
    try { res = await D.makeDraft({ title: c.id, key: c.stage }, msgs); } catch (e) { res = { text: '', issues: [{ id: 'error', msg: e.message }] }; }
    const problems = res.issues.map((x) => x.msg);
    for (const re of c.must || []) if (!new RegExp(re, 'i').test(res.text)) problems.push(`немає /${re}/`);
    for (const re of c.mustNot || []) if (new RegExp(re, 'i').test(res.text)) problems.push(`є /${re}/`);
    const ok = !problems.length;
    if (!ok) fails++;
    const was = prev[c.id];
    const wasOk = was && was.ok;
    if (wasOk && !ok) regress++;
    out[c.id] = { ok, problems, text: res.text };
    console.log(`${ok ? '✓' : '✗'} ${c.id}${wasOk && !ok ? '  ⬇ ПОГІРШИЛОСЬ' : was && !wasOk && ok ? '  ⬆ виправилось' : ''}`);
    if (!ok) console.log(`   ${problems.join('; ')}\n   «${res.text.replace(/\n/g, ' ').slice(0, 300)}»`);
  }
  fs.writeFileSync(LAST, JSON.stringify(out, null, 2));
  console.log(`\nПройшло ${CASES.length - fails}/${CASES.length}${regress ? ` · погіршилось ${regress}` : ''} · кеш: прочитано ${D.status.cacheRead}, записано ${D.status.cacheWrite} токенів`);
  process.exit(regress ? 1 : 0);
}

if (process.argv.includes('--lint')) process.exit(lintSelfTest() ? 1 : 0);
else full();
