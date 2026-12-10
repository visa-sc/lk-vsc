#!/usr/bin/env node
// Расчёт месяца зарплат Кати ТЕМ ЖЕ кодом, что её страница зарплат (zp-api.js → calcMonth),
// только на чтение. Нужен прибыли СПб в /vsc (Андрей 10.12.2026: «считать сразу, как появляются
// зарплаты нового месяца, и пересчитывать при правках»). В сохранённом файле открытого месяца
// поле accrued — устаревшее (там часто только оклад), полное начисление досчитывает calcRow.
//
// Безопасность: запускается отдельным процессом под kateadmin (не root), а все записи на диск,
// сеть и таймеры перед загрузкой её модуля глушатся — модуль ничего не может изменить.
// Вызов: node tools/kateZpCalc.js 2026-11  → JSON { month, status, rows:[{name, dept, accrued}] }
"use strict";
const fs = require("fs");
const ym = String(process.argv[2] || "");
if (!/^\d{4}-\d\d$/.test(ym)) { process.stdout.write(JSON.stringify({ error: "month" })); process.exit(2); }
const blocked = [];
const no = (name) => function () { blocked.push(name); const cb = arguments[arguments.length - 1]; if (typeof cb === "function") cb(null); };
for (const f of ["writeFileSync", "appendFileSync", "renameSync", "unlinkSync", "mkdirSync", "copyFileSync", "rmSync", "truncateSync", "symlinkSync", "chmodSync", "chownSync", "utimesSync"]) fs[f] = no(f);
for (const f of ["writeFile", "appendFile", "rename", "unlink", "mkdir", "copyFile", "rm", "truncate"]) fs[f] = no(f);
fs.createWriteStream = () => { blocked.push("createWriteStream"); return { write() {}, end() {}, on() { return this; }, once() { return this; } }; };
if (fs.promises) for (const f of ["writeFile", "appendFile", "rename", "unlink", "mkdir", "copyFile", "rm"]) fs.promises[f] = async () => { blocked.push("p." + f); };
global.setInterval = () => 0; global.setTimeout = (fn) => 0;
for (const m of ["http", "https", "net", "tls", "child_process"]) {
  const mod = require(m);
  for (const k of ["request", "get", "connect", "createConnection", "spawn", "exec", "execFile", "fork", "execSync", "spawnSync", "execFileSync"]) if (typeof mod[k] === "function") mod[k] = () => { throw new Error("blocked " + m + "." + k); };
}
try {
  const zp = require("/var/www/kateadmin/zp-api.js");
  const data = zp.loadMonth(ym);
  if (!data || !Array.isArray(data.rows)) { process.stdout.write(JSON.stringify({ month: ym, rows: null })); process.exit(0); }
  const rows = zp.calcMonth(data).map((r) => ({ name: r.name, dept: r.dept || r.deptView || "", accrued: Math.round((Number(r.accrued) || 0) * 100) / 100 }));
  process.stdout.write(JSON.stringify({ month: ym, status: data.status || "open", rows, blocked: blocked.length }));
  process.exit(0);
} catch (e) { process.stdout.write(JSON.stringify({ month: ym, error: String(e && e.message || e).slice(0, 200) })); process.exit(1); }
