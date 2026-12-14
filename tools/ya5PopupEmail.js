#!/usr/bin/env node
/* ─────────────────────────────────────────────────────────────────────────────
 * ya5PopupEmail — обработчик очереди email из окна YA5 на visa-sc.ru (A/B-тест Петрова,
 * разрешение Андрея 14.12.2026). Контракт — /var/www/mskcopy/docs/YA5-POPUP-2026-12-14.md.
 *
 * Каждую минуту (cron, один экземпляр под flock):
 *   1) GET  {сайт}/leads/api/popup-email/pending   (заголовок x-spbcopy-token из .env сайта);
 *   2) письмо ещё не ушло → одно письмо по шаблону /leads/api/popup-email/template через наш SMTP
 *      (mail.js, отправитель «Visa Services Center»). Ключ идемпотентности deliveryKey: принятое
 *      транспортом записывается в .ya5PopupSent.json и второй раз не уходит, даже если ack не дошёл;
 *   3) CRM ещё не обновлена и у заявки есть amoLeadId + amoContactId → GET контакта, PATCH только поля
 *      EMAIL (все прежние адреса сохраняются), GET для проверки. Сделки и контакты НЕ создаём никогда;
 *      нет amo-связи — ждём, её проставит обычная выгрузка msk-amo;
 *   4) POST /leads/api/popup-email/ack {id, emailSentAt?, crmUpdatedAt?, amoLeadId, amoContactId, messageId?}.
 * amo — не чаще 1 запроса в 1,1 с. Временный сбой — повтор на следующем заходе (до 10 попыток письма).
 *
 * Запуск: node tools/ya5PopupEmail.js [--dry]     Выключатель: YA5_POPUP_OFF=1 в .env voyo.
 * Журнал: /var/log/ya5-popup-email.log (без адресов: только id заявки и статусы).
 * ───────────────────────────────────────────────────────────────────────────── */
"use strict";
const fs = require("fs"), path = require("path");
const ROOT = path.join(__dirname, "..");
require(path.join(ROOT, "node_modules", "dotenv")).config({ path: path.join(ROOT, ".env"), quiet: true });
const axios = require(path.join(ROOT, "node_modules", "axios"));
const { sendMail } = require(path.join(ROOT, "mail.js"));

const DRY = process.argv.includes("--dry");
const SITE_ENV = process.env.YA5_SITE_ENV || "/var/www/mskcopy/.env";
const API = (process.env.YA5_SITE_API || "https://msk.voyotravel.ru").replace(/\/$/, "");
const LEDGER = path.join(ROOT, ".ya5PopupSent.json");
const MAX_MAIL_TRIES = 10;
const log = (s) => console.log(new Date().toISOString() + " " + s);

