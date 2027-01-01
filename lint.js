// J.A.R.V.I.S · перевірка чернетки за правилами скрипту перед показом.
// Спільна для серверних чернеток і тестового набору (npm run eval).
'use strict';

const RULES = [
  { id: 'placeholder', test: (t) => /\[(дата|номер|ім'я|сума)\]/i.test(t), msg: 'лишився шаблонний пропуск [дата]/[номер]' },
  { id: 'free_ship', test: (t) => /безкоштовн\S*\s+доставк|доставк\S*\s+безкоштовн/i.test(t), msg: 'згадано безкоштовну доставку' },
  { id: 'dash', test: (t) => /[—–]/.test(t), msg: 'довге тире' },
  { id: 'russian', test: (t) => /[ыэъё]/i.test(t), msg: 'російські літери' },
  { id: 'question', test: (t) => !/\?\s*[^?]{0,60}$/.test(t.replace(/\[уточнити[^\]]*\]/gi, '').trim()), msg: 'немає питання наприкінці' },
  { id: 'old_prepay', test: (t) => /передоплат\S*[^.!?\d]{0,25}200\s*грн/i.test(t), msg: 'передоплата тепер 300 грн, а не 200' },
  { id: 'emoji', test: (t) => (t.match(/\p{Extended_Pictographic}/gu) || []).length > 3, msg: 'забагато емодзі' },
  { id: 'donate', test: (t) => /донат|ЗСУ|збір на/i.test(t), msg: 'згадано донати чи збори' },
  { id: 'we_actions', test: (t) => /(^|[^\p{L}])ми\s+(передамо|надішлемо|перевіримо|відправимо|оформимо)/iu.test(t), msg: '«ми» замість «я» про власні дії' }
];

// Контекстні правила: залежать від того, про що розмова.
function contextRules(t, ctx = {}) {
  const out = [];
  // Післяплату для свого принта пропонувати не можна; фраза «післяплати немає / тільки передоплата» допустима.
  if (ctx.customPrint) {
    const re = /післяплат|накладен\S*\s+плат|оплат\S*\s+(на\s+пошті|при\s+отриманні)/gi;
    let m, offer = false;
    while ((m = re.exec(t))) { const before = t.slice(Math.max(0, m.index - 35), m.index); const after = t.slice(m.index, m.index + m[0].length + 25); const neg = /(^|[^\p{L}])(не|без|ні|тільки|лише|немає|нема)([^\p{L}]|$)/iu; if (!neg.test(before) && !/\S*\s+(немає|нема|не\s)/iu.test(after)) offer = true; }
    if (offer) out.push({ id: 'cod_custom', msg: 'післяплата для свого принта' });
  }
  // За скриптом дозволено лише промокод -10% за фото або відгук (так само, як у розширенні).
  const forReview = /10\s?%[\s\S]{0,120}(фото|відгук)|(фото|відгук)[\s\S]{0,120}10\s?%/i.test(t);
  if (/знижк|-\s?\d+\s?%|промокод/i.test(t) && !forReview && !/\[уточнити/i.test(t)) out.push({ id: 'discount', msg: 'знижка без погодження' });
  if (/(сьогодні|завтра)\s+(відправ|надішл|буде готов)/i.test(t) && !/\[уточнити/i.test(t)) out.push({ id: 'urgent', msg: 'обіцянка терміну без підтвердження' });
  const prices = (t.match(/\b\d[\d\s]{2,5}(?=\s*(грн|₴))/g) || []).map((x) => Number(x.replace(/\s/g, '')));
  const known = new Set([1450, 2450, 950, 1350, 1550, 1899, 999, 300, 299, 200, 150, 817, 490, 350, 245, 483, 290, 207, 145]);
  const odd = prices.filter((p) => !known.has(p));
  if (odd.length && !ctx.catalogPrices) out.push({ id: 'price', msg: `неперевірена ціна ${odd.join(', ')} грн` });
  return out;
}

function lint(text, ctx) {
  const t = String(text || '');
  return RULES.filter((r) => r.test(t)).map(({ id, msg }) => ({ id, msg })).concat(contextRules(t, ctx));
}

// Наскільки менеджер змінив чернетку перед відправкою: 0 — без правок, 1 — переписано повністю.
function words(t) { return String(t || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter(Boolean); }
function editRatio(draft, sent) {
  const a = words(draft), b = words(sent);
  if (!a.length && !b.length) return 0;
  // Відстань Левенштейна по словах.
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return Math.min(1, prev[b.length] / Math.max(a.length, b.length));
}
const editBucket = (r) => (r <= 0.05 ? 'asis' : r <= 0.4 ? 'light' : 'rewritten');

module.exports = { lint, editRatio, editBucket };
