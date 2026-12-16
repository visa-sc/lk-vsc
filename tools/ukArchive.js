#!/usr/bin/env node
// Архив Англия / Великобритания на Яндекс.Диске, папка «Не трогать!».
//
// Делает то же, что сделали руками 16.12.2026 для периода 01.05.2026–15.12.2026:
//   1. Отбор по копии amoCRM (.amocopy-db/crm.db, только чтение):
//        оплаченные — «Дата оплаты» в периоде и «Страна оформления/услуга» с Великобританией
//                     (сейчас это «Великобритания|720» и «Великобритания с ТХ|720»), плюс оплаченные
//                     сделки, где Англия/Британия только в названии (доплаты, ошибочно выбранная страна);
//        не оплатили — сделка создана в периоде, без даты оплаты, Англия/Британия в стране, названии
//                     или полях заявки; без «Мусора», «Спама», «Дублей» и без тех, кто в периоде оплатил.
//   2. Данные оплаченных — из ЖИВОЙ amoCRM (только GET, один запрос в 1,5 с) в формате родной
//      выгрузки amo: те же 305 столбцов (шапка в ukArchive-header.json).
//   3. На Диске: «Не трогать!/<1 Мая 2026 - 15 Декабря 2026>/» — два xlsx и «Документы оплативших клиентов»:
//      по папке на сделку — копия amoCRM/Сделки/<id>, имя «Фамилия Имя Отчество <id>».
//        ФИО берётся из документов клиента (имена файлов, текст договоров и анкет pdf/docx) и принимается,
//        только если фамилия совпала с фамилией в названии сделки; иначе папка называется названием
//        сделки (там фамилии клиентов), как в старых архивах. В PDF бывает «Щ» вместо «Д» — исправляется.
//      Внутри — «Другие сделки клиента»: папки дублей, доплат и повторных заявок тех же клиентов,
//        где есть файлы (кроме сделок с другой страной оформления и уже лежащих в прошлых архивах).
//      Если папка сделки уже есть — докопирует только новые файлы. Каждая копия сверяется с оригиналом по md5.
//
// Ничего не удаляет и не перезаписывает: что уже есть на Диске — пропускается. Перезапуск безопасен.
//
// Запуск — только на боевом сервере (нужны .env с токенами и копия amo):
//   cd /var/www/voyo && node tools/ukArchive.js 16.12.2026 31.05.2027 --dry     только посчитать
//   cd /var/www/voyo && node tools/ukArchive.js 16.12.2026 31.05.2027 --local   собрать xlsx в /root, Диск не трогать
//   cd /var/www/voyo && node tools/ukArchive.js 16.12.2026 31.05.2027           сделать всё
//   ... --folder "Своё имя папки"   (по умолчанию «16 Декабря 2026 - 31 Мая 2027»)
// Для чтения ФИО из PDF нужен pdf.js в tools/ukArchive-deps (уже лежит на сервере); без него PDF пропускаются.
const fs = require("fs"), path = require("path");
const APP = "/var/www/voyo";
require(APP + "/node_modules/dotenv").config({ path: APP + "/.env", quiet: true });
const axios = require(APP + "/node_modules/axios");
const JSZip = require(APP + "/node_modules/jszip");
let Sqlite; try { Sqlite = require(APP + "/crm-svc/node_modules/better-sqlite3"); } catch (_) { Sqlite = require(APP + "/node_modules/better-sqlite3"); }
let mammoth = null; try { mammoth = require(APP + "/node_modules/mammoth"); } catch (_) {}
const PDFJS = path.join(__dirname, "ukArchive-deps/node_modules/pdfjs-dist/legacy/build/pdf.mjs");

// ---------- настройки ----------
const F_COUNTRY = 427240;   // «Страна оформления/услуга»
const F_PAY = 427242;       // «Дата оплаты»
const IS_UK_COUNTRY = /британ/i;
const UK = /англи|британ|great britain|england|\buk\b|united kingdom/i;
const F_TEXT = [445390, 446188, 564044, 569572, 574050];   // «В какую страну требуется виза», «Название страны» и т. п. из заявок
const F_PAGE = [445382, 479442, 568514];                   // страница сайта, с которой пришла заявка
const PAGE_UK = /britain|великобрит|англи/i;
// «Страна поездки» (574342) НЕ учитываем: там «Великобритания» стоит по умолчанию у чужих сделок.
const SKIP_UNPAID = /^(Мусор|Спам|Дубль)/;
const DISK_ROOT = "disk:/Не трогать!", DEALS = "disk:/amoCRM/Сделки";
const DOCS = "Документы оплативших клиентов", RELATED = "Другие сделки клиента";
// соседняя сделка с пустой страной не берётся, если по названию она явно про другую страну и Британии там нет
const OTHER_COUNTRY = /япони|итали|франц|испан|герман|австрал|сша|кипр|швейцар|греци|канад|китай|шенген|шри-ланк|корея|мексик|индия|таиланд|турци|оаэ|египет|вьетнам/i;
const HEADER = path.join(__dirname, "ukArchive-header.json");

