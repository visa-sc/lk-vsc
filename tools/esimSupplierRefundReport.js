#!/usr/bin/env node
// Сторож возврата от поставщика по одной eSIM (Андрей 01.12.2026): «как вернут — 10.12 в 8 утра по МСК письмо,
// что по такому-то клиенту от такой-то даты возврат пришёл». Перед письмом заново спрашивает поставщика
// (статус пакета) и берёт дату и сумму из supplierRefund заказа. Только чтение + одно письмо Андрею.
//   node tools/esimSupplierRefundReport.js 05fb26a22ce9 [--dry]
// cron: 0 8 10 12 * … #esim-refund-05fb  (одноразовый, строка снимается сама после отправки)
"use strict";
process.chdir("/var/www/voyo");
require("dotenv").config({ path: "/var/www/voyo/.env", quiet: true });
const fs = require("fs");
const ID = process.argv[2], dry = process.argv.includes("--dry");
const msk = (t) => new Date(t + 3 * 3600e3).toISOString().slice(0, 16).replace("T", " ").replace(/^(\d+)-(\d+)-(\d+)/, "$3.$2.$1");
const esc = (s) => String(s == null ? "" : s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
(async () => {
  const o = JSON.parse(fs.readFileSync(".esim/orders.json", "utf8")).find((x) => x.id === ID);
  if (!o) throw new Error("заказ " + ID + " не найден");
  let st = "не удалось спросить";
  try { const ea = require("/var/www/voyo/esim.js")._ea; const u = await ea.getUsage(o.mmOrderId); st = u.canceled || u.status === "CANCEL" ? "пакет отменён" : "статус " + u.status; } catch (e) { st = "ошибка запроса: " + e.message; }
  const sr = o.supplierRefund || {}, ok = sr.state === "Refunded" && /отменён/.test(st);
  const who = o.email || o.phone || o.custKey || "—";
  const subj = ok ? "eSIM: возврат от поставщика пришёл — " + who : "eSIM: возврат от поставщика НЕ подтверждён — " + who;
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#222;max-width:640px">` +
    (ok ? `<p><b>По клиенту ${esc(who)} возврат от поставщика пришёл ${esc(msk(sr.refundedAt || sr.asked))} МСК: $${Number(sr.refundedUsd || o.costUsd || 0).toFixed(2)} на баланс eSIM Access.</b></p>`
        : `<p><b>По клиенту ${esc(who)} возврат от поставщика не подтверждён.</b> Состояние: ${esc(sr.state || "нет отметки")}, у поставщика — ${esc(st)}.</p>`) +
    `<p>Заказ ${esc(o.id)} (${esc(o.mmOrderId)}), ${esc(o.label)}, оплачен ${esc(msk(o.paidAt))} на ${esc(o.priceRub)} ₽. Клиенту деньги вернули 30.11. Сейчас у поставщика: ${esc(st)}.</p></div>`;
  if (dry) { console.log(subj + "\n" + html.replace(/<[^>]+>/g, " ")); return; }
  const f = "/root/look/mail-esimrefund-" + o.id + ".html"; fs.writeFileSync(f, html);
  const r = require("child_process").spawnSync("/usr/bin/node", ["/root/look/sendlater.js", f, "director@visa-sc.ru", subj], { cwd: "/root/look", encoding: "utf8" });
  console.log(new Date().toISOString(), subj, (r.stdout || "") + (r.stderr || ""));
})().catch((e) => { console.log("ОШИБКА", e.message); process.exit(1); });
