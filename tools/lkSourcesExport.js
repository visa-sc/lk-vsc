// ─────────────────────────────────────────────────────────────────────────
// Выгрузка «откуда пришёл клиент ЛК» для модуля «Маркетинг» Кати (15.12.2026,
// просьба Кати в «Помощниках», разрешил Андрей).
//
// Раз в час (cron :23, не на круглой минуте) читает файлы ЛК на диске — сервер
// voyo не трогает, amoCRM не дёргает — и кладёт один JSON в закрытую папку Кати:
//   /home/kateadmin/from-andrey/lk-sources.json   (kateadmin, 600)
// Только источники и идентификаторы: без ФИО, документов, сумм и баллов.
// Описание полей — внутри файла (ключ "fields").
//
// Запуск: node tools/lkSourcesExport.js [--dry]   (--dry: печать сводки, без записи)
// Выключить: LK_SOURCES_EXPORT_OFF=1 в окружении cron или убрать строку #lk-sources-export.
// ─────────────────────────────────────────────────────────────────────────
"use strict";
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

if (process.env.LK_SOURCES_EXPORT_OFF === "1") process.exit(0);
const DRY = process.argv.includes("--dry");
const ROOT = path.join(__dirname, "..");
const OUT = process.env.LK_SOURCES_OUT || "/home/kateadmin/from-andrey/lk-sources.json";
const OWNER = "kateadmin";

const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, f), "utf8")); } catch (_) { return d; } };
const norm = (p) => { const d = String(p || "").replace(/\D/g, ""); if (d.length === 11 && /^[78]/.test(d)) return "7" + d.slice(1); if (d.length === 10) return "7" + d; return d.length >= 10 ? d : ""; };
const iso = (ms) => { const n = Number(ms); return n > 1e12 ? new Date(n + 3 * 3600e3).toISOString().replace("Z", "+03:00") : null; };
const tsOf = (v) => (v && typeof v === "object" ? Number(v.sentAt || v.clickedAt || v.ts || v.at) : Number(v)) || 0;

const authPhones = read(".lkAuthPhones.json", {});
const authStatus = read(".lkAuthStatus.json", {});
const firstQ = read(".lkFirstQuestionnaireLead.json", {});
const fbSent = read(".feedbackSent.json", {});
const fbClicked = read(".feedbackClicked.json", {});
const bref = read("betaReferrals.json", {});
const traffic = read(".trafficStats.json", {});

const rows = new Map();
const row = (p) => { const k = norm(p); if (!k) return null; if (!rows.has(k)) rows.set(k, { phone: k }); return rows.get(k); };
const stamp = (r, ms) => { const n = Number(ms) || 0; if (n > (r._ch || 0)) r._ch = n; };

for (const [p, ts] of Object.entries(authPhones)) { const r = row(p); if (!r) continue; r.firstLkLoginAt = iso(ts); stamp(r, ts); }
for (const [p, s] of Object.entries(authStatus)) {
  const r = row(p); if (!r || !s || typeof s !== "object") continue;
  r.amoAtFirstLogin = {
    leadId: s.leadId ? String(s.leadId) : null,
    pipeline: s.pipeline || null,
    status: s.status || null,
    responsible: s.responsibleName || null,
    noLead: !!s.noLead,
    capturedAt: iso(s.capturedTs || s.ts),
    exact: s.captured === "auth",
  };
  stamp(r, s.capturedTs || s.ts);
}
for (const [p, q] of Object.entries(firstQ)) {
  const r = row(p); if (!r || !q || !q.leadId) continue;
  r.firstQuestionnaire = { leadId: String(q.leadId), at: iso(q.firstAt) };
  stamp(r, q.firstAt);
}
for (const [p, v] of Object.entries(fbSent)) { const r = row(p); if (!r) continue; (r.smsInvite = r.smsInvite || {}).sentAt = iso(tsOf(v)); stamp(r, tsOf(v)); }
for (const [p, v] of Object.entries(fbClicked)) { const r = row(p); if (!r) continue; (r.smsInvite = r.smsInvite || {}).clickedAt = iso(tsOf(v)); stamp(r, tsOf(v)); }
for (const [p, v] of Object.entries(bref.referredBy || {})) {
  const r = row(p); if (!r || !v) continue;
  r.referral = { code: v.code || null, at: iso(v.ts), via: v.src || null, status: v.status || null };
  stamp(r, v.ts);
}

const clients = [...rows.values()]
  .map((r) => { const o = Object.assign({}, r, { changedAt: iso(r._ch) }); delete o._ch; return o; })
  .sort((a, b) => String(a.firstLkLoginAt || a.changedAt || "").localeCompare(String(b.firstLkLoginAt || b.changedAt || "")));

const landingDaily = {};
for (const [day, v] of Object.entries(traffic.visits || {})) landingDaily[day] = Object.assign({}, landingDaily[day], { visits: v });
for (const [day, v] of Object.entries(traffic.conversions || {})) landingDaily[day] = Object.assign({}, landingDaily[day], { registrations: v });

const out = {
  generatedAt: iso(Date.now()),
  refresh: "раз в час, в :23 МСК",
  count: clients.length,
  fields: {
    phone: "номер клиента 7XXXXXXXXXX — стабильный ID клиента ЛК (вход в ЛК только по номеру); по нему же контакт в amoCRM",
    firstLkLoginAt: "первый вход в ЛК (уникальная авторизация). Пишется один раз, при следующих входах НЕ меняется. Учёт с 06.2026",
    amoAtFirstLogin: "снимок сделки amoCRM в момент первого входа: leadId, воронка, этап, ответственный. exact=false — снимок сделан позже входа (до 16.06.2026 снимков не было). Один раз, не меняется",
    firstQuestionnaire: "первый опросник, отправленный из ЛК: leadId сделки amoCRM и время. Один раз, не меняется",
    smsInvite: "клиент получил SMS-приглашение в ЛК (sentAt) и открыл ссылку (clickedAt)",
    referral: "регистрация по реферальному коду другого клиента: код, время, через что (register и т. п.), статус бонуса",
    changedAt: "время последнего изменения любой из записей клиента — фильтр для почасового обновления (брать changedAt > прошлой выгрузки)",
    landingDaily: "по дням МСК, без номеров: заходы на лендинги welcome / welcome_schengen / welcome_japan (visits, yd = из Яндекс.Директа) и регистрации в ЛК (registrations, byPage — с какого лендинга)",
  },
  notStored: "ЛК НЕ хранит по клиенту UTM-метки, реферер, страницу входа и канал: по номеру этого нет нигде в ЛК. Сделки, созданные регистрацией в ЛК, помечены в amoCRM тегом «VOYO». Первый источник заявок с сайтов (UTM, Roistat) — в полях сделки amoCRM",
  clients,
  landingDaily,
};

if (DRY) {
  const sample = clients.find((c) => c.amoAtFirstLogin && c.firstQuestionnaire) || clients[0];
  console.log(JSON.stringify({ count: clients.length, bytes: JSON.stringify(out).length, sample }, null, 1));
  process.exit(0);
}
const tmp = OUT + ".tmp";
fs.writeFileSync(tmp, JSON.stringify(out, null, 1), { mode: 0o600 });
spawnSync("chown", [OWNER + ":" + OWNER, tmp]);
fs.chmodSync(tmp, 0o600);
fs.renameSync(tmp, OUT);
