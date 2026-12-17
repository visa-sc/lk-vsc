#!/usr/bin/env node
/* ─────────────────────────────────────────────────────────────────────────────
 * visitStream — поток ВСЕХ распознанных визитов на сайтах Петербурга (spb.visa-sc.ru) и Москвы
 * (visa-sc.ru) до любых отсечений и распределения (запрос Codex Кати 17.12.2026 15:05 МСК,
 * Андрей: «сделай щас»).
 *
 * Зачем. Выгрузка spbReturnVisits (<site>-visits.json/.csv) содержит только «сигналы»: визиты,
 * прошедшие фильтры (не связался, не чаще раза в сутки, группа, rule.js). Для нового замера
 * Кате нужен сырой поток, а фильтры, группы и задачи она считает у себя.
 *
 * ТОЛЬКО ЧТЕНИЕ. Скрипт не пишет в amoCRM, не шлёт SMS, не трогает return-visits.json,
 * группы и задачи старой схемы. Читает журналы сайтов (visits/events), заявки (leads.json),
 * клики-звонки (calls.json) и локальную копию CRM (crm.db, readonly).
 *
 * Что пишет: /var/www/kateadmin/data/site-visits/stream/visits-<spb|msk>.ndjson — одна строка =
 * один законченный визит, файл только дописывается. У каждой строки seq (растёт на 1 без
 * пропусков внутри файла) и стабильный id. Дочитывать по курсору: «всё, где seq > последнего
 * прочитанного». Строку визита никогда не переписываем. Описание полей — README.md там же.
 *
 * Когда визит попадает в поток: через FINAL_MIN (75) минут после последнего захода — визит
 * закончен (пауза 30 мин) и окно «связался сам» (с 10 мин до визита по 60 мин после) закрыто.
 * Если человек опознан позже (оставил заявку через неделю), его прошлые визиты придут тогда,
 * с новыми seq: курсор их не пропустит.
 *
 * Запуск: node tools/visitStream.js [--dry] [--site spb|msk]
 *   cron: 3-59/10 * * * * … #visit-stream (не на круглых минутах).
 * ───────────────────────────────────────────────────────────────────────────── */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DRY = process.argv.includes("--dry");
const ONLY = (() => { const i = process.argv.indexOf("--site"); return i > 0 ? process.argv[i + 1] : null; })();
const OUT_DIR = process.env.VISIT_STREAM_DIR || "/var/www/kateadmin/data/site-visits/stream";
const KATE_DIR = "/var/www/kateadmin/data/site-visits";
const DB_PATH = process.env.AMOCOPY_DB || "/var/www/voyo/.amocopy-db/crm.db";
const SQLITE = process.env.SQLITE_MODULE || "/var/www/voyo/crm-svc/node_modules/better-sqlite3";
const SITES = {
  spb: { name: "spb.visa-sc.ru", stat: "/var/www/spbcopy/stat", leads: "/var/www/spbcopy/leads.json" },
  msk: { name: "visa-sc.ru", stat: "/var/www/mskcopy/stat", leads: "/var/www/mskcopy/leads.json" },
};
const SESSION_GAP = 30 * 60e3;          // как в spbReturnVisits: пауза 30 мин = новый визит
const FINAL = 75 * 60e3;                // визит закончен + закрыто окно «связался сам» (+60 мин) + запас на синхронизацию CRM
const BEFORE = 10 * 60e3, AFTER = 60 * 60e3;   // окно «связался сам», как в spbReturnVisits
// Активные статусы «оплачено, услуга не оказана» — по умолчанию как в spbReturnVisits; если у Кати
// в settings.json свой список — берём его.
const ACTIVE_DEFAULT = ["138231_83715629", "138231_85862533", "1309524_21271227", "1309524_21256761", "1309524_21232020",
  "1309524_70381749", "1309524_76835705", "1309524_21232023", "1309524_76836473", "1309524_30302436", "1309524_21256455",
  "1309524_21256203", "1309524_70957793", "1309524_70957929", "1309524_21256458", "1312578_21256590", "1312578_43200834",
  "1312578_21256593", "1312578_58406233", "1312578_58405049", "1312578_58405421", "1312578_22535466", "1312578_26918115",
  "1312578_21256668", "1312578_61251437", "1312578_76836369"];

