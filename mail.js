// Отправка писем через SMTP (mail.ru для домена voyotravel.ru).
// Конфиг из .env: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM.
// Используется для служебных писем сотрудникам (корректировки, приглашения).
const nodemailer = require("nodemailer");
const fs = require("fs");

let _t = null;
function transporter() {
  if (_t) return _t;
  const host = process.env.SMTP_HOST;
  const port = parseInt(process.env.SMTP_PORT || "465", 10);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  if (!host || !user || !pass) return null;
  _t = nodemailer.createTransport({
    host,
    port,
    secure: port === 465,
    auth: { user, pass }
  });
  return _t;
}

// ── Окно писем Андрею (11.12.2026, его просьба: «письма только с 8 утра пн до 15 дня пт,
// в выходные не надо»). Письмо, у которого ВСЕ получатели — director@visa-sc.ru, вне окна
// не уходит, а ложится в .mailHold и уходит первым рабочим утром (tools/mailHoldFlush.js,
// cron 08:00 пн–пт). Окно: пн–пт с 08:00, в пятницу до 15:00 (как у сторожа Рег.облака).
// Не держим: восстановление пароля и коды (нужны сразу), клиентские письма (fromName не VOYO).
// Не смогли положить в очередь — отправляем сразу: лучше лишнее письмо, чем потерянное.
// opts.noHold = true — отправить сейчас (так шлёт сама очередь).
const HOLD_TO = "director@visa-sc.ru";
const HOLD_DIR = process.env.MAIL_HOLD_DIR || "/var/www/voyo/.mailHold";
function mailWindowOpen(d) {
  const m = new Date((d || new Date()).getTime() + 3 * 3600e3);    // МСК без перехода на летнее
  const dow = m.getUTCDay(), h = m.getUTCHours();
  if (dow === 0 || dow === 6) return false;
  if (h < 8) return false;
  if (dow === 5 && h >= 15) return false;
  return true;
}
function onlyAndrey(o) {
  const all = [o.to, o.cc, o.bcc].filter(Boolean).map(String).join(",").toLowerCase().split(/[,;]/)
    .map((x) => x.replace(/^.*</, "").replace(/>.*$/, "").trim()).filter(Boolean);
  return all.length > 0 && all.every((a) => a === HOLD_TO);
}
function mayHold(o) {
  if (o.noHold || process.env.MAIL_HOLD === "0") return false;
  if (!onlyAndrey(o)) return false;
  if (o.fromName && String(o.fromName) !== "VOYO") return false;
  if (/восстановлен|парол|код подтвержд|код входа|код для входа/i.test(String(o.subject || ""))) return false;
  return !mailWindowOpen();
}
function holdMail(o) {
  fs.mkdirSync(HOLD_DIR, { recursive: true });
  const att = (o.attachments || []).map((a) => {
    if (a && a.path) return { filename: a.filename || require("path").basename(a.path), content: fs.readFileSync(a.path).toString("base64"), encoding: "base64" };
    if (a && a.content != null) return { filename: a.filename, content: Buffer.from(a.content).toString("base64"), encoding: "base64" };
    return null;
  }).filter(Boolean);
  const rec = { at: new Date().toISOString(), to: o.to, cc: o.cc || undefined, subject: o.subject, html: o.html,
                text: o.text || undefined, replyTo: o.replyTo || undefined, fromName: o.fromName || undefined, attachments: att };
  const f = require("path").join(HOLD_DIR, Date.now() + "-" + Math.random().toString(36).slice(2, 8) + ".json");
  fs.writeFileSync(f + ".tmp", JSON.stringify(rec));
  fs.renameSync(f + ".tmp", f);
  return f;
}

// sendMail({to, subject, html, text?, replyTo?, cc?, attachments?}) → {ok:true,id} | {ok:false,error}
// attachments — массив nodemailer: [{filename, path}] или [{filename, content}]
async function sendMail(opts) {
  try { if (mayHold(opts || {})) { const f = holdMail(opts); return { ok: true, id: "held:" + require("path").basename(f), held: true }; } }
  catch (_) { /* очередь не записалась — шлём сразу */ }
  const t = transporter();
  if (!t) return { ok: false, error: "SMTP не сконфигурирован" };
  const from = process.env.SMTP_FROM || process.env.SMTP_USER;
  try {
    const info = await t.sendMail({
      from: '"' + String(opts.fromName || "VOYO").replace(/"/g, "") + '" <' + from + '>',   // fromName — для писем VSC mobile
      to: opts.to,
      subject: opts.subject,
      html: opts.html,
      text: opts.text || undefined,
      replyTo: opts.replyTo || undefined,
      cc: opts.cc || undefined,
      attachments: opts.attachments || undefined
    });
    return { ok: true, id: info && info.messageId };
  } catch (e) {
    return { ok: false, error: e && e.message };
  }
}

module.exports = { sendMail, mailWindowOpen, HOLD_DIR };
