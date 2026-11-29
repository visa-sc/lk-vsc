#!/usr/bin/env node
// Просьба Андрея 29.11.2026: он спросил Катю в личке про возвраты (mx1x2iakq1m5z, «посмотри возвраты в пн,
// напиши в течение дня»). С 01.12 по 07.12 каждый день в 08:00 МСК смотреть переписку (с 29.11 включительно):
// если Катя по возвратам не отписалась — ответить цитатой на его вопрос «Катя, просьба отписаться Андрею по возвратам.»
// Ответ Кати = её сообщение в личке со словом «возврат» / «по нашей вине», либо её ответ цитатой или в ветке
// на вопрос Андрея или на напоминание (не короче 40 знаков: «ок» не считается). Реакции не считаются.
// Запуск ТОЛЬКО от kateadmin (файлы чата её). Печатает ANSWERED, если ответ есть, — обёртка в cron снимает себя.
//   --dry  только проверить, ничего не писать.
"use strict";
process.chdir("/var/www/kateadmin");
const C = require("/var/www/kateadmin/notify-chat.js");
C.useCenter({ ownerEmail: () => "ekaterina.z@visa-sc.ru", resolve: () => [] });
const I = C._int;
const ROOM = "dm_director@visa-sc.ru__ekaterina.z@visa-sc.ru", ORIG = "mx1x2iakq1m5z", KATE = "ekaterina.z@visa-sc.ru";
const FROM = "2026-11-28T21:00:00Z";            // 29.11 00:00 МСК
const dry = process.argv.includes("--dry");
const now = new Date(), msk = new Date(now.getTime() + 3 * 3600e3), day = msk.toISOString().slice(0, 10);

const months = [];
for (let d = new Date(Date.UTC(2026, 10, 1)); d <= now; d.setUTCMonth(d.getUTCMonth() + 1)) months.push(d.toISOString().slice(0, 7));
const all = [].concat(...months.map((mo) => I.loadMonth(ROOM, mo))).filter((m) => !m.deletedAt).sort((a, b) => String(a.at).localeCompare(String(b.at)));
const orig = all.find((m) => m.id === ORIG);
if (!orig) { console.log(day, "исходное сообщение не найдено"); process.exit(1); }
const ours = new Set([ORIG].concat(all.filter((m) => m.nudgeFor === ORIG).map((m) => m.id)));
let answered = "";
for (const m of all) {
  if (m.at < FROM || m.from !== KATE) continue;
  const t = String(m.text || "");
  if (/возврат|нашей вин/i.test(t)) { answered = "сообщение про возвраты " + m.at; break; }
  if (((m.reply && ours.has(m.reply.id)) || ours.has(m.thread)) && (t.length >= 40 || (m.files || []).length)) { answered = "ответ цитатой " + m.at; break; }
}
if (answered) { console.log(day, "ANSWERED:", answered); process.exit(0); }
if (day < "2026-12-01") { console.log(day, "ещё рано: Андрей просил ответить в понедельник 30.11 в течение дня"); process.exit(0); }
if (day > "2026-12-07") { console.log(day, "срок отслеживания вышел (07.12)"); process.exit(0); }

const text = "Катя, просьба отписаться Андрею по возвратам.";
if (dry) { console.log(day, "НАПОМНИЛ БЫ (" + ours.size + "):", text); process.exit(0); }
const r = C.postAs(ROOM, { as: "claude", text, key: "kate-returns-nudge-" + day, mentions: [KATE] });
if (r && r.ok && !r.dup) {
  const mo = I.monthOf(r.at), list = I.loadMonth(ROOM, mo), m = list.find((x) => x.id === r.id);
  if (m) { m.reply = { id: orig.id, from: orig.from, text: String(orig.text || "").slice(0, 160) }; m.nudgeFor = ORIG; I.saveMonth(ROOM, mo, list); }
}
console.log(day, "напомнил:", JSON.stringify(r));
