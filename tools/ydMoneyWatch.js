#!/usr/bin/env node
// Сторож «Директ встал из-за денег» (Андрей 09.12.2026, после простоя 11:48–14:30 МСК: все 21 кампания,
// «Средства на счёте закончились», хотя овердрафт был доступен).
// Читает журнал остановок .ydStopLog.json (его каждые 3 минуты пишет server.js, ydRunCheck) и сразу шлёт
// письмо Андрею Петрову (только ему — решение Андрея 09.12.2026): какие кампании встали, с какого времени, остаток счёта и доступный овердрафт.
// Когда все вставшие кампании снова пошли — второе письмо «снова работает», с длительностью простоя.
// Только чтение API Директа. Состояние — .ydMoneyWatch.json. Первый запуск только запоминает старые события.
//   cron: */3 * * * *  cd /var/www/voyo && node tools/ydMoneyWatch.js
//   node tools/ydMoneyWatch.js --dry   — показать, что было бы отправлено
"use strict";
process.chdir("/var/www/voyo");
require("/var/www/voyo/node_modules/dotenv").config({ path: "/var/www/voyo/.env", quiet: true });
const fs = require("fs");
const DRY = process.argv.includes("--dry");
const TO = "ap@spt1.ru";   // 09.12.2026, Андрей: письма только Петрову, ему не надо
const LOG = "/var/www/voyo/.ydStopLog.json", ST = "/var/www/voyo/.ydMoneyWatch.json";
const MONEY = /средств|денег|баланс|оплат/i;
const msk = (t) => new Date(t + 3 * 3600e3).toISOString().slice(0, 16).replace("T", " ").replace(/^(\d+)-(\d+)-(\d+)/, "$3.$2.$1");
const rj = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (_) { return d; } };
const esc = (s) => String(s == null ? "" : s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const key = (e) => e.id + ":" + e.ts;

async function money() {
  const axios = require("/var/www/voyo/node_modules/axios");
  const tok = process.env.YANDEX_DIRECT_TOKEN, login = process.env.YANDEX_DIRECT_LOGIN, out = {};
  try {
    const r = await axios.post("https://api.direct.yandex.ru/live/v4/json/", { method: "AccountManagement", token: tok, param: { Action: "Get", SelectionCriteria: login ? { Logins: [login] } : {} } }, { timeout: 20000 });
    const a = (((r.data || {}).data || {}).Accounts || [])[0]; if (a) out.amount = Number(a.Amount);
  } catch (_) {}
  try {
    const r = await axios.post("https://api.direct.yandex.com/json/v5/clients", { method: "get", params: { FieldNames: ["OverdraftSumAvailable"] } }, { headers: { Authorization: "Bearer " + tok, "Client-Login": login }, timeout: 20000 });
    const c = (((r.data || {}).result || {}).Clients || [])[0]; if (c && c.OverdraftSumAvailable != null) out.overdraft = c.OverdraftSumAvailable / 1e6;
  } catch (_) {}
  return out;
}
const camp = (n) => n + " " + (n % 10 === 1 && n % 100 !== 11 ? "кампания" : (n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14)) ? "кампании" : "кампаний");
const rub = (n) => n == null ? "н/д" : Math.round(n).toLocaleString("ru-RU") + " ₽";

(async () => {
  const log = rj(LOG, {}), st = rj(ST, null);
  const ev = (log.events || []).filter((e) => e.kind !== "group" && MONEY.test(e.why || "") && e.ts > Date.now() - 3 * 86400e3);
  if (!st) {   // первый запуск: старое не рассылаем
    const s = { seen: ev.map(key), open: [], started: Date.now() };
    if (!DRY) fs.writeFileSync(ST, JSON.stringify(s, null, 1));
    return console.log(new Date().toISOString(), "первый запуск, запомнил событий:", ev.length);
  }
  const seen = new Set(st.seen || []);
  const fresh = ev.filter((e) => !seen.has(key(e)));
  const M = require("/var/www/voyo/mail.js");
  const send = (subject, html) => DRY ? Promise.resolve(console.log("[без отправки]", TO, "|", subject, "\n", html.replace(/<[^>]+>/g, " "))) : M.sendMail({ to: TO, subject, html });
  if (fresh.length) {
    const m = await money();
    const t0 = Math.min(...fresh.map((e) => e.ts));
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#222;max-width:640px">` +
      `<p><b>Директ: остановлено ${camp(fresh.length)} — «${esc(fresh[0].why)}», с ${esc(msk(t0))} МСК.</b></p>` +
      `<p>Остаток счёта: ${rub(m.amount)}, доступный овердрафт: ${rub(m.overdraft)}. Проверьте оплату и овердрафт в кабинете Директа.</p>` +
      `<p style="color:#555">${fresh.slice(0, 30).map((e) => esc(e.name)).join("<br>")}${fresh.length > 30 ? "<br>…и ещё " + (fresh.length - 30) : ""}</p>` +
      `<p style="color:#777;font-size:12px">Когда кампании снова пойдут — придёт письмо. Сторож tools/ydMoneyWatch.js, проверка каждые 3 минуты.</p></div>`;
    await send("Директ встал: закончились деньги (" + camp(fresh.length) + ", с " + msk(t0).slice(11) + " МСК)", html);
    fresh.forEach((e) => seen.add(key(e)));
    st.open = (st.open || []).concat([{ keys: fresh.map(key), t0, n: fresh.length }]);
  }
  // вставшие из-за денег снова работают?
  const byKey = {}; (log.events || []).forEach((e) => { byKey[key(e)] = e; });
  const still = [];
  for (const inc of st.open || []) {
    const evs = inc.keys.map((k) => byKey[k]).filter(Boolean);
    if (evs.length && evs.every((e) => e.backTs)) {
      const t1 = Math.max(...evs.map((e) => e.backTs)), mins = Math.round((t1 - inc.t0) / 60000);
      const dur = mins >= 60 ? Math.floor(mins / 60) + " ч " + (mins % 60) + " мин" : mins + " мин";
      await send("Директ снова работает (простой " + dur + ")",
        `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#222"><p><b>Директ снова работает:</b> снова идут ${camp(inc.n)}, последняя пошла в ${esc(msk(t1).slice(11))} МСК. Простой ${dur} (с ${esc(msk(inc.t0))} МСК).</p></div>`);
    } else if (Date.now() - inc.t0 < 3 * 86400e3) still.push(inc);
  }
  st.open = still;
  st.seen = Array.from(seen).slice(-2000);
  if (!DRY) fs.writeFileSync(ST, JSON.stringify(st, null, 1));
  console.log(new Date().toISOString(), "новых денежных остановок:", fresh.length, "открытых простоев:", still.length);
})().catch((e) => { console.error("ydMoneyWatch:", e.message); process.exit(1); });
