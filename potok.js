// ═══════════════════════════════════════════════════════════════════════════
// P&L «Потока» Екатерины Зайцевой (work.voyotravel.ru) → расходы для /vsc.
//
// С сентября 2026 учёт расходов ведётся в «Потоке», Платрум за сентябрь пустой
// (решение Андрея 06.10.2026 — «бери теперь из Катиного блока»). Отсюда берём:
//   • «Сборы» — расход в блок «Запас на сборы»;
//   • «Маркетинг» — доп. расходы для CPL и ДРР с учётом доп. расходов: ВЕСЬ маркетинг,
//     кроме крупных платежей Директа — свыше 200 000 ₽ (правило Андрея 06.10.2026: они и
//     так сидят в CPL как реклама). Мелкие пополнения Директа под другие каналы и любые
//     платежи Яндексу до 200 000 — это доп. расходы, в какой бы статье ни лежали.
// Сверено с Платрумом на июле и августе: сборы расходятся на 360–410 ₽ в месяц,
// «ФОТ Маркетинг» за август — 465 255 ₽, ровно как в листе KPI.
//
// Читаем её же отчёт через её сервис (127.0.0.1:3002, /api/potok/pnl?m=ГГГГ-ММ)
// служебным админ-входом: её модуль пускает его как наблюдателя director@ (только
// просмотр, правка 06.10.2026 в её potok-api.js). Её файлы напрямую не трогаем —
// модуль «Потока» при загрузке пишет свои файлы. Кэш 6 ч + снимок на диске.
// ═══════════════════════════════════════════════════════════════════════════
const fs = require("fs");
const path = require("path");
const http = require("http");

const FILE = path.join(__dirname, ".vscPotok.json");
const TTL = 6 * 3600 * 1000;
const FROM_YM = "2026-09";                             // с этого месяца «Поток» — источник сборов и доп. маркетинга
const FETCH_FROM_YM = "2026-08";                       // а читаем с августа: блоку ваучеров нужен и август
const DIRECT_BIG = 200000;                             // платёж Директа крупнее — это реклама, не доп. расход
const HOST = process.env.KATE_PORTAL_HOST || "127.0.0.1";
const PORT = Number(process.env.KATE_PORTAL_PORT || 3002);
const MONF = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
const nameOf = (ym) => MONF[+ym.slice(5, 7) - 1] + " " + ym.slice(0, 4);

let getToken = null;                                   // server.js отдаёт служебный админ-токен
function init(tokenFn) { getToken = tokenFn; }

function apiGet(p, token) {
  return new Promise((resolve, reject) => {
    const r = http.get({ host: HOST, port: PORT, path: p, headers: { Authorization: "Bearer " + token }, timeout: 60000 }, (x) => {
      let b = ""; x.on("data", (d) => (b += d));
      x.on("end", () => {
        let j = null; try { j = JSON.parse(b); } catch (_) { return reject(new Error("«Поток» ответил не JSON (HTTP " + x.statusCode + ")")); }
        if (x.statusCode !== 200 || j.error) return reject(new Error("«Поток»: " + (j.error || ("HTTP " + x.statusCode))));
        resolve(j);
      });
    });
    r.on("timeout", () => { r.destroy(new Error("«Поток» не ответил за 60 с")); });
    r.on("error", reject);
  });
}

