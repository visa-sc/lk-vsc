#!/usr/bin/env node
// Ежемесячная сводка загрузки Екатерины Зайцевой (Андрей 10.12.2026: «каждый первый понедельник нового месяца
// сводку по всем прошедшим неделям с накопленной динамикой»). Только чтение: её чат, ручные действия в копии amo
// (без автоматической привязки entity_linked), её выкладки кода (ручные коммиты истории портала; «автосохранение»
// не считается — так же попадают и правки Claude Андрея). Активный час — час с хотя бы одним её действием, 05–24 МСК.
// Недели — с 21.09.2026 (история кода с 19.09; чат с 14.10 — до него часы занижены).
//   node tools/kateMonthly.js [--dry]     cron: пн 08:10 МСК, если число ≤ 7   #kate-monthly
"use strict";
process.chdir("/var/www/voyo");
require("/var/www/voyo/node_modules/dotenv").config({ path: "/var/www/voyo/.env", quiet: true });
const fs = require("fs"), cp = require("child_process"), path = require("path");
const K = "/var/www/kateadmin", ME = "ekaterina.z@visa-sc.ru", AMO_ID = 2131779, START = "2026-09-21";
const DRY = process.argv.includes("--dry");
const now = new Date(Date.now() + 3 * 3600e3);
const lastSun = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - ((now.getUTCDay() + 6) % 7) - 1)).toISOString().slice(0, 10);
const mskD = (ms) => new Date(ms + 3 * 3600e3).toISOString().slice(0, 10), mskH = (ms) => new Date(ms + 3 * 3600e3).getUTCHours();
const wk = (d) => { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return x.toISOString().slice(0, 10); };
const day = {}, act = {};
const D = (d) => day[d] = day[d] || { msg: 0, amo: 0, dep: 0 };
const inR = (d) => d >= START && d <= lastSun;
const mark = (ms) => { const d = mskD(ms); if (!inR(d) || mskH(ms) < 5) return; (act[d] = act[d] || []).push(ms); };
for (const room of fs.readdirSync(K + "/data/notify/chat")) {
  let files = []; try { files = fs.readdirSync(path.join(K, "data/notify/chat", room)).filter((f) => /^\d{4}-\d\d\.json$/.test(f)); } catch (_) { continue; }
  for (const f of files) { let L = []; try { L = JSON.parse(fs.readFileSync(path.join(K, "data/notify/chat", room, f), "utf8")).list || []; } catch (_) { continue; }
    for (const m of L) { if (m.from !== ME || m.deletedAt) continue; const ms = Date.parse(m.at), d = mskD(ms); if (!inR(d)) continue; D(d).msg++; mark(ms); } }
}
const Db = require("/var/www/voyo/crm-svc/node_modules/better-sqlite3"), db = new Db("/var/www/voyo/.amocopy-db/crm.db", { readonly: true });
for (const r of db.prepare("select created_at t from amo_events where created_by=? and type!='entity_linked' and created_at>=strftime('%s',?)").all(AMO_ID, START)) { const ms = r.t * 1000, d = mskD(ms); if (!inR(d)) continue; D(d).amo++; mark(ms); }
const log = cp.execSync(`git -c safe.directory=${K} -C ${K} log --since=${START} --pretty=format:%ct%x09%s`, { maxBuffer: 1 << 26, timeout: 60000 }).toString();
for (const l of log.split("\n").filter(Boolean)) { const [t, s] = l.split("\t"); if (/автосохранение/.test(s)) continue; const ms = +t * 1000, d = mskD(ms); if (!inR(d)) continue; D(d).dep++; mark(ms); }
// недели
const W = {};
for (let d = new Date(START + "T12:00:00Z"); d.toISOString().slice(0, 10) <= lastSun; d.setUTCDate(d.getUTCDate() + 1)) {
  const s = d.toISOString().slice(0, 10), w = wk(s), y = W[w] = W[w] || { days: 0, hours: 0, msg: 0, amo: 0, dep: 0, st: [], en: [] };
  const x = day[s] || { msg: 0, amo: 0, dep: 0 }; y.msg += x.msg; y.amo += x.amo; y.dep += x.dep;
  const a = act[s]; if (!a || !a.length) continue;
  const hs = new Set(a.map(mskH)); const dow = d.getUTCDay(); if ((dow === 0 || dow === 6) && hs.size < 3) continue;   // выходные — только если реально работала
  y.days++; y.hours += hs.size; y.st.push(Math.min(...hs)); y.en.push(Math.max(...hs) + 1);
}
const med = (a) => { const s = a.slice().sort((p, q) => p - q); return s.length ? s[Math.floor(s.length / 2)] : null; };
const rows = Object.keys(W).sort().map((w) => { const y = W[w]; return { w, days: y.days, h: y.days ? y.hours / y.days : 0, from: med(y.st), to: med(y.en), msg: w < "2026-10-12" ? null : y.msg, dep: y.dep, amo: y.amo }; });
// прошлый месяц против предыдущих
const mon = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
const thu = (w) => new Date(Date.parse(w + "T12:00:00Z") + 3 * 864e5).toISOString().slice(0, 7);
const avg = (rs, k) => { const v = rs.map((r) => r[k]).filter((x) => x != null); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; };
const cur = rows.filter((r) => thu(r.w) === mon), prev = rows.filter((r) => thu(r.w) < mon && r.w >= "2026-10-26");   // база — после переезда на Бали
const f1 = (x) => x == null ? "—" : x.toFixed(1).replace(".", ","), f0 = (x) => x == null ? "—" : String(Math.round(x));
const dm = (s) => s.slice(8, 10) + "." + s.slice(5, 7);
const lowW = cur.filter((r) => r.h < 7).map((r) => dm(r.w));
// По дням прошлого месяца: первое–последнее действие МСК и часы с действиями (Андрей 10.12: «такую инфу тоже включай»)
const WD = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];
const dayRows = Object.keys(act).filter((d) => d.slice(0, 7) === mon).sort().map((d) => { const hs = new Set(act[d].map(mskH)); const st = Math.min(...hs), en = Math.max(...hs) + 1; return { d, wd: WD[new Date(d + "T12:00:00Z").getUTCDay()], st, en, h: hs.size }; }).filter((r) => !((r.wd === "сб" || r.wd === "вс") && r.h < 3));
const dAvgH = dayRows.length ? dayRows.reduce((x, r) => x + r.h, 0) / dayRows.length : null, dAvgSpan = dayRows.length ? dayRows.reduce((x, r) => x + (r.en - r.st), 0) / dayRows.length : null;
const full = dayRows.filter((r) => r.st <= 10 && r.en >= 19).length;
const dayHtml = dayRows.length ? `<p><b>По дням ${mon.slice(5)}.${mon.slice(0, 4)}:</b> в среднем ${f1(dAvgH)} ч с действиями и ${f1(dAvgSpan)} ч от первого до последнего действия; окно 10–19 МСК закрыто в ${full} из ${dayRows.length} рабочих дней.</p>` +
  `<table cellpadding="3" style="border-collapse:collapse;font-size:12px"><tr style="background:#eef2f7"><th align="left">День</th><th>С–до МСК</th><th>Часов с действиями</th></tr>` +
  dayRows.map((r) => `<tr><td>${dm(r.d)} ${r.wd}</td><td align="center">${r.st}–${r.en}</td><td align="center"${r.h < 7 ? ' style="color:#b0263a"' : ""}>${r.h}</td></tr>`).join("") + `</table>` : "";
