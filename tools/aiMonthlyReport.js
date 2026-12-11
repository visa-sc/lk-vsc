// Ежемесячная сводка расходов Claude API по сервисам — накопленным итогом с августа 2026.
// Просьба Андрея 10.12.2026: «каждый первый понедельник месяца в 9 утра».
//
//   node tools/aiMonthlyReport.js            — обновить архив и отправить письмо (cron, первый пн 08:30 МСК)
//   node tools/aiMonthlyReport.js --update   — только обновить архив, без письма (cron ежедневно)
//   node tools/aiMonthlyReport.js --dry      — показать таблицу в консоли, ничего не писать
//
// Деньги считает ai-balance.spendByMonth() — тот же разбор, что у сторожа баланса.
// Журнал шлюза (.engineBudget.json) хранит только 90 дней, поэтому закрытые месяцы
// замораживаются в своём архиве .aiMonthly.json: месяц перезаписывается, только пока
// он целиком лежит в журнале шлюза, потом остаётся как был.
// Август и 1–10 сентября 2026 занесены в архив вручную 10.12 из копии
// .engineBudget.json.bak-20261005-sonnet-price (до правки цен Sonnet — немного завышены).
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env"), quiet: true });
const fs = require("fs");
const path = require("path");
const ROOT = path.join(__dirname, "..");
const ARCHIVE = path.join(ROOT, ".aiMonthly.json");
const BUDGET = path.join(ROOT, ".engineBudget.json");
const TO = "director@visa-sc.ru";
const START = "2026-08";
const RUB = Number(process.env.TRANSLATE_USD_RUB || 80);

// Мелкие технические метки сводим в понятные строки; новый сервис без строки здесь
// всё равно появится — под своей технической меткой.
const GROUP = {
  translate: "Переводы", cq: "Прослушка (Катя)", vsc_radar: "Радар /vsc", support: "Поддержка eSIM",
  kate_helper: "Робот «Помощники»", chat: "ИИ-чат",
  scanner: "Сканер паспортов", kate_scanner: "Сканер паспортов",
  "musor-check": "Проверка «Мусора» в amo", musor_check: "Проверка «Мусора» в amo",
  site_alt: "Описания картинок сайтов",
  "model-eval": "Служебные проверки моделей", "model-audit": "Служебные проверки моделей",
  healthcheck: "Служебные проверки моделей", service: "Служебные проверки моделей", audit: "Служебные проверки моделей",
};
const ORDER = ["Переводы", "Прослушка (Катя)", "Радар /vsc", "Поддержка eSIM", "Робот «Помощники»", "ИИ-чат",
  "Служебные проверки моделей", "Сканер паспортов", "Проверка «Мусора» в amo", "Описания картинок сайтов"];