// Из отчёта месяца — нужные строки. Ищем по ИМЕНИ (как у Платрума): категория
// «Сборы», категория «Маркетинг» и её строки.
function pick(rep) {
  const out = { sbory: null, marketing: null, direct: null, mktFot: null, mktOther: null };
  (rep.steps || []).forEach((st) => (st.cats || []).forEach((c) => {
    const n = String(c.name || "").trim().toLowerCase();
    if (n === "сборы" && out.sbory == null) {
      out.sbory = Math.round(Number(c.sum) || 0);
      // «Ваучер Авиа» — оплата партнёру за авиаваучеры (для «Проверки ваучеров»).
      [].concat(c.rows || [], ...(c.subs || []).map((sb) => sb.rows || [])).forEach((r) => {
        if (/ваучер/i.test(String(r.name || ""))) out.voucherExp = (out.voucherExp || 0) + Math.round(Number(r.sum) || 0);
      });
      if (out.voucherExp == null) out.voucherExp = 0;
      // Строка «ВНЖ» внутри «Сборов» (с сентября 2026: 4,37 / 2,31 / 3,09 млн) — деньги по ВНЖ, их нет
      // в приходе «Запаса на сборы» (они в бюджете). Из расхода блока вычитаем, сумму держим отдельно
      // (аудит 10.12.2026: без неё ноябрь +1,17 млн вместо −1,55 млн).
      let vnj = 0;
      const isVnj = (r) => /^\s*внж\s*$/i.test(String((r && r.name) || ""));
      [].concat(c.rows || [], ...(c.subs || []).map((sb) => sb.rows || [])).forEach((r) => { if (isVnj(r)) vnj += Math.round(Number(r.sum) || 0); });
      if (!vnj) (c.subs || []).forEach((sb) => { if (isVnj(sb)) vnj += Math.round(Number(sb.sum) || 0); });
      out.sboryVnj = vnj;
      out.sbory = out.sbory - vnj;
    }
    if (n === "маркетинг" && out.marketing == null) {
      out.marketing = Math.round(Number(c.sum) || 0);
      out._rows = (c.rows || []).map((r) => ({ id: r.id, name: String(r.name || "") }));
      (c.rows || []).forEach((r) => {
        const rn = String(r.name || "").trim().toLowerCase();
        if (/директ/.test(rn)) out.direct = (out.direct || 0) + Math.round(Number(r.sum) || 0);
        else if (/фот/.test(rn)) out.mktFot = (out.mktFot || 0) + Math.round(Number(r.sum) || 0);
        else out.mktOther = (out.mktOther || 0) + Math.round(Number(r.sum) || 0);
      });
    }
  }));
  // ЗП управляющего директора — НАЧИСЛЕНО за месяц (оклад + бонус), как в письме
  // «закрытие месяца» из «Потока». Не путать с выплаченным в месяце (Андрей 06.10.2026).
  const sal = rep.salaryBlock || {};
  // Для прогноза прибыли (07.10.2026): шаги и категории P&L целиком, итог месяца,
  // налоговый фонд и прибыль до ЗП управляющей — всё, что нужно для расходной части.
  const pl = { steps: {}, cats: {} };
  (rep.steps || []).forEach((st) => {
    const sn = String(st.name || "").trim(); pl.steps[sn] = Math.round(Number(st.sum) || 0);
    (st.cats || []).forEach((c) => {
      const cn = sn + "|" + String(c.name || "").trim();
      pl.cats[cn] = Math.round(Number(c.sum) || 0);
      [].concat(c.rows || [], ...(c.subs || []).map((sb) => sb.rows || [])).forEach((r) => {
        const k = cn + "|" + String(r.name || "").trim(); pl.rows = pl.rows || {}; pl.rows[k] = (pl.rows[k] || 0) + Math.round(Number(r.sum) || 0);
      });
    });
  });
  const fin = rep.final || {};
  pl.tax = Math.round(Number(fin.tax) || 0); pl.ebit = Math.round(Number(fin.ebit) || 0); pl.profit = Math.round(Number(fin.profit) || 0);
  pl.fond = Math.round(Number(sal.fond) || 0); pl.ebitOwn = Math.round(Number(sal.ebitOwn) || 0);
  out.pl = pl;
  if (sal.total != null) { out.mgrAccrued = Math.round(Number(sal.total) * 100) / 100; out.mgrFixed = Number(sal.fixed) || 0; out.mgrBonus = Math.round((Number(sal.bonus) || 0) * 100) / 100; }
  return out;
}
// Крупные платежи Директа за месяц: операции статьи «Яндекс Директ» и платежи Яндексу
// в других строках маркетинга (кроме ФОТ), каждый СВЫШЕ 200 000 ₽.
async function bigDirect(ym, rows, token) {
  let sum = 0; const ops = [];
  for (const r of rows || []) {
    const isDirect = /директ/i.test(r.name);
    if (/фот/i.test(r.name)) continue;
    const res = await apiGet("/api/potok/pnl-rows?m=" + ym + "&art=" + encodeURIComponent(r.id), token);
    const list = Array.isArray(res) ? res : (res.rows || res.list || []);
    (list || []).forEach((o) => {
      const v = Math.abs(Number(o.sum) || 0);
      const yandex = isDirect || /яндекс|yandex/i.test(String(o.cp || o.counterparty || "") + " " + String(o.description || ""));
      if (yandex && v > DIRECT_BIG) { sum += v; ops.push({ date: o.date, sum: Math.round(v), article: r.name }); }
    });
  }
  return { sum: Math.round(sum), ops: ops };
}

let _cache = null, _at = 0, _running = false;
function load() {
  if (_cache) return _cache;
  try { const d = JSON.parse(fs.readFileSync(FILE, "utf8")); if (d && d.months) { _cache = d.months; _at = d.ts || 0; } } catch (_) {}
  return _cache;
}
async function refresh() {
  if (!getToken) throw new Error("«Поток»: не задан служебный вход");
  const token = getToken();
  const now = new Date(Date.now() + 3 * 3600 * 1000);
  const curYm = now.toISOString().slice(0, 7);
  const months = Object.assign({}, load() || {});
  let got = 0, lastErr = null;
  for (let i = 0; i < 36; i++) {
    const d = new Date(Date.UTC(+FETCH_FROM_YM.slice(0, 4), +FETCH_FROM_YM.slice(5, 7) - 1 + i, 1));
    const ym = d.toISOString().slice(0, 7);
    if (ym > curYm) break;
    try {
      const rep = await apiGet("/api/potok/pnl?m=" + ym, token);
      if (rep.month && rep.month !== ym) continue;     // месяца ещё нет в «Потоке» — он отдал другой
      const row = pick(rep);
      const big = await bigDirect(ym, row._rows, token);
      delete row._rows;
      row.bigDirect = big.sum; row.bigDirectOps = big.ops;
      // Доп. расходы на маркетинг = весь «Маркетинг» минус крупные платежи Директа.
      row.extra = row.marketing != null ? row.marketing - big.sum : null;
      months[nameOf(ym)] = Object.assign(row, { ym: ym, at: Date.now() });
      got++;
    } catch (e) { lastErr = e; console.error("POTOK " + ym + ":", e.message); }
  }
  // Ни один месяц не пришёл — это сбой доступа, а не пустой «Поток». Прежние цифры
  // остаются в снимке, сторож в server.js пишет директору.
  if (!got && lastErr) throw lastErr;
  _cache = months; _at = Date.now();
  try { fs.writeFileSync(FILE, JSON.stringify({ ts: _at, months: months }), "utf8"); } catch (e) { console.error("savePotok:", e.message); }
  console.log("POTOK: P&L обновлён, месяцев " + Object.keys(months).length);
  return months;
}
// Тёплое отдаём сразу, свежее тянем фоном.
function warm() {
  const c = load();
  if ((!c || (Date.now() - _at) > TTL) && !_running) {
    _running = true;
    refresh().catch((e) => console.error("POTOK:", e && e.message)).then(() => { _running = false; });
  }
  return c;
}

module.exports = { init, refresh, load, warm, FROM_YM };
