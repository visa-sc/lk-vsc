#!/usr/bin/env node
/* Итог недельного теста переводов Sonnet 5 → Sonnet 5.5 (Андрей 10.12.2026: «протестим, через неделю
 * автоматом закончи тест и напиши мне итог на почту», «только чтобы хуже ничего не стало»).
 * Клиенты всё время получают перевод СТАРОЙ модели; новая отвечает в фоне (шлюз engine-proxy, ENGINE_SHADOW,
 * не больше 100 сравнений). Сравнения — /var/lib/engine-shadow/translate.jsonl (с 10.12; прошлые — translate-1124.jsonl).
 * Что делает: 1) закрывает тест — дописывает в файл строки-заглушки до предела, шлюз перестаёт сравнивать
 *   (без перезапуска voyo; заглушки без a/b в расчёт не идут); 2) считает то же, что modelSwitch.evalTr;
 *   3) разбирает каждое расхождение в числах: настоящая ошибка (числа нет и в другом написании) или
 *   только написание (01.02.2026 ↔ 1 February 2026, 1 000 ↔ 1,000); 4) одно письмо Андрею. Ничего не переключает.
 *   node tools/trShadowReport.js [--dry]     cron: 0 8 17 12 * … #tr-shadow-report (снимает себя)
 */
"use strict";
const fs = require("fs");
const DRY = process.argv.includes("--dry");
const F = "/var/lib/engine-shadow/translate.jsonl", CAP = 100;
const json = (t) => { const s = String(t || "").replace(/```json|```/g, ""); const a = s.indexOf("{"), b = s.lastIndexOf("}"); if (a < 0 || b < a) return null; try { return JSON.parse(s.slice(a, b + 1)); } catch (_) { return null; } };
const words = (t) => new Set(String(t || "").toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []);
const nums = (t) => { const m = new Map(); for (const x of String(t || "").match(/\d{2,}/g) || []) m.set(x, (m.get(x) || 0) + 1); return m; };
const chk = (t) => { const j = json(t); return j && typeof j.verdict === "string" ? j : null; };
const crit = (j) => ((j && j.issues) || []).filter((i) => i && i.severity === "critical").length;
// «Тот же смысл в другом написании»: цифры без разделителей и все варианты дат.
const MON = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
function canon(t) {
  let s = String(t || "").replace(/<[^>]+>/g, " ");
  const out = new Set();
  s.replace(/(\d{1,2})[./-](\d{1,2})[./-](\d{4})/g, (_, d, m, y) => { out.add(y + "-" + +m + "-" + +d); return " "; });
  s.replace(/(\d{1,2})(?:st|nd|rd|th)?\s+(january|february|march|april|may|june|july|august|september|october|november|december)\s*,?\s*(\d{4})/gi, (_, d, m, y) => { out.add(y + "-" + MON[m.toLowerCase()] + "-" + +d); return " "; });
  s.replace(/(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})(?:st|nd|rd|th)?\s*,?\s*(\d{4})/gi, (_, m, d, y) => { out.add(y + "-" + MON[m.toLowerCase()] + "-" + +d); return " "; });
  for (const x of s.replace(/(\d)[\s ,.'](?=\d{3}\b)/g, "$1").match(/\d{2,}/g) || []) out.add(x.replace(/^0+(?=\d)/, ""));
  return out;
}
(async () => {
  let lines = []; try { lines = fs.readFileSync(F, "utf8").split("\n").filter(Boolean); } catch (_) {}
  const list = lines.map((l) => { try { return JSON.parse(l); } catch (_) { return null; } }).filter((r) => r && r.a && r.b);
  // 1) закрыть тест
  if (!DRY && lines.length < CAP) fs.appendFileSync(F, Array.from({ length: CAP - lines.length }, () => JSON.stringify({ at: new Date().toISOString(), stop: "тест закрыт " + new Date().toISOString().slice(0, 10) })).join("\n") + "\n");
  // 2) метрики как в modelSwitch.evalTr
  let ok = 0, close = 0, errs = 0, numOk = 0, cN = 0, cValid = 0, cNeed = 0, cCaught = 0, realBad = 0, fmtOnly = 0;
  const bad = [];
  const days = new Set(list.map((r) => String(r.at || "").slice(0, 10)));
  for (const r of list) {
    if (r.b.status === 429 || r.b.status >= 500) continue;
    if (r.b.error || r.b.status !== 200 || r.b.stop === "max_tokens") { errs++; continue; }
    const A = chk(r.a.text);
    if (A) { cN++; const B = chk(r.b.text); if (!B) continue; cValid++; if (crit(A)) { cNeed++; if (crit(B)) cCaught++; } continue; }
    ok++;
    const ta = String(r.a.text).length >= 19990 ? String(r.a.text).slice(0, 18000) : r.a.text;
    const na = nums(ta), nb = nums(r.b.text);
    const miss = []; for (const [x, c] of na) if ((nb.get(x) || 0) < c) miss.push(x);
    if (!miss.length) numOk++;
    else {
      // 3) разбор: число старой модели есть у новой в другом написании — не ошибка
      const ca = canon(ta), cb = canon(r.b.text);
      const lost = Array.from(ca).filter((x) => /\d/.test(x) && x.length >= 2 && !cb.has(x));
      if (lost.length) { realBad++; bad.push({ at: r.at, lost: lost.slice(0, 6) }); } else fmtOnly++;
    }
    const la = String(r.a.text).length, lb = String(r.b.text).length;
    const WA = words(r.a.text), WB = words(r.b.text); let inter = 0; for (const w of WA) if (WB.has(w)) inter++;
    const jac = WA.size + WB.size ? inter / (WA.size + WB.size - inter) : 1;
    if (la === 0 || (lb / la >= 0.75 && lb / la <= 1.33 && jac >= 0.45)) close++;
  }
  const better = ok >= 30 && errs === 0 && realBad === 0 && close / Math.max(1, ok) >= 0.8 && cValid === cN && cCaught === cNeed;
  const verdict = !ok ? "сравнивать было не на чем — заказов почти не было, оставляем старую модель"
    : better ? "новая модель не хуже старой — можно переключать (переключу только по вашему «да»)"
    : "переключать не стоит — оставляем старую модель";
  // Ночные проверки modelAudit за неделю теста (Андрей 10.12: «по ночам на время теста так же мониторь всё»)
  let aud = "нет данных";
  try {
    const L = fs.readFileSync("/var/lib/engine-shadow/audit.jsonl", "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((x) => String(x.at) >= "2026-12-10");
    const bad = L.filter((x) => x.problems && x.problems.length);
    aud = "ночей " + L.length + ", с неполадками " + bad.length + (bad.length ? " (" + bad.map((x) => String(x.at).slice(5, 10) + ": " + x.problems.join("; ").slice(0, 140)).join(" | ") + ")" : "");
  } catch (_) {}
  const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#222;max-width:640px">` +
    `<p><b>Тест переводов закончен: ${esc(verdict)}.</b></p>` +
    `<p>За ${days.size} дн. сравнено переводов: ${ok}, проверок: ${cN}. Клиенты всё время получали перевод старой модели.</p>` +
    `<ul><li>Сбоев новой модели: ${errs}.</li>` +
    `<li>Цифры (даты, номера, суммы): совпали в ${numOk + fmtOnly} из ${ok}` + (fmtOnly ? ` (в ${fmtOnly} — то же число, только написано иначе)` : "") + `; настоящие расхождения — ${realBad}.</li>` +
    `<li>Ночные проверки сервисов на моделях за неделю: ${esc(aud)}.</li>` +
    `<li>Близки по смыслу к старым: ${close} из ${ok}. Проверки: критичные ошибки, найденные старой, нашла и новая — ${cCaught} из ${cNeed}.</li></ul>` +
    (bad.length ? `<p style="color:#777;font-size:12px">Расхождения в числах (что было у старой и нет у новой): ${bad.slice(0, 8).map((b) => esc(b.at.slice(5, 10) + ": " + b.lost.join(", "))).join("; ")}</p>` : "") + `</div>`;
  if (DRY) return console.log(html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " "));
  fs.writeFileSync("/root/look/mail-tr-shadow.html", html);
  const r = require("child_process").spawnSync("/usr/bin/node", ["/root/look/sendlater.js", "/root/look/mail-tr-shadow.html", "director@visa-sc.ru", "Тест переводов: итог за неделю"], { cwd: "/root/look", encoding: "utf8" });
  console.log(new Date().toISOString(), verdict, (r.stdout || "") + (r.stderr || ""));
})().catch((e) => { console.log("ОШИБКА", e.message); process.exit(1); });