// ---------- аргументы ----------
const args = process.argv.slice(2);
const flag = (f) => args.includes(f);
const opt = (f) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : null; };
const dates = args.filter((a) => /^\d{2}\.\d{2}\.\d{4}$/.test(a));
if (dates.length !== 2) { console.log("Укажите период: node tools/ukArchive.js 16.12.2026 31.05.2027 [--dry | --local] [--folder \"Имя\"]"); process.exit(1); }
const MSK = 3 * 3600;
const parse = (s) => { const [d, m, y] = s.split(".").map(Number); return Date.UTC(y, m - 1, d) / 1000 - MSK; };
const FROM = parse(dates[0]), TO = parse(dates[1]) + 86400;   // включительно по МСК
const MONTHS = ["Января", "Февраля", "Марта", "Апреля", "Мая", "Июня", "Июля", "Августа", "Сентября", "Октября", "Ноября", "Декабря"];
const human = (s) => { const [d, m, y] = s.split(".").map(Number); return d + " " + MONTHS[m - 1] + " " + y; };
const FOLDER = DISK_ROOT + "/" + (opt("--folder") || human(dates[0]) + " - " + human(dates[1]));
const SPAN = dates[0] + "–" + dates[1];
const FILE_PAID = "Великобритания — оплатившие, выгрузка из amoCRM (" + SPAN + ").xlsx";
const FILE_UNPAID = "Великобритания — обращались, но не оплатили (" + SPAN + ").xlsx";

