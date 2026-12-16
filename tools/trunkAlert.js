#!/usr/bin/env node
// Сигнал Петрову о сбое линий АТС (просьба Андрея 16.12.2026).
// phonetest.js опрашивает OnlinePBX раз в минуту и пишет журнал в .phonetest/store.json.
// Этот скрипт (cron раз в минуту) читает журнал и, если номер не на связи БОЛЬШЕ 2 минут
// (3 проверки подряд), пишет Петрову: письмо, личка и комната его Codex. Когда номер
// вернулся — второе сообщение с длительностью. Андрею не пишет.
// Ещё сигналит, если сам опрос АТС встал (нет свежих записей 5 минут или 5 ошибок подряд).
//   node tools/trunkAlert.js            — боевой режим
//   node tools/trunkAlert.js --dry      — только показать, что ушло бы (состояние не меняет)
//   --store <путь> --state <путь>       — для проверки на копии
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const DRY = process.argv.includes("--dry");
const ROOT = path.join(__dirname, "..");
const STORE = arg("--store") || path.join(ROOT, ".phonetest", "store.json");
const STATE = arg("--state") || path.join(ROOT, ".trunkAlert.json");
const MIN_CHECKS = 3;                       // 3 проверки подряд = больше 2 минут без связи
const TO_EMAIL = "ap@spt1.ru";
const DM_ROOM = "dm_ap@spt1.ru__director@visa-sc.ru";
const CODEX_ROOM = "mwnfd15c4znxl";

const t = (ms) => new Date(ms + 3 * 3600e3).toISOString().slice(11, 16);
const d = (ms) => { const s = new Date(ms + 3 * 3600e3).toISOString(); return s.slice(8, 10) + "." + s.slice(5, 7); };
const mins = (ms) => Math.max(1, Math.round(ms / 60000));

function load(f, def) { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (_) { return def; } }

async function main() {
  const st = load(STORE, null);
  if (!st) { console.error(new Date().toISOString(), "нет журнала", STORE); return; }
  const state = load(STATE, { open: {}, stale: false, errs: false });
  const names = st.trunkNames || {};
  const log = (st.trunkLog || []).slice().sort((a, b) => a.at - b.at);
  const now = Date.now();
  const msgs = [];

  // 1) сам опрос: давно нет записей или подряд ошибки
  const last = log[log.length - 1];
  const stale = !last || now - last.at > 5 * 60e3;
  if (stale && !state.stale) msgs.push("Проверка линий АТС не обновляется с " + (last ? d(last.at) + " " + t(last.at) : "—") + " МСК — статус номеров сейчас неизвестен.");
  if (!stale && state.stale) msgs.push("Проверка линий АТС снова работает.");
  state.stale = stale;
  let errRun = 0;
  for (let i = log.length - 1; i >= 0 && log[i].error; i--) errRun++;
  const errs = errRun >= 5;
  if (errs && !state.errs) msgs.push("АТС не отвечает на проверку линий " + errRun + " раз подряд (" + String(last.error).slice(0, 100) + ") — статус номеров неизвестен.");
  if (!errs && state.errs && !stale) msgs.push("АТС снова отвечает на проверку линий.");
  state.errs = errs;

  // 2) номера: сколько проверок подряд (с конца, без учёта неудачных опросов) номер не на связи
  const ok = log.filter((x) => !x.error);
  const lastOk = ok[ok.length - 1];
  if (lastOk && !stale) {
    const downNow = {};
    (lastOk.down || []).forEach((x) => { downNow[x.number] = x; });
    const fresh = [];
    for (const num of Object.keys(downNow)) {
      let n = 0, from = lastOk.at;
      for (let i = ok.length - 1; i >= 0; i--) {
        if ((ok[i].down || []).some((x) => x.number === num)) { n++; from = ok[i].at; } else break;
      }
      if (n >= MIN_CHECKS && !state.open[num]) {
        state.open[num] = { from, name: downNow[num].name || names[num] || "" };
        fresh.push(num);
      }
    }
    if (fresh.length) {
      msgs.push("Нет связи у " + (fresh.length === 1 ? "номера" : fresh.length + " номеров") + " в АТС больше 2 минут:\n"
        + fresh.map((n) => "• " + n + (state.open[n].name ? " (" + state.open[n].name + ")" : "") + " — с " + t(state.open[n].from) + " МСК").join("\n"));
    }
    const back = Object.keys(state.open).filter((n) => !downNow[n]);
    if (back.length) {
      msgs.push((back.length === 1 ? "Номер снова на связи:\n" : "Снова на связи " + back.length + " номеров:\n")
        + back.map((n) => { const o = state.open[n]; return "• " + n + (o.name ? " (" + o.name + ")" : "") + " — сбой " + t(o.from) + "–" + t(lastOk.at) + " МСК, ~" + mins(lastOk.at - o.from) + " мин"; }).join("\n"));
      back.forEach((n) => delete state.open[n]);
    }
  }

  if (!msgs.length) { if (!DRY) fs.writeFileSync(STATE, JSON.stringify(state, null, 1)); return; }
  const text = "Линии АТС, " + d(now) + " " + t(now) + " МСК.\n\n" + msgs.join("\n\n")
    + "\n\nПодробно: https://vsc.voyotravel.ru → «Ежемесячный контроль» → «Сверка контактов».";
  console.log(new Date().toISOString(), DRY ? "[dry]" : "", text.replace(/\n/g, " | "));
  if (DRY) return;
  fs.writeFileSync(STATE, JSON.stringify(state, null, 1));   // сначала состояние — не повторять при сбое отправки

  const key = "trunk-" + now;
  const tmp = "/tmp/trunkalert-" + process.pid + ".txt";
  for (const [room, prefix] of [[DM_ROOM, "Андрей, "], [CODEX_ROOM, "Для Codex Петрова, от Андрея (автосигнал). "]]) {
    try {
      fs.writeFileSync(tmp, prefix + text); fs.chmodSync(tmp, 0o644);
      execFileSync("runuser", ["-u", "kateadmin", "--", "node", "/var/www/kateadmin/claude-say.js", tmp, room, key + "-" + room.slice(0, 6)], { stdio: "ignore", timeout: 30000 });
    } catch (e) { console.error("say", room, e.message); }
  }
  try { fs.unlinkSync(tmp); } catch (_) {}
  try {
    require(path.join(ROOT, "node_modules", "dotenv")).config({ path: path.join(ROOT, ".env"), quiet: true });
    const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    await require(path.join(ROOT, "mail.js")).sendMail({
      to: TO_EMAIL, replyTo: "director@visa-sc.ru", noHold: true,
      subject: msgs.some((m) => /^Нет связи|не обновляется|не отвечает/.test(m)) ? "АТС: сбой линий" : "АТС: линии снова на связи",
      html: "<p>" + esc(text).replace(/\n/g, "<br>") + "</p>",
    });
  } catch (e) { console.error("mail", e.message); }
}
main().catch((e) => { console.error(new Date().toISOString(), e.message); process.exit(1); });