const MON = ["янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];

function mskNow() { return new Date(Date.now() + 3 * 3600e3); }
function ym(d) { return d.toISOString().slice(0, 7); }
function readJson(p, dflt) { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch (_) { return dflt; } }
function monthsFrom(a, bExcl) {
  const out = []; let [y, m] = a.split("-").map(Number);
  for (;;) { const k = y + "-" + String(m).padStart(2, "0"); if (k >= bExcl) break; out.push(k); if (++m > 12) { m = 1; y++; } }
  return out;
}
function title(k) { const [y, m] = k.split("-"); return MON[m - 1] + (y !== "2026" ? " " + y.slice(2) : ""); }

function updateArchive(write) {
  const arch = readJson(ARCHIVE, { months: {} });
  const days = Object.keys((readJson(BUDGET, {}).days) || {}).sort();
  const oldest = days[0] || "9999";
  const cur = ym(mskNow());
  const live = require(path.join(ROOT, "ai-balance.js")).spendByMonth();
  for (const k of monthsFrom(START, cur)) {
    if (k + "-01" < oldest) continue;           // начало месяца уже вычищено из журнала — держим архив
    const m = live[k]; if (!m) continue;
    const svc = {};
    for (const [id, v] of Object.entries(m.svc || {})) {
      const g = GROUP[id] || id;
      svc[g] = Math.round(((svc[g] || 0) + (v.usd || 0)) * 100) / 100;
    }
    arch.months[k] = { svc, at: new Date().toISOString() };
  }
  if (write) fs.writeFileSync(ARCHIVE, JSON.stringify(arch, null, 1));
  return arch;
}

function build(arch) {
  const months = monthsFrom(START, ym(mskNow())).filter((k) => arch.months[k]);
  const names = new Set();
  months.forEach((k) => Object.entries(arch.months[k].svc).forEach(([n, v]) => { if (v >= 0.005) names.add(n); }));
  const rows = [...names].sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99));
  const f = (v) => (v < 0.005 ? "—" : "$" + v.toFixed(2));
  const td = 'style="padding:5px 9px;border-bottom:1px solid #e5e7eb;text-align:right;white-space:nowrap"';
  const tl = 'style="padding:5px 9px;border-bottom:1px solid #e5e7eb;text-align:left"';
  const val = (k, n) => arch.months[k].svc[n] || 0;
  let h = '<tr><th ' + tl + '>Сервис</th>' + months.map((k) => "<th " + td + ">" + title(k) + "</th>").join("") + "<th " + td + ">Итого</th></tr>";
  const txt = [];
  for (const n of rows) {
    const vs = months.map((k) => val(k, n)); const s = vs.reduce((a, b) => a + b, 0);
    h += "<tr><td " + tl + ">" + n + "</td>" + vs.map((v) => "<td " + td + ">" + f(v) + "</td>").join("") + "<td " + td + "><b>" + f(s) + "</b></td></tr>";
    txt.push(n.padEnd(28) + vs.map((v) => f(v).padStart(9)).join("") + f(s).padStart(10));
  }
  const tot = months.map((k) => rows.reduce((a, n) => a + val(k, n), 0));
  const all = tot.reduce((a, b) => a + b, 0);
  let acc = 0; const cum = tot.map((v) => (acc += v));
  h += '<tr style="font-weight:700"><td ' + tl + ">Всего за месяц</td>" + tot.map((v) => "<td " + td + ">" + f(v) + "</td>").join("") + "<td " + td + ">" + f(all) + "</td></tr>";
  h += '<tr style="color:#555"><td ' + tl + ">Накопленным итогом</td>" + cum.map((v) => "<td " + td + ">" + f(v) + "</td>").join("") + "<td " + td + "></td></tr>";
  txt.push("ВСЕГО".padEnd(28) + tot.map((v) => f(v).padStart(9)).join("") + f(all).padStart(10));
  const last = months[months.length - 1];
  const rub = Math.round(all * RUB / 1000) * 1000;
  const html = '<div style="font-family:-apple-system,Arial,sans-serif;font-size:14px;line-height:1.45;color:#1a1d24;max-width:760px;">' +
    "<p><b>Расходы Claude API по сервисам, " + title(months[0]) + " – " + title(last) + ", $</b></p>" +
    '<table style="border-collapse:collapse;font-size:13px">' + h + "</table>" +
    '<p style="font-size:13px;color:#555">Только закрытые месяцы. С августа всего ' + f(all) + ", это около " +
    rub.toLocaleString("ru-RU") + " ₽ по курсу " + RUB + ".<br>Прослушка посчитана по ценам Кати, а они намеренно завышены. " +
    "Август и 1–10 сентября взяты из резервной копии, поэтому приблизительно.</p></div>";
  return { html, txt: txt.join("\n"), last };
}

(async () => {
  const dry = process.argv.includes("--dry");
  const onlyUpdate = process.argv.includes("--update");
  const arch = updateArchive(!dry);
  if (onlyUpdate) return;
  const r = build(arch);
  if (dry) { console.log(r.txt); return; }
  const { sendMail } = require(path.join(ROOT, "mail.js"));
  const res = await sendMail({ to: TO, replyTo: TO, subject: "Расходы Claude API по сервисам — по " + title(r.last) + " включительно", html: r.html });
  console.log(new Date().toISOString(), "aiMonthlyReport", JSON.stringify(res));
})().catch((e) => { console.error(new Date().toISOString(), "aiMonthlyReport", e.message); process.exit(1); });