const p2 = (n) => String(n).padStart(2, "0");
const dmy = (ts) => { const d = new Date((Number(ts) + MSK) * 1000); return p2(d.getUTCDate()) + "." + p2(d.getUTCMonth() + 1) + "." + d.getUTCFullYear(); };
const dmyhms = (ts) => { const d = new Date((Number(ts) + MSK) * 1000); return dmy(ts) + " " + p2(d.getUTCHours()) + ":" + p2(d.getUTCMinutes()) + ":" + p2(d.getUTCSeconds()); };
const dmyhm = (ts) => dmyhms(ts).slice(0, 16);
const J = (s, d) => { try { return JSON.parse(s) || d; } catch (_) { return d; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date(Date.now() + MSK * 1000).toISOString().slice(11, 19), ...a);

const db = new Sqlite(APP + "/.amocopy-db/crm.db", { readonly: true, fileMustExist: true });
const users = Object.fromEntries(db.prepare("select id,name from users").all().map((r) => [r.id, r.name]));
const pipes = Object.fromEntries(db.prepare("select id,name from pipelines").all().map((r) => [r.id, r.name]));
const stats = Object.fromEntries(db.prepare("select pipeline_id,id,name from statuses").all().map((r) => [r.pipeline_id + ":" + r.id, r.name]));
const cfv = (cf, id) => { const f = cf.find((x) => x.field_id === id); return f && f.values ? f.values.map((x) => String(x.value)).join(", ") : ""; };

// ---------- 1. отбор по копии amo ----------
function select() {
  const paid = [], paidAnyUk = [], unpaid = [], recent = [];
  for (const L of db.prepare("select id,name,cf,created_at,pipeline_id,status_id,responsible_user_id,contact_ids from leads").iterate()) {
    const cf = J(L.cf, []);
    const country = cfv(cf, F_COUNTRY);
    const pay = Number(((cf.find((x) => x.field_id === F_PAY) || {}).values || [{}])[0].value || 0);
    const payIn = pay >= FROM && pay < TO;
    const ukCountry = IS_UK_COUNTRY.test(country), ukName = UK.test(L.name || "");
    const ukForm = F_TEXT.some((id) => UK.test(cfv(cf, id))) || F_PAGE.some((id) => PAGE_UK.test(cfv(cf, id)));
    const d = { id: L.id, name: L.name || "", created: L.created_at, country, pipe: pipes[L.pipeline_id] || "", st: stats[L.pipeline_id + ":" + L.status_id] || "",
      resp: users[L.responsible_user_id] || "", contacts: J(L.contact_ids, []) };
    if (payIn && (ukCountry || ukName)) paid.push(d);
    if (payIn && (ukCountry || ukName || ukForm)) paidAnyUk.push(d);
    else if (!pay && L.created_at >= FROM && L.created_at < TO && (ukCountry || ukName || ukForm)) unpaid.push(d);
    if (L.created_at >= FROM - 180 * 86400) recent.push(d);
  }
  const paidContacts = new Set(paidAnyUk.flatMap((d) => d.contacts));
  paid.sort((a, b) => b.created - a.created);
  // соседние сделки тех же клиентов (дубли, доплаты, повторные заявки), созданные не раньше чем за полгода до периода
  const paidIds = new Set(paid.map((d) => d.id)), owner = new Map();
  for (const d of paid) for (const c of d.contacts) owner.set(c, (owner.get(c) || []).concat(d.id));   // paid отсортированы: свежие сделки клиента первыми
  const related = recent.filter((d) => !paidIds.has(d.id) && d.contacts.some((c) => owner.has(c)))
    .filter((d) => (d.country ? IS_UK_COUNTRY.test(d.country) : !(OTHER_COUNTRY.test(d.name) && !UK.test(d.name))))
    .map((d) => ({ ...d, owners: [...new Set(d.contacts.flatMap((c) => owner.get(c) || []))] }));
  return { paid, related, unpaid: unpaid.filter((d) => !d.contacts.some((c) => paidContacts.has(c)) && !SKIP_UNPAID.test(d.st)) };
}

// ---------- 1б. ФИО для имени папки ----------
const W = "[А-ЯЁ][а-яё]+", FIO_END = "(?:вич|вна|ична|инична|оглы|кызы)";
const RX_FIO = new RegExp("(?<![А-Яа-яЁё])(" + W + "(?:-" + W + ")?)[\\s_]+(" + W + ")[\\s_]+(" + W.slice(0, -1) + "+" + FIO_END + ")(?![а-яё])", "gu");
const RX_FIO_UP = /(?<![А-ЯЁа-яё])([А-ЯЁ]{2,}(?:-[А-ЯЁ]{2,})?)\s+([А-ЯЁ]{2,})\s+([А-ЯЁ]{2,}(?:ВИЧ|ВНА|ИЧНА|ОГЛЫ|КЫЗЫ))(?![А-ЯЁа-яё])/gu;
const capW = (w) => w.split("-").map((x) => x.charAt(0) + x.slice(1).toLowerCase()).join("-");
const fioIn = (s) => [...String(s).matchAll(RX_FIO)].map((m) => m.slice(1, 4).join(" ")).concat([...String(s).matchAll(RX_FIO_UP)].map((m) => m.slice(1, 4).map(capW).join(" ")));
const SERVICE = /^(великобритания|британия|британии|англия|англии|вкб|uk|доплата|дубль|запись|только|бот|бота|переводы|перевод|спб|мск|екб|сделка|консультация|через|по|за|на|и|в|с|для|био|срочно|олимпикс|приглашение|приглашению|переоформление|переподача|загрузка|подгрузка|документов|доков|туризм|мес|года|лет|travel|history|бизнес|слот|акк|ускорение|проверка|новые|доки)$/i;
const surnamesOf = (deal) => { const ws = String(deal).split(/[^А-Яа-яЁё]+/).filter(Boolean); return ws.filter((w, i) => w.length >= 2 && (w[0] !== w[0].toLowerCase() || i === 0) && !SERVICE.test(w)); };
const stem = (w) => { w = w.toLowerCase().replace(/ё/g, "е"); for (const s of ["ыми", "ими", "ой", "ая", "ий", "ый", "ы", "и", "а", "я"]) if (w.endsWith(s) && w.length - s.length >= 2) { w = w.slice(0, -s.length); break; } return w; };
const lev = (a, b) => { let p = Array.from({ length: b.length + 1 }, (_, i) => i); for (let i = 1; i <= a.length; i++) { const q = [i]; for (let j = 1; j <= b.length; j++) q.push(Math.min(p[j] + 1, q[j - 1] + 1, p[j - 1] + (a[i - 1] !== b[j - 1] ? 1 : 0))); p = q; } return p[b.length]; };
const fixD = (x) => x.split(" ").map((w) => (w.startsWith("Щ") ? "Д" + w.slice(1) : w)).join(" ");   // в части PDF «Д» прочитывается как «Щ»
const cleanName = (s) => { s = String(s).replace(/[\\/\x00-\x1f]/g, "-").replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "").slice(0, 110); return s.charAt(0).toUpperCase() + s.slice(1); };
let pdfjs; const loadPdf = async () => { if (pdfjs === undefined) { try { pdfjs = await import(PDFJS); } catch (_) { pdfjs = null; log("pdf.js не найден — ФИО из PDF читаться не будут"); } } return pdfjs; };
async function docText(buf, ext) {
  try {
    if (ext === "docx" && mammoth) return (await mammoth.extractRawText({ buffer: buf })).value;
    if (ext === "pdf" && (await loadPdf())) {
      const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), verbosity: 0, disableFontFace: true }).promise;
      let t = ""; for (let i = 1; i <= Math.min(doc.numPages, 15); i++) t += (await (await doc.getPage(i)).getTextContent()).items.map((x) => x.str + (x.hasEOL ? "\n" : " ")).join("") + "\n";
      await doc.destroy(); return t;
    }
  } catch (_) {}
  return "";
}
const CONTRACT = /догов|(^|[\s_])дог[\s_.]|^[А-ЯA-Z]{2,4}-[А-ЯA-Z-]*\d{2,5}|contract/i, FORM = /анкет|опросн/i;
async function fioCandidates(folder) {   // ФИО из имён файлов (вес 3) и текста до трёх договоров/анкет (вес 2)
  const files = [], c = new Map(), add = (x, w) => c.set(x, (c.get(x) || 0) + w);
  const walk = async (p, rel, depth) => { const l = await ydList(p); if (!l) return; for (const it of l) { if (it.type === "file") files.push({ ...it, rel: rel + it.name }); else if (depth < 2 && it.name !== "Чаты" && it.name !== RELATED) await walk(it.path, rel + it.name + "/", depth + 1); } };
  await walk(folder, "", 0);
  files.forEach((f) => fioIn(f.rel.replace(/_/g, " ")).forEach((x) => add(x, 3)));
  const docs = files.filter((f) => /\.(pdf|docx)$/i.test(f.name) && (CONTRACT.test(f.name) || FORM.test(f.rel)) && f.size < 15e6)
    .sort((a, b) => (CONTRACT.test(b.name) ? 1 : 0) - (CONTRACT.test(a.name) ? 1 : 0)).slice(0, 3);
  for (const f of docs) {
    try {
      const r = await yd("get", "/resources/download", { path: f.path });
      const b = await axios.get(r.data.href, { responseType: "arraybuffer", timeout: 180000, maxRedirects: 5 });
      fioIn(await docText(Buffer.from(b.data), f.name.split(".").pop().toLowerCase())).forEach((x) => add(x, 2));
    } catch (_) {}
  }
  return c;
}
function folderName(d, contactFirst, cands, spread) {
  const sn = surnamesOf(d.name);
  let pick = null, best = 0;
  for (const [x] of [...cands].sort((a, b) => b[1] - a[1])) {
    for (let y of [x, fixD(x)]) {
      const s = y.split(" ")[0];
      const exact = sn.filter((w) => stem(s) === stem(w));
      const fuzzy = sn.filter((w) => { const a = stem(s), b = stem(w); return a === b || (Math.min(a.length, b.length) >= 5 && lev(a, b) <= 1); });
      if (exact.length && best < 3) { pick = y; best = 3; }
      else if (fuzzy.length && best < 2) { if (s.slice(-2) === fuzzy[0].slice(-2)) y = [fuzzy[0], ...y.split(" ").slice(1)].join(" "); pick = y; best = 2; }
      else if (!sn.length && contactFirst && y.split(" ")[1] === contactFirst && (spread.get(x) || 0) < 3 && best < 1) { pick = y; best = 1; }
    }
    if (best === 3) break;
  }
  if (pick) {
    const w = pick.split(" ");
    if (contactFirst && contactFirst.length >= 3 && w[1] !== contactFirst && w[1][0] === contactFirst[0] && lev(w[1], contactFirst) <= 2 && Math.abs(w[1].length - contactFirst.length) <= 1) w[1] = contactFirst;
    return w.join(" ") + " " + d.id;
  }
  const base = cleanName(d.name || "Сделка");
  return (!sn.length && contactFirst ? contactFirst + " - " + base : base) + " " + d.id;
}
const contactFirstOf = (id) => {
  const m = db.prepare("select contact_id from lead_contacts where lead_id=? and is_main=1").get(id);
  const cid = m ? m.contact_id : J((db.prepare("select contact_ids from leads where id=?").get(id) || {}).contact_ids, [])[0];
  const c = cid ? db.prepare("select name from contacts where id=?").get(cid) : null;
  return c && c.name ? String(c.name).trim().split(/\s+/)[0] : "";
};