const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (_) { return d; } };
const digits = (s) => String(s || "").replace(/\D/g, "").slice(-10);
// ISO с часовым поясом Москвы: 2026-12-17T15:28:51.535+03:00
const msk = (ms) => (ms ? new Date(ms + 3 * 3600e3).toISOString().replace("Z", "+03:00") : null);
const mskDay = (ms) => new Date(ms + 3 * 3600e3).toISOString().slice(0, 10);
const cleanPath = (p) => String(p || "").split(/[?#]/)[0] || "/";

function readLines(stat, kind) {
  const out = [];
  for (const f of fs.readdirSync(stat).filter((x) => x.startsWith(kind + "-") && x.endsWith(".jsonl")).sort().slice(-3))
    for (const l of fs.readFileSync(path.join(stat, f), "utf8").split("\n")) if (l.trim()) try { out.push(JSON.parse(l)); } catch (_) {}
  return out;
}

// Что уже выдано: читаем сам файл потока (он и есть состояние). Недописанную последнюю строку
// (обрыв записи) отрезаем, чтобы файл всегда состоял из целых строк.
function loadStream(file) {
  const ids = new Set();
  let seq = 0;
  if (!fs.existsSync(file)) return { ids, seq };
  let text = fs.readFileSync(file, "utf8");
  if (text && !text.endsWith("\n")) {
    const cut = text.lastIndexOf("\n") + 1;
    if (!DRY) fs.truncateSync(file, Buffer.byteLength(text.slice(0, cut)));
    text = text.slice(0, cut);
  }
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try { const j = JSON.parse(l); ids.add(j.id); seq = Math.max(seq, j.seq || 0); } catch (_) {}
  }
  return { ids, seq };
}

function run(siteKey, db, q, kateCfg) {
  const S = SITES[siteKey];
  const now = Date.now();
  const leads = readJson(S.leads, []).filter((e) => e.host && e.host !== "flexbe-archive" && !/voyotravel\.ru$/.test(e.host));
  const calls = readJson(path.join(S.stat, "calls.json"), {}).calls || [];
  const visits = readLines(S.stat, "visits");
  const events = readLines(S.stat, "events");
  if (!visits.length) return { site: S.name, added: 0, note: "нет журналов визитов" };

  // 1. кто есть кто: метка vid → контакт amo (самое раннее опознание), как в spbReturnVisits
  const known = new Map();
  const remember = (vid, contact, at, how) => {
    if (!vid || !contact) return;
    const t = Date.parse(at);
    const k = known.get(vid);
    if (!k || t < k.since) known.set(vid, { contact: Number(contact), since: t, how });
  };
  for (const l of leads) {
    const contact = (l.amo && l.amo.contactId) || (l.crm && l.crm.contactId);
    let vid = l.vid || "";
    if (!vid) {
      const e = events.find((x) => x.type === "form_submit" && x.page === l.pageUrl && Math.abs(Date.parse(x.at) - Date.parse(l.at)) < 3 * 60e3);
      if (e) vid = e.vid;
    }
    remember(vid, contact, l.at, "заявка");
  }
  for (const c of calls) remember(c.source && c.source.vid, c.contactId, c.at, "звонок по клику на номер");

  // 2. визиты опознанных (пауза 30 мин). Визиты, начавшиеся у самого края загруженных журналов,
  // пропускаем: их начало могло быть в уже выгруженном месяце, иначе id «поплыл» бы.
  let oldest = Infinity;
  for (const v of visits) { const t = Date.parse(v.at); if (t < oldest) oldest = t; }
  const byVid = new Map();
  for (const v of visits) if (known.has(v.vid)) (byVid.get(v.vid) || byVid.set(v.vid, []).get(v.vid)).push(v);
  const sessions = [];
  for (const [vid, list] of byVid) {
    list.sort((a, b) => (a.at < b.at ? -1 : 1));
    let cur = null;
    for (const v of list) {
      const t = Date.parse(v.at);
      if (!cur || t - cur.end > SESSION_GAP) { cur = { vid, start: t, end: t, hits: 0, pages: [], first: v }; sessions.push(cur); }
      cur.end = t;
      cur.hits++;
      const p = cleanPath(v.page);
      if (cur.pages[cur.pages.length - 1] !== p) cur.pages.push(p);
    }
  }

  const file = path.join(OUT_DIR, "visits-" + siteKey + ".ndjson");
  const st = loadStream(file);
  const legacy = readJson(path.join(S.stat, "return-visits.json"), { items: [] }).items || [];
  const legacyBy = new Map(legacy.map((x) => [x.key, x]));
  const lines = [];
  let seq = st.seq;

  for (const s of sessions.sort((a, b) => a.start - b.start || (a.vid < b.vid ? -1 : 1))) {
    if (now - s.end < FINAL) continue;                       // визит ещё не закончен / окно не закрыто
    if (s.start - oldest < SESSION_GAP + 60e3) continue;     // у края журналов
    const id = crypto.createHash("sha1").update(siteKey + "|" + s.vid + "|" + s.start).digest("hex").slice(0, 20);
    if (st.ids.has(id)) continue;
    const k = known.get(s.vid);
    const c = q.contact.get(k.contact);
    const phones = c ? String(c.phones || "").split(/[,;\s]+/).map(digits).filter((x) => x.length === 10) : [];
    const from = s.start - BEFORE, to = s.end + AFTER, fs_ = Math.floor(from / 1000), ts_ = Math.floor(to / 1000);
    // заявка с сайта в окне: по метке, контакту или телефону
    const leadHit = leads.filter((l) => { const t = Date.parse(l.at); return t >= from && t <= to && (l.vid === s.vid ||
      Number((l.amo && l.amo.contactId) || (l.crm && l.crm.contactId) || 0) === k.contact ||
      (phones.length && phones.includes(digits(((l.data && l.data.fields) || []).map((f) => (f.type === "phone" ? f.value : "")).join(""))))); });
    const callHit = calls.filter((x) => { const t = Date.parse(x.at); return t >= from && t <= to && (Number(x.contactId) === k.contact || (x.source && x.source.vid === s.vid)); });
    const amoCallIn = c ? q.callIn.get(k.contact, fs_, ts_).n + q.callInLead.get(k.contact, fs_, ts_).n : 0;
    const newDeal = c ? q.newLead.get(k.contact, fs_, ts_).n : 0;
    // защиты от контакта на момент выгрузки — те же, что у старой схемы (встроенное правило)
    const today = mskDay(now);
    const tasksToday = c ? q.active.all(k.contact, k.contact).filter((x) => x.complete_till && mskDay(x.complete_till * 1000) === today).length : 0;
    const paidDeals = c ? q.deals.all(k.contact).filter((x) => kateCfg.active.has(x.pipeline_id + "_" + x.status_id)).map((x) => x.id) : [];
    const old = legacyBy.get(s.vid + "|" + s.start);
    const src = s.first || {};
    lines.push({
      seq: ++seq, id, site: S.name, contactId: k.contact,
      start: msk(s.start), end: msk(s.end), durationSec: Math.round((s.end - s.start) / 1000), hits: s.hits,
      pages: s.pages.slice(0, 50), entryPage: s.pages[0] || "/",
      source: { channel: src.channel || "", utmSource: (src.utm && src.utm.utm_source) || "", utmTerm: (src.utm && src.utm.utm_term) || "",
        utmCampaign: (src.utm && src.utm.utm_campaign) || "", device: src.device || "" },
      identity: { knownSince: msk(k.since), knownBy: k.how,
        role: s.end < k.since - 5 * 60e3 ? "до опознания" : s.start < k.since + 5 * 60e3 ? "визит опознания" : "после опознания" },
      lead: { leadInWindow: leadHit.length > 0, leadFirstAt: leadHit.length ? msk(Math.min(...leadHit.map((l) => Date.parse(l.at)))) : null,
        clickCallInWindow: callHit.length > 0, amoIncomingCall: amoCallIn > 0, amoNewDeal: newDeal > 0,
        windowFrom: msk(from), windowTo: msk(to) },
      noContact: { contactDeleted: !c, contactedSelf: leadHit.length > 0 || callHit.length > 0 || amoCallIn > 0 || newDeal > 0,
        taskToday: tasksToday > 0, paidDealInWork: paidDeals.length > 0, paidDealIds: paidDeals.slice(0, 5), checkedAt: msk(now) },
      legacy: old ? { decision: old.decision || "", group: old.group || "", taskId: typeof old.taskId === "number" ? old.taskId : null } : null,
      emittedAt: msk(now),
    });
  }

  if (lines.length && !DRY) {
    if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });
    fs.appendFileSync(file, lines.map((x) => JSON.stringify(x)).join("\n") + "\n");
    const own = readJsonStat(KATE_DIR);
    if (own) for (const f of [OUT_DIR, file]) try { fs.chownSync(f, own.uid, own.gid); } catch (_) {}
  }
  return { site: S.name, sessions: sessions.length, added: lines.length, lastSeq: seq, sample: DRY ? lines.slice(-2) : undefined };
}
function readJsonStat(p) { try { return fs.statSync(p); } catch (_) { return null; } }

