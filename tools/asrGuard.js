#!/usr/bin/env node
// Сторож сервера распознавания звонков (194.58.95.110) — диск, память, доступность.
// Просьба Андрея 16.12.2026: письмо ему и Зайцевой. Cron на основном сервере раз в 10 минут.
// Ходит на ASR отдельным ключом /root/.ssh/asr_stat: на той стороне ключ привязан к команде
// /usr/local/bin/asr-stat (только чтение df и /proc/meminfo), с адреса основного сервера.
//   диск: свободно меньше 4 ГБ — одно письмо; меньше 2 ГБ — письмо каждый день
//   память: доступно меньше 400 МБ три проверки подряд (30 мин) — письмо, не чаще раза в сутки
//   связь: 3 проверки подряд не отвечает — письмо; вернулся — письмо
//   node tools/asrGuard.js [--dry]
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const DRY = process.argv.includes("--dry");
const ROOT = path.join(__dirname, "..");
const STATE = path.join(ROOT, ".asrGuard.json");
const TO = "director@visa-sc.ru, ekaterina.z@visa-sc.ru";
const HOST = "root@194.58.95.110";
const GB = 1024 ** 3, MB = 1024 ** 2;
const DISK_WARN = 4 * GB, DISK_DAILY = 2 * GB, MEM_LOW = 400 * MB;

const load = () => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch (_) { return {}; } };
const gb = (b) => (b / GB).toFixed(1).replace(".", ",");
const nowMsk = () => new Date(Date.now() + 3 * 3600e3).toISOString().slice(11, 16) + " МСК";
const day = () => new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10);

function probe() {
  const out = execFileSync("ssh", ["-T", "-i", "/root/.ssh/asr_stat", "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=20", "-o", "StrictHostKeyChecking=accept-new", HOST], { encoding: "utf8", timeout: 40000 });
  const j = JSON.parse(out.trim());
  if (!(j.diskTotal > 0)) throw new Error("пустой ответ");
  return j;
}

async function main() {
  const s = load();
  const letters = [];
  let j = null;
  try { j = probe(); } catch (e) { j = null; s.lastErr = String(e.message || e).slice(0, 160); }

  // связь
  if (!j) {
    s.fail = (s.fail || 0) + 1;
    if (s.fail === 3) letters.push(["Сервер распознавания звонков не отвечает",
      "Сервер распознавания звонков (194.58.95.110) не отвечает уже 30 минут. Пока он недоступен, прослушка звонков в «Качестве коммуникации» не обрабатывается. Когда он снова ответит, придёт письмо."]);
  } else {
    if ((s.fail || 0) >= 3) letters.push(["Сервер распознавания звонков снова на связи", "Сервер распознавания звонков (194.58.95.110) снова отвечает, " + nowMsk() + "."]);
    s.fail = 0;
    s.last = Object.assign({ at: Date.now() }, j);

    // диск
    const free = j.diskFree, total = j.diskTotal;
    const diskText = "На сервере распознавания звонков (194.58.95.110) свободно " + gb(free) + " ГБ из " + gb(total) + " ГБ. Когда место кончится, перестанет работать распознавание звонков для «Качества коммуникации». Нужно почистить старые записи или увеличить диск в Рег.облаке.";
    if (free < DISK_DAILY) {
      if (s.diskDailyDay !== day()) { s.diskDailyDay = day(); s.diskWarned = true; letters.push(["Сервер распознавания звонков: почти нет места (" + gb(free) + " ГБ)", diskText]); }
    } else if (free < DISK_WARN) {
      if (!s.diskWarned) { s.diskWarned = true; letters.push(["Сервер распознавания звонков: мало места (" + gb(free) + " ГБ)", diskText]); }
    } else if (free > DISK_WARN + GB) s.diskWarned = false;   // освободили с запасом — снова можно предупредить

    // память
    s.memLow = j.memAvail < MEM_LOW ? (s.memLow || 0) + 1 : 0;
    if (s.memLow >= 3 && s.memDay !== day()) {
      s.memDay = day();
      letters.push(["Сервер распознавания звонков: не хватает памяти",
        "На сервере распознавания звонков (194.58.95.110) уже 30 минут доступно меньше 400 МБ памяти (сейчас " + Math.round(j.memAvail / MB) + " МБ из " + Math.round(j.memTotal / MB) + " МБ). Распознавание может зависать или падать."]);
    }
  }

  console.log(new Date().toISOString(), j ? ("диск " + gb(j.diskFree) + "/" + gb(j.diskTotal) + " ГБ, память " + Math.round(j.memAvail / MB) + " МБ, нагрузка " + j.load) : ("нет ответа #" + s.fail + ": " + s.lastErr), letters.length ? "→ письма: " + letters.map((l) => l[0]).join("; ") : "");
  if (DRY) return;
  fs.writeFileSync(STATE, JSON.stringify(s, null, 1));
  if (!letters.length) return;
  require(path.join(ROOT, "node_modules", "dotenv")).config({ path: path.join(ROOT, ".env"), quiet: true });
  const mail = require(path.join(ROOT, "mail.js"));
  for (const [subject, text] of letters) {
    try { await mail.sendMail({ to: TO, replyTo: "director@visa-sc.ru", subject, html: "<p>" + text + "</p>" }); }
    catch (e) { console.error("mail", e.message); }
  }
}
main().catch((e) => { console.error(new Date().toISOString(), e.message); process.exit(1); });