let SITE_TOKEN = "";
try { SITE_TOKEN = require(path.join(ROOT, "node_modules", "dotenv")).parse(fs.readFileSync(SITE_ENV)).SPBCOPY_API_TOKEN || ""; } catch (_) {}
const AMO_TOKEN = process.env.AMO_ACCESS_TOKEN;
const SUB = String(process.env.AMO_SUBDOMAIN || "").replace(/^https?:\/\//, "").replace(/\..*/, "");
const AMO = "https://" + SUB + ".amocrm.ru";

const readLedger = () => { try { return JSON.parse(fs.readFileSync(LEDGER, "utf8")); } catch (_) { return {}; } };
const writeLedger = (o) => { const t = LEDGER + ".tmp"; fs.writeFileSync(t, JSON.stringify(o, null, 1), { mode: 0o600 }); fs.renameSync(t, LEDGER); };
const site = (method, p, data) => axios({ method, url: API + p, data, timeout: 30000, headers: { "x-spbcopy-token": SITE_TOKEN } }).then((r) => r.data);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let last = 0;
async function amo(method, url, data) {
  for (let a = 1; a <= 4; a++) {
    const wait = last + 1100 - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    let r;
    try { r = await axios({ method, url: AMO + url, data, headers: { Authorization: "Bearer " + AMO_TOKEN }, validateStatus: null, timeout: 45000 }); }
    catch (e) { await sleep(3000 * a); continue; }
    if (r.status === 429) { await sleep(5000 * a); continue; }
    if (r.status >= 200 && r.status < 300) return r.data;
    throw new Error("amo " + method + " " + url.replace(/\d+/g, "N") + ": HTTP " + r.status);
  }
  throw new Error("amo не ответил");
}
const emailsOf = (c) => {
  const f = ((c && c.custom_fields_values) || []).find((x) => x.field_code === "EMAIL");
  return f ? f : null;
};

async function crmUpdate(job) {
  const lead = await amo("get", "/api/v4/leads/" + Number(job.amoLeadId) + "?with=contacts");
  const linked = ((lead && lead._embedded && lead._embedded.contacts) || []).some((c) => Number(c.id) === Number(job.amoContactId));
  if (!linked) throw new Error("контакт не привязан к сделке — не трогаем");
  const c = await amo("get", "/api/v4/contacts/" + Number(job.amoContactId));
  const f = emailsOf(c);
  const want = String(job.email).trim().toLowerCase();
  const have = f ? f.values.map((v) => String(v.value || "").trim().toLowerCase()) : [];
  if (!have.includes(want)) {
    const values = (f ? f.values.map((v) => (v.enum_code ? { value: v.value, enum_code: v.enum_code } : { value: v.value })) : [])
      .concat([{ value: job.email, enum_code: "WORK" }]);
    if (DRY) { log("  #" + job.id + " пробно: дописал бы email в контакт (было адресов " + have.length + ")"); return null; }
    await amo("patch", "/api/v4/contacts/" + Number(job.amoContactId), { custom_fields_values: [{ field_code: "EMAIL", values }] });
    const chk = emailsOf(await amo("get", "/api/v4/contacts/" + Number(job.amoContactId)));
    const now = chk ? chk.values.map((v) => String(v.value || "").trim().toLowerCase()) : [];
    if (!now.includes(want) || have.some((h) => !now.includes(h))) throw new Error("после PATCH адреса контакта не сошлись");
  }
  return new Date().toISOString();
}

(async () => {
  if (process.env.YA5_POPUP_OFF === "1") return;
  if (!SITE_TOKEN) return log("нет SPBCOPY_API_TOKEN в " + SITE_ENV);
  const { jobs } = await site("get", "/leads/api/popup-email/pending");
  if (!Array.isArray(jobs) || !jobs.length) return;
  const ledger = readLedger();
  let tpl = null;
  for (const job of jobs) {
    if (!job || !job.id || !job.email || !job.deliveryKey) continue;
    const ack = { id: job.id };
    const L = ledger[job.deliveryKey] || (ledger[job.deliveryKey] = { tries: 0 });
    // ── письмо ──
    if (!job.emailSentAt) {
      if (L.sentAt) { ack.emailSentAt = L.sentAt; ack.messageId = L.messageId; }          // ушло раньше, ack не дошёл
      else if (L.tries < MAX_MAIL_TRIES) {
        if (!tpl) tpl = (await site("get", "/leads/api/popup-email/template")).html;
        if (!tpl || tpl.length < 500) throw new Error("пустой шаблон письма");
        if (DRY) log("  #" + job.id + " пробно: отправил бы письмо «" + job.subject + "»");
        else {
          L.tries++;
          const r = await sendMail({ to: job.email, subject: job.subject || "Ваш промокод YA5", html: tpl, fromName: "Visa Services Center", noHold: true });
          if (r && r.ok) { L.sentAt = new Date().toISOString(); L.messageId = String(r.id || ""); ack.emailSentAt = L.sentAt; ack.messageId = L.messageId; log("  #" + job.id + " письмо принято SMTP"); }
          else log("  #" + job.id + " письмо: сбой (" + String((r && r.error) || "").slice(0, 120) + "), попытка " + L.tries);
          writeLedger(ledger);
        }
      }
    }
    // ── CRM ──
    if (!job.crmUpdatedAt && job.amoLeadId && job.amoContactId) {
      try {
        const at = await crmUpdate(job);
        if (at) { ack.crmUpdatedAt = at; ack.amoLeadId = Number(job.amoLeadId); ack.amoContactId = Number(job.amoContactId); log("  #" + job.id + " email в контакте amo"); }
      } catch (e) { log("  #" + job.id + " CRM: " + e.message); }
    }
    if (!DRY && (ack.emailSentAt || ack.crmUpdatedAt)) {
      try { await site("post", "/leads/api/popup-email/ack", ack); }
      catch (e) { log("  #" + job.id + " ack не принят: " + ((e.response && e.response.status) || e.message)); }
    }
  }
})().catch((e) => { log("ошибка: " + e.message); process.exit(1); });
