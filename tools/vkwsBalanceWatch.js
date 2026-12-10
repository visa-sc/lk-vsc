#!/usr/bin/env node
// Сторож баланса почты @voyotravel.ru (VK WorkSpace, бывший Mail.ru для бизнеса). Андрей 10.12.2026: «за месяц до
// окончания баланса с 09:00 пн до 15:00 пт по Москве присылать письмо, что надо пополнить».
// API баланса у VK WorkSpace нет, поэтому считаем по снимку: остаток, дата, плата в месяц, «оплачено до».
// Списание — 1-го числа каждого месяца, начиная с даты «оплачено до». Конец — первое 1-е число, когда остатка
// не хватает на месяц. Бонусный счёт (185 ₽) не учитываем: неизвестно, идёт ли он в тариф — считаем осторожно.
// Письмо Андрею: за 30 дней до конца и ещё раз за 7 дней, только пн 09:00 – пт 15:00 МСК (выходные → понедельник).
// После пополнения — поправить снимок в .vkwsBalance.json (balance, asOf), письма считаются заново.
//   cron: 0 9 * * 1-5  cd /var/www/voyo && node tools/vkwsBalanceWatch.js   #vkws-balance
//   node tools/vkwsBalanceWatch.js --dry   — показать расчёт
"use strict";
process.chdir("/var/www/voyo");
require("/var/www/voyo/node_modules/dotenv").config({ path: "/var/www/voyo/.env", quiet: true });
const fs = require("fs");
const F = "/var/www/voyo/.vkwsBalance.json";
const DRY = process.argv.includes("--dry");
const DEF = { balance: 1669, bonus: 185, asOf: "2026-12-10", fee: 309, paidUntil: "2027-01-01", sent: {} };
const st = (() => { try { return Object.assign({}, DEF, JSON.parse(fs.readFileSync(F, "utf8"))); } catch (_) { return Object.assign({}, DEF); } })();
const ymd = (d) => d.toISOString().slice(0, 10), dm = (s) => s.slice(8, 10) + "." + s.slice(5, 7) + "." + s.slice(0, 4);
// дата, когда остатка перестанет хватать
let bal = Number(st.balance), d = new Date(st.paidUntil + "T00:00:00Z");
while (bal >= st.fee) { bal -= st.fee; d.setUTCMonth(d.getUTCMonth() + 1); }
const end = ymd(d);
const msk = new Date(Date.now() + 3 * 3600e3), today = ymd(msk), dow = msk.getUTCDay(), h = msk.getUTCHours();
const inWindow = (dow >= 1 && dow <= 4) || (dow === 5 && h < 15);
const daysLeft = Math.round((Date.parse(end) - Date.parse(today)) / 864e5);
const due = [30, 7].filter((n) => daysLeft <= n && !(st.sent || {})[end + ":" + n]);
console.log(new Date().toISOString(), "баланс", st.balance, "₽ на", st.asOf, "| хватит до", end, "| осталось дней", daysLeft, "| к отправке", JSON.stringify(due), "| окно", inWindow);
if (!due.length || !inWindow || daysLeft < -1) process.exit(0);
const n = Math.min(...due);
const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#222;max-width:640px">` +
  `<p><b>Почта @voyotravel.ru (VK WorkSpace): пополните баланс — денег хватит до ${dm(end)}, осталось ${daysLeft} дн.</b></p>` +
  `<p>По последним данным на ${dm(st.asOf)}: на основном счёте ${st.balance} ₽, тариф «Базовый» ${st.fee} ₽ в месяц. Автоплатёж с карты подключён — если он сработает, пополнять не нужно; проверьте в админпанели app.workspace.vk.ru → «Баланс и тариф».</p>` +
  `<p style="color:#777;font-size:12px">После пополнения скажите Claude новый остаток — сторож пересчитает дату.</p></div>`;
if (DRY) { console.log("[без отправки]", html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")); process.exit(0); }
require("/var/www/voyo/mail.js").sendMail({ to: "director@visa-sc.ru", subject: "Почта @voyotravel.ru: пополнить баланс до " + dm(end), html })
  .then(() => { st.sent = st.sent || {}; due.forEach((x) => { st.sent[end + ":" + x] = new Date().toISOString(); }); fs.writeFileSync(F, JSON.stringify(st, null, 1)); console.log("отправлено"); process.exit(0); })
  .catch((e) => { console.error("vkws:", e.message); process.exit(1); });
