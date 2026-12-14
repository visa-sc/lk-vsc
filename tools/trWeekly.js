#!/usr/bin/env node
/* Недельная сводка по переводам документов — Андрею (аудит 10.12.2026, п. 6 «Видимость»:
 * «Вам — недельная сводка сбоев»). Только чтение: заказы портала Кати (data/translateOrders.json)
 * и движка (/var/www/translate-engine/.translate/orders.json). Коротко, 2–4 строки, на director@.
 *   node tools/trWeekly.js [--dry]       cron: пн 08:30 МСК  #tr-weekly
 * 14.12.2026, просьба Андрея: еженедельно — Кате (--to ekaterina.z@visa-sc.ru), Андрею — только
 * в первый понедельник месяца сводка за прошлый месяц (--month, cron #tr-monthly).
 *   node tools/trWeekly.js --to <почта> [--month] [--dry]
 */
"use strict";
const fs = require("fs");
const DRY = process.argv.includes("--dry");
const rd = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (_) { return null; } };
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : ""; };
const TO = arg("--to") || "director@visa-sc.ru";
const MONTH = process.argv.includes("--month");
const DAY = 864e5, now = Date.now();
// --month: прошлый календарный месяц по МСК; иначе — последние 7 суток
const mskNow = new Date(now + 3 * 3600e3);
const mStart = (y, m) => Date.UTC(y, m, 1) - 3 * 3600e3;
const from = MONTH ? mStart(mskNow.getUTCFullYear(), mskNow.getUTCMonth() - 1) : now - 7 * DAY;
const till = MONTH ? mStart(mskNow.getUTCFullYear(), mskNow.getUTCMonth()) : now;
const inR = (t) => t >= from && t < till;
const SPAN = MONTH ? "месяц" : "неделю";
const msk = (t) => new Date(t + 3 * 3600e3).toISOString().slice(0, 10).split("-").reverse().slice(0, 2).join(".");
const tsOf = (s) => { const t = Date.parse(s || ""); return isNaN(t) ? 0 : t; };

const portalRaw = rd("/var/www/kateadmin/data/translateOrders.json") || [];
const portal = (Array.isArray(portalRaw) ? portalRaw : Object.values(portalRaw)).filter((o) => o && o.kind !== "learn" && o.status !== "mistake");
const engine = ((rd("/var/www/translate-engine/.translate/orders.json") || {}).orders || []).filter((o) => o && o.kind === "portal");

// Группы, оформленные за неделю
const week = portal.filter((o) => inR(tsOf(o.at)));
const pages = week.reduce((s, o) => s + (Number(o.pages) || 0), 0);
const prevWeeks = portal.filter((o) => tsOf(o.at) >= from - 28 * DAY && tsOf(o.at) < from).length / 4;
const first = week.filter((o) => o.status === "accepted" && !(Number(o.fixCount) > 0)).length;
const fixed = week.filter((o) => Number(o.fixCount) > 0).length;
// Отказы — по дате решения (могли оформить раньше)
const REASON = { layout: "оформление", numbers: "цифры/даты", names: "ФИО", client: "требует переводчика", other: "другое" };
const rejected = portal.filter((o) => (o.status === "rejected" || o.status === "closed") &&
  (o.history || []).some((h) => h.status === "rejected" && inR(tsOf(h.at))));
const rejPages = rejected.reduce((s, o) => s + (Number(o.pages) || 0), 0);
const rejWhy = {};
rejected.forEach((o) => { const k = REASON[o.rejectReason] || "без причины"; rejWhy[k] = (rejWhy[k] || 0) + 1; });
const rejNoFix = rejected.filter((o) => !(Number(o.fixCount) > 0) && o.rejectReason !== "client").length;

// Сбои и критичное у движка (по файлам за неделю)
const ew = engine.filter((o) => inR(o.createdAt || 0));
const errs = ew.filter((o) => o.status === "error");
const kind = (e) => /обрезан по лимиту/i.test(e) ? "плотный документ" : /terminated|fetch failed|Connection|ECONN|socket|5\d\d|overloaded|канал/i.test(e) ? "обрыв канала" : /image exceeds|too large|413/i.test(e) ? "размер" : /бюджет|429/i.test(e) ? "лимит дня" : "прочее";
const errKinds = {};
errs.forEach((o) => { const k = kind(String(o.error || "")); errKinds[k] = (errKinds[k] || 0) + 1; });
const critOf = (o) => (o.check && typeof o.check.critical === "number") ? o.check.critical : ((o.check && o.check.issues) || []).filter((i) => i && i.severity === "critical").length;
const critGiven = ew.filter((o) => o.status === "done" && critOf(o) > 0);
const stuck = portal.filter((o) => (o.status === "work" || o.status === "fixing") && tsOf(o.statusAt || o.at) < now - DAY).map((o) => o.number);
const pl = (n) => { const a = n % 10, b = n % 100; return n + (a === 1 && b !== 11 ? " файл" : a >= 2 && a <= 4 && (b < 12 || b > 14) ? " файла" : " файлов"); };
const fmt = (m) => Object.entries(m).map(([k, v]) => k + " " + v).join(", ");

const lines = [];
lines.push("<b>Переводы за " + SPAN + " (" + msk(from) + "–" + msk(till - 1) + "):</b> " + week.length + " заказов, " + pages + " стр.; принято с первого раза " + first + ", после правок " + fixed + ".");
if (!MONTH && !week.length && prevWeeks >= 3) lines.push("Заказов не было, хотя обычно ~" + Math.round(prevWeeks) + " в неделю: модулем перестали пользоваться, стоит спросить у менеджеров.");
lines.push("Переводчику: " + rejected.length + (rejected.length ? " (" + rejPages + " стр.; причины: " + fmt(rejWhy) + (rejNoFix ? "; без попытки правки " + rejNoFix : "") + ")" : "") + ".");
lines.push("Сбои: " + (errs.length ? pl(errs.length) + " (" + fmt(errKinds) + ")" : "нет") + "; критичное после автоисправления: " + (critGiven.length ? pl(critGiven.length) : "нет") + (stuck.length ? "; висят больше суток: " + stuck.slice(0, 8).join(", ") : "") + ".");

const html = '<div style="font-family:-apple-system,Arial,sans-serif;font-size:15px;line-height:1.5">' + lines.map((l) => "<p style=\"margin:0 0 8px\">" + l + "</p>").join("") + "</div>";
if (DRY) { console.log(lines.join("\n").replace(/<[^>]+>/g, "")); process.exit(0); }
require("/var/www/voyo/node_modules/dotenv").config({ path: "/var/www/voyo/.env", quiet: true });
require("/var/www/voyo/mail").sendMail({ to: TO, subject: "Переводы: " + (MONTH ? "месяц " : "неделя ") + msk(from) + "–" + msk(till - 1), html })
  .then((r) => { console.log(new Date().toISOString(), JSON.stringify(r)); if (!r || !r.ok) process.exit(1); })
  .catch((e) => { console.error("mail:", e.message); process.exit(1); });