const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#222;max-width:680px">` +
  `<p><b>Катя: загрузка за ${mon.slice(5)}.${mon.slice(0, 4)} — в среднем ${f1(avg(cur, "h"))} ч с действиями в день (раньше ${f1(avg(prev, "h"))}), сообщений ${f0(avg(cur, "msg"))} в неделю (раньше ${f0(avg(prev, "msg"))}), выкладок ${f0(avg(cur, "dep"))} в неделю (раньше ${f0(avg(prev, "dep"))}).</b>` +
  (lowW.length ? ` Недели меньше 7 часов в день: ${lowW.join(", ")}.` : " Все недели месяца — 7+ часов в день.") + `</p>` +
  `<table cellpadding="4" style="border-collapse:collapse;font-size:13px"><tr style="background:#eef2f7"><th align="left">Неделя</th><th>Дней</th><th>Часов в день</th><th>Обычно с–до МСК</th><th>Сообщений</th><th>Выкладок кода</th><th>amo вручную</th></tr>` +
  rows.map((r) => `<tr${thu(r.w) === mon ? ' style="font-weight:bold"' : ""}><td>${dm(r.w)}${r.w === "2026-10-19" ? " ✈" : ""}</td><td align="center">${r.days}</td><td align="center"${r.h && r.h < 7 ? ' style="color:#b0263a"' : ""}>${f1(r.h)}</td><td align="center">${r.from == null ? "—" : r.from + "–" + r.to}</td><td align="center">${f0(r.msg)}</td><td align="center">${r.dep}</td><td align="center">${r.amo}</td></tr>`).join("") +
  `</table>` + dayHtml + `<p style="color:#777;font-size:12px">Видны только её чат, ручные действия в amo и выкладки кода — звонки, мессенджеры и таблицы не видны. Чат с 14.10, до него часы занижены. ✈ — неделя отъезда на Бали. «Раньше» — среднее с 26.10 до прошлого месяца.</p></div>`;
if (DRY) { console.log(html.replace(/<tr/g, "\n<tr").replace(/<[^>]+>/g, " ").replace(/[ \t]+/g, " ")); process.exit(0); }
fs.writeFileSync("/root/look/mail-kate-monthly.html", html);
const r = cp.spawnSync("/usr/bin/node", ["/root/look/sendlater.js", "/root/look/mail-kate-monthly.html", "director@visa-sc.ru", "Катя: загрузка за " + mon.slice(5) + "." + mon.slice(0, 4)], { cwd: "/root/look", encoding: "utf8", timeout: 120000 });
console.log(new Date().toISOString(), (r.stdout || "") + (r.stderr || ""));