(() => {
  const Database = require(SQLITE);
  const db = new Database(DB_PATH, { readonly: true, fileMustExist: true });
  db.pragma("busy_timeout = 5000");
  const q = {
    contact: db.prepare("SELECT id, phones FROM contacts WHERE id = ?"),
    callIn: db.prepare("SELECT count(*) n FROM amo_notes WHERE entity_type = 'contacts' AND entity_id = ? AND note_type = 'call_in' AND created_at BETWEEN ? AND ?"),
    callInLead: db.prepare("SELECT count(*) n FROM amo_notes n JOIN lead_contacts lc ON lc.lead_id = n.entity_id WHERE n.entity_type = 'leads' AND lc.contact_id = ? AND n.note_type = 'call_in' AND n.created_at BETWEEN ? AND ?"),
    newLead: db.prepare("SELECT count(*) n FROM lead_contacts lc JOIN leads l ON l.id = lc.lead_id WHERE lc.contact_id = ? AND l.created_at BETWEEN ? AND ?"),
    active: db.prepare(`SELECT t.id, t.complete_till FROM tasks t WHERE t.is_completed = 0 AND (
      (t.entity_type = 'contacts' AND t.entity_id = ?) OR
      (t.entity_type = 'leads' AND t.entity_id IN (SELECT l.id FROM leads l JOIN lead_contacts lc ON lc.lead_id = l.id
        WHERE lc.contact_id = ? AND l.status_id NOT IN (142, 143))))`),
    deals: db.prepare("SELECT l.id, l.pipeline_id, l.status_id FROM leads l JOIN lead_contacts lc ON lc.lead_id = l.id WHERE lc.contact_id = ?"),
  };
  const f = readJson(path.join(KATE_DIR, "settings.json"), {});
  const res = [];
  for (const key of Object.keys(SITES)) {
    if (ONLY && ONLY !== key) continue;
    const c = Object.assign({}, f.common || {}, f[key] || {});
    const a = Array.isArray(c.activeDealStatuses) ? c.activeDealStatuses.map((x) => String(x).trim()).filter((x) => /^\d+_\d+$/.test(x)) : [];
    try { res.push(run(key, db, q, { active: new Set(a.length ? a : ACTIVE_DEFAULT) })); }
    catch (e) { res.push({ site: SITES[key].name, error: e.message }); }
  }
  db.close();
  const brief = res.map((r) => r.error ? `${r.site}: ОШИБКА ${r.error}` : `${r.site}: визитов ${r.sessions || 0}, новых в поток ${r.added}, seq ${r.lastSeq || 0}`).join("; ");
  if (DRY) console.log(JSON.stringify(res, null, 1));
  if (DRY || res.some((r) => r.added || r.error)) console.log(new Date().toISOString(), DRY ? "[dry]" : "", brief);
})();
