// Очередь писем Андрею, отложенных вне окна «пн 08:00 – пт 15:00 МСК» (mail.js, 11.12.2026).
// cron: 0 8,12 * * 1-5. Одинаковые темы склеиваем: уходит последнее письмо с пометкой, сколько их было.
// Не ушло — файл остаётся, повтор в следующий запуск. --dry: только показать.
require("/var/www/voyo/node_modules/dotenv").config({ path: "/var/www/voyo/.env", quiet: true });
const fs = require("fs"), path = require("path");
const { sendMail, mailWindowOpen, HOLD_DIR } = require(process.env.MAIL_MOD || "/var/www/voyo/mail.js");
const DRY = process.argv.includes("--dry");
(async () => {
  if (!DRY && !mailWindowOpen()) { console.log(new Date().toISOString(), "вне окна — жду"); return; }
  let names = [];
  try { names = fs.readdirSync(HOLD_DIR).filter((n) => n.endsWith(".json")).sort(); } catch (_) {}
  if (!names.length) { console.log(new Date().toISOString(), "очередь пуста"); return; }
  const groups = new Map();
  for (const n of names) {
    let r; try { r = JSON.parse(fs.readFileSync(path.join(HOLD_DIR, n), "utf8")); } catch (e) { console.log("битый файл", n); continue; }
    const k = String(r.subject || "");
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push({ n, r });
  }
  for (const [subj, list] of groups) {
    const last = list[list.length - 1].r;
    const when = new Date(last.at).toLocaleString("ru-RU", { timeZone: "Europe/Moscow", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
    const note = '<p style="font:13px -apple-system,Arial,sans-serif;color:#888;margin:0 0 10px">Отложено до рабочего времени, написано ' +
      when + " МСК" + (list.length > 1 ? " · таких писем было " + list.length + ", это последнее" : "") + "</p>";
    console.log(new Date().toISOString(), DRY ? "[dry]" : "", subj, "×" + list.length);
    if (DRY) continue;
    const r = await sendMail({ to: last.to, cc: last.cc, subject: last.subject, html: note + (last.html || ""), text: last.text,
                               replyTo: last.replyTo, fromName: last.fromName, attachments: last.attachments, noHold: true });
    if (r && r.ok) list.forEach((x) => { try { fs.unlinkSync(path.join(HOLD_DIR, x.n)); } catch (_) {} });
    else console.log("  не ушло:", r && r.error);
  }
})();