// ---------- 2. оплаченные: живая amo в формате родной выгрузки ----------
const AMO = "https://" + String(process.env.AMO_SUBDOMAIN).replace(/\.amocrm\.ru$/, "") + ".amocrm.ru/api/v4";
let amoReqs = 0, amoLast = 0;
async function amo(p) {
  for (let attempt = 1; attempt <= 4; attempt++) {
    const wait = amoLast + 1500 - Date.now(); if (wait > 0) await sleep(wait);   // не чаще раза в 1,5 с: amo банит за частоту
    amoLast = Date.now(); amoReqs++;
    const r = await axios.get(AMO + p, { headers: { Authorization: "Bearer " + process.env.AMO_ACCESS_TOKEN }, timeout: 60000, validateStatus: () => true });
    if (r.status === 204) return null;
    if (r.status === 429 || r.status >= 500) { await sleep(15000 * attempt); continue; }
    if (r.status !== 200) throw new Error("amo " + r.status + " " + p.slice(0, 80));
    return r.data;
  }
  throw new Error("amo не отвечает: " + p.slice(0, 80));
}
const chunk = (a, n) => { const o = []; for (let i = 0; i < a.length; i += n) o.push(a.slice(i, i + n)); return o; };
async function paidRows(ids) {
  const HDR = JSON.parse(fs.readFileSync(HEADER, "utf8"));
  const defs = db.prepare("select entity,id,name,type,sort from cf_defs").all();
  const STD = ["ID", "Название сделки", "Компания", "Основной контакт", "Компания контакта", "Ответственный", "Этап сделки", "Воронка", "Бюджет", "Дата создания", "Кем создана", "Дата изменения", "Кем изменена", "Теги сделки", "Ближайшая задача", "Дата закрытия"];
  const PHONE = { "Рабочий телефон": "WORK", "Рабочий прямой телефон": "WORKDD", "Мобильный телефон": "MOB", "Факс": "FAX", "Домашний телефон": "HOME", "Другой телефон": "OTHER" };
  const EMAIL = { "Рабочий email": "WORK", "Личный email": "PRIV", "Другой email": "OTHER" };
  const IM = { "Skype": "SKYPE", "ICQ": "ICQ", "Jabber": "JABBER", "Google Talk": "GTALK", "MSN": "MSN", "Другой IM": "OTHER" };
  // столбец шапки → поле amo; одноимённые столбцы (Дата создания, utm_*…) раскладываются по порядку полей
  const used = new Set(), plan = [], hcount = {};
  HDR.forEach((h) => { const k = h.replace(/^'/, ""); hcount[k] = (hcount[k] || 0) + 1; });
  const byName = (ent, name) => defs.filter((d) => d.entity === ent && d.name === name && !used.has(d.id)).sort((a, b) => (a.sort - b.sort) || (a.id - b.id));
  HDR.forEach((h, j) => {
    if (j < STD.length && h === STD[j]) return plan.push({ k: "std", h });
    const hh = h.replace(/^'/, "");
    const m = hh.match(/^(.*) \(контакт\)$/);
    if (m) {
      if (PHONE[m[1]]) return plan.push({ k: "multi", code: "PHONE", e: PHONE[m[1]] });
      if (EMAIL[m[1]]) return plan.push({ k: "multi", code: "EMAIL", e: EMAIL[m[1]] });
      if (IM[m[1]]) return plan.push({ k: "multi", code: "IM", e: IM[m[1]] });
      const d = byName("contacts", m[1])[0]; if (d) { used.add(d.id); return plan.push({ k: "ccf", id: d.id, name: m[1], dup: hcount[hh] > 1 }); }
      return plan.push({ k: "none" });
    }
    const nm = hh.match(/^Примечание (\d)$/); if (nm) return plan.push({ k: "note", n: Number(nm[1]) });
    const d = byName("leads", hh)[0]; if (d) { used.add(d.id); return plan.push({ k: "lcf", id: d.id, name: hh, dup: hcount[hh] > 1 }); }
    plan.push({ k: "none" });
  });
  const fmtCf = (f) => {
    if (!f || !Array.isArray(f.values)) return "";
    const t = f.field_type;
    return f.values.map((v) => {
      const x = v.value;
      if (x === null || x === undefined || x === "") return "";
      if (t === "date_time" && /^\d+$/.test(String(x))) return dmyhms(x);
      if ((t === "date" || t === "birthday") && /^\d+$/.test(String(x))) return dmy(x);
      if (t === "checkbox") return x === true || x === "1" || x === 1 ? "1" : "0";
      return String(x);
    }).filter((s) => s !== "").join(", ");
  };
  const txt = (s) => (/^[+@=\-]/.test(s) ? "'" + s : s);   // как в выгрузке amo
  const leads = [];
  for (const c of chunk(ids, 50)) { const j = await amo("/leads?with=contacts,companies&limit=250&" + c.map((id) => "filter[id][]=" + id).join("&")); if (j && j._embedded) leads.push(...j._embedded.leads); }
  const cids = [...new Set(leads.flatMap((l) => ((l._embedded && l._embedded.contacts) || []).map((c) => c.id)))];
  const contacts = {};
  for (const c of chunk(cids, 50)) { const j = await amo("/contacts?with=companies&limit=250&" + c.map((id) => "filter[id][]=" + id).join("&")); if (j && j._embedded) j._embedded.contacts.forEach((x) => (contacts[x.id] = x)); }
  const compIds = [...new Set([...leads.flatMap((l) => ((l._embedded && l._embedded.companies) || []).map((c) => c.id)), ...Object.values(contacts).flatMap((c) => ((c._embedded && c._embedded.companies) || []).map((x) => x.id))])];
  const companies = {};
  for (const c of chunk(compIds, 50)) { const j = await amo("/companies?limit=250&" + c.map((id) => "filter[id][]=" + id).join("&")); if (j && j._embedded) j._embedded.companies.forEach((x) => (companies[x.id] = x.name)); }
  const notes = {};
  for (const c of chunk(leads.map((l) => l.id), 40)) {
    for (let page = 1; page < 60; page++) {
      const j = await amo("/leads/notes?limit=250&page=" + page + "&order[created_at]=asc&" + c.map((id) => "filter[entity_id][]=" + id).join("&"));
      if (!j || !j._embedded) break;
      j._embedded.notes.forEach((n) => (notes[n.entity_id] = notes[n.entity_id] || []).push(n));
      if (!j._links || !j._links.next) break;
    }
  }
  const order = new Map(ids.map((id, i) => [id, i]));
  leads.sort((a, b) => order.get(a.id) - order.get(b.id));
  const rows = leads.map((L) => {
    const cfm = Object.fromEntries((L.custom_fields_values || []).map((f) => [f.field_id, f]));
    const lc = ((L._embedded && L._embedded.contacts) || []).slice().sort((a, b) => (b.is_main ? 1 : 0) - (a.is_main ? 1 : 0));
    const cons = lc.map((c) => contacts[c.id]).filter(Boolean).slice(0, 1);   // поля контакта — только основного, как в amo
    const main = cons[0];
    const lcomp = ((L._embedded && L._embedded.companies) || [])[0];
    const ccomp = main && main._embedded && main._embedded.companies && main._embedded.companies[0];
    const ns = (notes[L.id] || []).filter((n) => n.note_type === "common").sort((a, b) => (a.created_at - b.created_at) || (a.id - b.id)).slice(-5);   // последние пять текстовых, от старых к новым
    const std = {
      "ID": String(L.id), "Название сделки": L.name || "", "Компания": lcomp ? companies[lcomp.id] || "" : "",
      "Основной контакт": main ? main.name : "", "Компания контакта": ccomp ? companies[ccomp.id] || "" : "",
      "Ответственный": users[L.responsible_user_id] || "", "Этап сделки": stats[L.pipeline_id + ":" + L.status_id] || "",
      "Воронка": pipes[L.pipeline_id] || "", "Бюджет": String(L.price || 0),
      "Дата создания": dmyhms(L.created_at), "Кем создана": users[L.created_by] || "",
      "Дата изменения": dmyhms(L.updated_at), "Кем изменена": users[L.updated_by] || "",
      "Теги сделки": [...new Set(((L._embedded && L._embedded.tags) || []).map((t) => t.name))].join(", "),
      "Ближайшая задача": L.closest_task_at ? dmyhm(L.closest_task_at) + ":00" : "",
      "Дата закрытия": L.closed_at ? dmyhm(L.closed_at) : "не закрыта",
    };
    return plan.map((p, j) => {
      if (p.k === "std") return std[HDR[j]];
      if (p.k === "lcf") { let f = cfm[p.id]; if ((!f || !fmtCf(f)) && !p.dup) f = (L.custom_fields_values || []).find((x) => x.field_name === p.name && fmtCf(x)); return txt(fmtCf(f)); }
      if (p.k === "ccf") { const v = []; cons.forEach((c) => { const cv = c.custom_fields_values || []; let f = cv.find((x) => x.field_id === p.id); if ((!f || !fmtCf(f)) && !p.dup) f = cv.find((x) => x.field_name === p.name && fmtCf(x)); const s = fmtCf(f); if (s) v.push(s); }); return txt(v.join(", ")); }
      if (p.k === "multi") { const v = []; cons.forEach((c) => (c.custom_fields_values || []).filter((f) => f.field_code === p.code).forEach((f) => (f.values || []).forEach((x) => { if (x.enum_code === p.e && x.value) v.push(String(x.value)); }))); return txt(v.join(", ")); }
      if (p.k === "note") { const n = ns[p.n - 1]; if (!n) return ""; return n.params && typeof n.params.text === "string" ? n.params.text : JSON.stringify(n.params || {}); }
      return "";
    });
  });
  const lost = ids.filter((id) => !leads.some((l) => l.id === id));
  return { hdr: HDR, rows, lost };
}

// ---------- 3. не оплатили: по контактам, из копии ----------
function unpaidRows(deals) {
  let loss = {}; try { loss = Object.fromEntries(db.prepare("select * from loss_reasons").all().map((r) => [r.id, r.name])); } catch (_) {}
  const leadQ = db.prepare("select tags,loss_reason_id from leads where id=?"), conQ = db.prepare("select * from contacts where id=?");
  const byContact = new Map();
  for (const d of deals) for (const c of d.contacts) { const a = byContact.get(c) || []; a.push(d); byContact.set(c, a); }
  const hdr = ["Контакт", "Телефоны", "Email", "Город", "Обращений за период", "Последнее обращение: дата", "ID сделки", "Название сделки",
    "Воронка", "Этап", "Причина отказа", "Ответственный", "Страна оформления", "Теги сделки", "Все сделки (ID)"];
  const rows = [];
  for (const [cid, ds] of byContact) {
    const c = conQ.get(cid); if (!c) continue;
    const phones = J(c.phones, []).filter(Boolean), emails = J(c.emails, []).filter((e) => e && e !== "0");
    if (!phones.length && !emails.length) continue;
    const city = ((J(c.cf, []).find((f) => f.field_name === "Из какого города") || {}).values || []).map((v) => v.value).join(", ");
    ds.sort((a, b) => b.created - a.created);
    const last = ds[0], L = leadQ.get(last.id) || {};
    rows.push({ t: last.created, r: [c.name || "", phones.join(", "), emails.join(", "), city, String(ds.length), dmy(last.created), String(last.id), last.name,
      last.pipe, last.st, loss[L.loss_reason_id] || "", last.resp, last.country, J(L.tags, []).join(", "), ds.map((d) => d.id).join(", ")] });
  }
  rows.sort((a, b) => b.t - a.t);
  return { hdr, rows: rows.map((x) => x.r), widths: [26, 30, 30, 16, 12, 16, 12, 40, 26, 26, 26, 22, 24, 24, 30] };
}

// ---------- xlsx без сторонних библиотек, кроме jszip ----------
const xe = (s) => String(s == null ? "" : s).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F￾￿]/g, "").slice(0, 32000)
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const col = (n) => { let s = ""; for (n++; n; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
async function xlsx(file, sheet, hdr, rows, o = {}) {
  const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
  const last = col(hdr.length - 1) + (rows.length + 1);
  const line = (r, i, bold) => '<row r="' + (i + 1) + '">' + r.map((v, j) => '<c r="' + col(j) + (i + 1) + '" t="inlineStr"' + (bold ? ' s="1"' : "") + '><is><t xml:space="preserve">' + xe(v) + "</t></is></c>").join("") + "</row>";
  const ws = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet ' + NS + ">" +
    (o.pretty ? '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' : "") +
    (o.widths ? "<cols>" + o.widths.map((w, j) => '<col min="' + (j + 1) + '" max="' + (j + 1) + '" width="' + w + '" customWidth="1"/>').join("") + "</cols>" : "") +
    "<sheetData>" + line(hdr, 0, o.pretty) + rows.map((r, i) => line(r, i + 1)).join("") + "</sheetData>" +
    (o.pretty ? '<autoFilter ref="A1:' + last + '"/>' : "") + "</worksheet>";
  const z = new JSZip();
  z.file("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>');
  z.file("_rels/.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>');
  z.file("xl/workbook.xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook ' + NS + '><sheets><sheet name="' + xe(sheet) + '" sheetId="1" r:id="rId1"/></sheets>' +
    (o.pretty ? '<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">\'' + xe(sheet) + "'!$A$1:$" + col(hdr.length - 1) + "$" + (rows.length + 1) + "</definedName></definedNames>" : "") + "</workbook>");
  z.file("xl/_rels/workbook.xml.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>');
  z.file("xl/styles.xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>');
  z.file("xl/worksheets/sheet1.xml", ws);
  fs.writeFileSync(file, await z.generateAsync({ type: "nodebuffer", compression: "DEFLATE" }), { mode: 0o600 });
}

// ---------- 4. Яндекс.Диск (никаких удалений и перезаписи) ----------
const YD = "https://cloud-api.yandex.net/v1/disk", YH = { Authorization: "OAuth " + process.env.YANDEX_DISK_TOKEN };
async function yd(method, p, params) {
  for (let i = 1; i <= 6; i++) {
    const r = await axios({ method, url: YD + p, params, headers: YH, timeout: 120000, validateStatus: () => true }).catch(() => ({ status: 599 }));
    if (r.status === 429 || r.status >= 500) { await sleep(5000 * i); continue; }
    return r;
  }
  throw new Error("Диск не отвечает: " + method + " " + p);
}
async function ydWait(r) {
  if (r.status !== 202) return r.status;
  for (let i = 0; i < 2400; i++) {
    await sleep(i < 10 ? 1000 : 3000);
    const s = await axios.get(r.data.href, { headers: YH, timeout: 60000, validateStatus: () => true }).catch(() => ({}));
    if (s.data && s.data.status === "success") return 201;
    if (s.data && s.data.status === "failed") return 500;
  }
  return 504;
}
const ydExists = async (p) => (await yd("get", "/resources", { path: p, limit: 0 })).status === 200;
async function ydMkdir(p) { const r = await yd("put", "/resources", { path: p }); if (r.status !== 201 && r.status !== 409) throw new Error("папка " + p + ": " + r.status); return r.status === 201 ? "создана" : "уже была"; }
async function ydList(p) {
  let off = 0, all = [];
  for (;;) {
    const r = await yd("get", "/resources", { path: p, limit: 1000, offset: off, fields: "_embedded.items.name,_embedded.items.type,_embedded.items.path,_embedded.items.md5,_embedded.items.size,_embedded.total" });
    if (r.status === 404) return null;
    if (r.status !== 200) throw new Error(p + ": " + r.status);
    const it = r.data._embedded.items; all = all.concat(it); off += it.length;
    if (!it.length || off >= r.data._embedded.total) return all;
  }
}
async function ydTree(p, rel = "", out = new Map()) {
  const l = await ydList(p); if (!l) return null;
  for (const it of l) { if (it.type === "file") out.set(rel + it.name, it.md5 + ":" + it.size); else await ydTree(it.path, rel + it.name + "/", out); }
  return out;
}
async function ydUpload(local, remote) {
  if (await ydExists(remote)) return "уже есть, не трогаю";
  const r = await yd("get", "/resources/upload", { path: remote, overwrite: false });
  if (r.status !== 200) throw new Error("загрузка " + remote + ": " + r.status);
  const up = await axios.put(r.data.href, fs.readFileSync(local), { timeout: 300000, maxBodyLength: Infinity, validateStatus: () => true });
  if (up.status !== 201 && up.status !== 202) throw new Error("загрузка " + remote + ": " + up.status);
  return "загружен";
}

// копирует файлы, которых нет в копии (появились после прошлого запуска); изменённые не перезаписывает
async function ydCopyMissing(src, dst, skipPrefix) {
  const a = await ydTree(src), b = (await ydTree(dst)) || new Map();
  let added = 0; const changed = [];
  for (const [rel, v] of a || []) {
    if (skipPrefix && rel.startsWith(skipPrefix)) continue;
    if (b.get(rel) === v) continue;
    if (b.has(rel)) { changed.push(rel); continue; }
    const dirs = rel.split("/").slice(0, -1);
    for (let i = 1; i <= dirs.length; i++) await yd("put", "/resources", { path: dst + "/" + dirs.slice(0, i).join("/") });
    if ((await ydWait(await yd("post", "/resources/copy", { from: src + "/" + rel, path: dst + "/" + rel, overwrite: false }))) === 201) added++;
  }
  return { added, changed };
}
const sameTree = (a, b, skipPrefix) => {
  if (!a || !b) return false;
  const bb = new Map([...b].filter(([k]) => !skipPrefix || !k.startsWith(skipPrefix)));
  return a.size === bb.size && [...a].every(([k, v]) => bb.get(k) === v);
};
const idOf = (name) => { const m = String(name).match(/(\d{7,9})$/); return m ? m[1] : null; };

// ---------- запуск ----------
(async () => {
  log("Период", SPAN, "→", FOLDER.replace("disk:", ""));
  const { paid, related, unpaid } = select();
  const unp = unpaidRows(unpaid);
  log("Оплаченных сделок:", paid.length, "| по стране:", paid.filter((d) => IS_UK_COUNTRY.test(d.country)).length, "| только по названию:", paid.filter((d) => !IS_UK_COUNTRY.test(d.country)).length);
  log("Не оплатили: сделок", unpaid.length, "| контактов в файле", unp.rows.length);
  log("Соседних сделок тех же клиентов (кандидаты, папки проверятся на Диске):", related.length);
  if (flag("--dry")) return log("--dry: только подсчёт, ничего не сделано");

  const ids = paid.map((d) => d.id);
  const ex = await paidRows(ids);
  log("Из живой amo:", ex.rows.length, "сделок, запросов", amoReqs, ex.lost.length ? "| НЕ НАЙДЕНЫ в amo: " + ex.lost.join(", ") : "");
  const tmp = fs.mkdtempSync("/root/ukArchive-");
  fs.chmodSync(tmp, 0o700);
  await xlsx(path.join(tmp, FILE_PAID), "Sheet1", ex.hdr, ex.rows);
  await xlsx(path.join(tmp, FILE_UNPAID), "Не оформились", unp.hdr, unp.rows, { pretty: true, widths: unp.widths });
  if (flag("--local")) return log("--local: файлы в", tmp, "(там данные клиентов — удалить после просмотра). Диск не трогал.");

  log("Папка:", await ydMkdir(FOLDER));
  const DOCS_DIR = FOLDER + "/" + DOCS;
  if (!(await ydExists(DOCS_DIR)) && (await ydExists(FOLDER + "/Копирование"))) log("«Копирование» → «" + DOCS + "»:", await ydWait(await yd("post", "/resources/move", { from: FOLDER + "/Копирование", path: DOCS_DIR, overwrite: false })));
  log(DOCS + ":", await ydMkdir(DOCS_DIR));
  log(FILE_PAID + ":", await ydUpload(path.join(tmp, FILE_PAID), FOLDER + "/" + FILE_PAID));
  log(FILE_UNPAID + ":", await ydUpload(path.join(tmp, FILE_UNPAID), FOLDER + "/" + FILE_UNPAID));
  fs.rmSync(tmp, { recursive: true, force: true });

  // что уже лежит в этом периоде (папки ищутся по ID в конце имени) и в прошлых архивах «Не трогать!»
  const here = new Map(((await ydList(DOCS_DIR)) || []).filter((x) => x.type === "dir").map((x) => [idOf(x.name), x.name]).filter(([k]) => k));
  const archived = new Set();
  for (const p of (await ydList(DISK_ROOT)) || []) {
    if (p.type !== "dir" || p.path.replace(/\/$/, "") === FOLDER) continue;
    for (const sub of (await ydList(p.path)) || []) if (sub.type === "dir") for (const x of (await ydList(sub.path)) || []) { const id = idOf(x.name); if (id) archived.add(id); }
  }
  log("В прошлых архивах сделок:", archived.size, "| в этом периоде уже есть папок:", here.size);

  // имена новых папок: ФИО из документов
  const need = [];
  for (const d of paid) {
    if (here.has(String(d.id))) continue;
    const s = await yd("get", "/resources", { path: DEALS + "/" + d.id, limit: 0, fields: "_embedded.total" });
    if (s.status === 200 && s.data._embedded && s.data._embedded.total) need.push(d);
  }
  const cands = new Map();
  for (const d of need) cands.set(d.id, await fioCandidates(DEALS + "/" + d.id));
  const spread = new Map(); for (const c of cands.values()) for (const x of c.keys()) spread.set(x, (spread.get(x) || 0) + 1);
  for (const c of cands.values()) for (const x of [...c.keys()]) if ((spread.get(x) || 0) >= 6) c.delete(x);   // встречается у многих клиентов — сотрудник/ИП
  const names = new Map(need.map((d) => [d.id, folderName(d, contactFirstOf(d.id), cands.get(d.id), spread)]));
  log("Новых папок:", need.length, "| с ФИО из документов:", [...names.values()].filter((n) => /(вич|вна|ична|оглы|кызы) \d+$/.test(n)).length);

  const res = { copied: [], had: [], noFolder: [], failed: [], added: 0, changed: [] };
  for (const d of paid) {
    const src = DEALS + "/" + d.id;
    if (here.has(String(d.id))) {
      const m = await ydCopyMissing(src, DOCS_DIR + "/" + here.get(String(d.id)), RELATED + "/");
      res.added += m.added; res.changed.push(...m.changed.map((x) => d.id + "/" + x)); res.had.push(d.id); continue;
    }
    if (!names.has(d.id)) { res.noFolder.push(d.id + " " + d.name); continue; }
    const st = await ydWait(await yd("post", "/resources/copy", { from: src, path: DOCS_DIR + "/" + names.get(d.id), overwrite: false }));
    if (st === 201) { res.copied.push(d.id); here.set(String(d.id), names.get(d.id)); } else res.failed.push(d.id + " (" + st + ")");
    if ((res.copied.length + res.failed.length) % 20 === 0) log("скопировано", res.copied.length, "ошибок", res.failed.length);
  }
  log("Папки сделок: скопировано", res.copied.length, "| уже были", res.had.length, "| докопировано новых файлов", res.added, "| ошибки", res.failed.length, res.failed.join(", "));
  if (res.changed.length) log("Файлы изменились в amo после копирования (копия не перезаписана):", res.changed.join(" ¦ "));
  if (res.noFolder.length) log("Без папки на Диске (" + res.noFolder.length + "):", res.noFolder.join(" ¦ "));

  // соседние сделки клиентов → «<папка клиента>/Другие сделки клиента/<название id>»
  const rel = { copied: 0, had: 0, skipped: 0, failed: [] };
  for (const r of related) {
    r.of = r.owners.find((o) => here.has(String(o)));   // к той оплаченной сделке клиента, у которой есть папка
    if (archived.has(String(r.id)) || !r.of) { rel.skipped++; continue; }
    const s = await yd("get", "/resources", { path: DEALS + "/" + r.id, limit: 0, fields: "_embedded.total" });
    if (s.status !== 200 || !(s.data._embedded && s.data._embedded.total)) continue;
    const base = DOCS_DIR + "/" + here.get(String(r.of)) + "/" + RELATED;
    await yd("put", "/resources", { path: base });
    const existing = ((await ydList(base)) || []).find((x) => idOf(x.name) === String(r.id));
    if (existing) { const m = await ydCopyMissing(DEALS + "/" + r.id, base + "/" + existing.name); res.added += m.added; rel.had++; continue; }
    const st = await ydWait(await yd("post", "/resources/copy", { from: DEALS + "/" + r.id, path: base + "/" + cleanName(r.name || "Сделка") + " " + r.id, overwrite: false }));
    if (st === 201) rel.copied++; else rel.failed.push(r.id + " (" + st + ")");
  }
  log("Другие сделки клиентов: скопировано", rel.copied, "| уже были", rel.had, "| в прошлых архивах/без папки клиента", rel.skipped, rel.failed.length ? "| ошибки " + rel.failed.join(", ") : "");

  // сверка: каждая папка — с оригиналом по md5 (папка клиента — без «Другие сделки клиента»)
  let ok = 0, files = 0, bytes = 0; const bad = [];
  for (const [id, name] of here) {
    const dst = DOCS_DIR + "/" + name, b = await ydTree(dst);
    const pairs = [[await ydTree(DEALS + "/" + id), b, RELATED + "/"]];
    for (const x of ((await ydList(dst + "/" + RELATED)) || [])) { const rid = idOf(x.name); if (rid) pairs.push([await ydTree(DEALS + "/" + rid), await ydTree(x.path), null]); }
    if (pairs.every(([a, c, skip]) => sameTree(a, c, skip))) { ok++; files += b.size; bytes += [...b.values()].reduce((s, v) => s + Number(v.split(":")[1] || 0), 0); }
    else bad.push(name);
  }
  log("Сверка с оригиналами по md5:", ok, "из", here.size, "папок | файлов", files, "|", (bytes / 1024 ** 3).toFixed(1), "ГБ", bad.length ? "| РАСХОЖДЕНИЯ: " + bad.join(" ¦ ") : "— всё совпало");
})().catch((e) => { log("ОШИБКА:", e.message); process.exit(1); });
