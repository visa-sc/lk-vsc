// ─────────────────────────────────────────────────────────────────────────────
// visa-sc.com — англоязычный лендинг «ВНЖ Испании» (копия visa-sc.ru/spain_vnzh/).
// Сам сайт — статика, её отдаёт nginx из /var/www/visa-sc-com. Сюда nginx
// проксирует ТОЛЬКО /api/vscom-lead (с Host: voyotravel.ru, чтобы не задевать
// host-зависимую логику основного приложения).
//
// КУДА ПАДАЮТ ЗАЯВКИ:
//   1) Письмо на VSCOM_LEADS_EMAIL (по умолчанию director@visa-sc.ru).
//      Отправитель — noreply@voyotravel.ru (SMTP_FROM основного приложения),
//      чтобы не заводить платную рассылку на info@visa-sc.com. Это ОСНОВНОЙ
//      и единственный канал доставки.
//   2) Локальный журнал .vscomLeads.json рядом с server.js — последние 2000
//      заявок, страховка на случай проблем с почтой.
//   3) amoCRM — для ВНЖ из рекламы Meta (spain-fb*) ВКЛЮЧЕНА с 14.10.2026, формат
//      питерского сайта, тег Facebook/Instagram (VSCOM_META_AMO=0 — выключить).
//      Для остальных форм ВЫКЛЮЧЕНА (решение Андрея 27.08.2026). Включается VSCOM_AMO=1:
//      тогда создаётся контакт + сделка «Отдел продаж» → «Ещё не связывались»
//      с тегом VSCOM_AMO_TAG и примечанием со всеми полями формы.
//
// Приложение НИКОГДА не отвечает клиенту ошибкой, если заявка легла хотя бы в
// журнал: для посетителя важно увидеть «спасибо», разбор проблем — наше дело.
// ─────────────────────────────────────────────────────────────────────────────
const fs = require("fs");
const path = require("path");
const adsource = require("./adsource");

const LEADS_FILE = path.join(__dirname, ".vscomLeads.json");
// Журнал переходов в мессенджеры с первого экрана. Мессенджер у нас общий на все
// каналы, поэтому по самой переписке источник не определить — фиксируем сам клик.
const CLICKS_FILE = path.join(__dirname, ".vscomClicks.json");
const LEADS_EMAIL = process.env.VSCOM_LEADS_EMAIL || "director@visa-sc.ru";
const AMO_TAG = process.env.VSCOM_AMO_TAG || "VSC-EN";
// 27.08.2026 заявки шли только письмом; с 18.10.2026 (Андрей) — снова в amoCRM,
// а письмом только если amo не приняла. Выключить выгрузку: VSCOM_AMO=0.
const AMO_ENABLED = process.env.VSCOM_AMO !== "0";
const PIPELINE_NAME = "отдел продаж";
const STATUS_NAME = "ещё не связывались";
const MAX_STORED = 2000;

// Заголовки полей формы для примечания в amo и для письма.
const FORM_TITLES = {
  hero: "Hero form (free consultation)",
  quiz: "Quiz (4 questions)",
  short: "Short form (callback)",
  final: "Final form (full request)",
  callback: "Header callback"
};

// ── журнал ───────────────────────────────────────────────────────────────────
function loadLeads() {
  try {
    return JSON.parse(fs.readFileSync(LEADS_FILE, "utf8"));
  } catch (_) {
    return [];
  }
}

function saveLead(entry) {
  const all = loadLeads();
  all.push(entry);
  const trimmed = all.length > MAX_STORED ? all.slice(all.length - MAX_STORED) : all;
  fs.writeFileSync(LEADS_FILE, JSON.stringify(trimmed, null, 2));
}

// ── заказ со страниц ETA ─────────────────────────────────────────────────────
const MAX_TRAVELLERS = 10;

function sanitizeOrder(o) {
  if (!o || typeof o !== "object") return null;
  const list = Array.isArray(o.travellers) ? o.travellers.slice(0, MAX_TRAVELLERS) : [];
  return {
    product: clean(o.product, 40),
    tier: clean(o.tier, 40),
    tierLabel: clean(o.tierLabel, 80),
    priceEach: clean(o.priceEach, 20),
    total: clean(o.total, 20),
    travellers: list.map((t) => ({
      passport: clean(t && t.passport, 60),
      firstName: clean(t && t.firstName, 80),
      lastName: clean(t && t.lastName, 80),
      birth: clean(t && t.birth, 20),
      gender: clean(t && t.gender, 20)
    })).filter((t) => t.firstName || t.lastName)
  };
}

// ── журнал кликов по мессенджерам ────────────────────────────────────────────
// С 14.09 сюда пишутся и просмотры страницы карт (view) — запас подняли.
const MAX_CLICKS = 20000;

function loadClicks() {
  try {
    return JSON.parse(fs.readFileSync(CLICKS_FILE, "utf8"));
  } catch (_) {
    return [];
  }
}

function saveClick(entry) {
  const all = loadClicks();
  all.push(entry);
  const trimmed = all.length > MAX_CLICKS ? all.slice(all.length - MAX_CLICKS) : all;
  fs.writeFileSync(CLICKS_FILE, JSON.stringify(trimmed));
}

// ── антиспам: не больше 5 заявок с одного IP за 10 минут ─────────────────────
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 5;
const _hits = new Map();

function rateOk(ip) {
  const now = Date.now();
  const list = (_hits.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (list.length >= RATE_MAX) {
    _hits.set(ip, list);
    return false;
  }
  list.push(now);
  _hits.set(ip, list);
  if (_hits.size > 5000) _hits.clear();
  return true;
}

// ── вспомогательное ──────────────────────────────────────────────────────────
function clean(v, max = 500) {
  return String(v == null ? "" : v).replace(/\s+/g, " ").trim().slice(0, max);
}

function digitsOnly(v) {
  return String(v || "").replace(/\D/g, "");
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Плоский список «поле: значение» — один и тот же и для примечания, и для письма.
function leadRows(lead) {
  const rows = [];
  if (lead.answers) {
    // Лид-форма Meta: сначала ответы анкеты — ради них менеджер и откроет примечание.
    lead.answers.forEach(([q, a]) => rows.push([q, a]));
    if (lead.name) rows.push(["Имя", lead.name]);
    rows.push(["Телефон", lead.phoneDisplay]);
    if (lead.email) rows.push(["Почта", lead.email]);
    if (lead.campaign) rows.push(["Кампания", lead.campaign]);
    if (lead.ad) rows.push(["Объявление", lead.ad]);
    rows.push(["Заявка Meta", lead.metaId]);
    rows.push(["Получена", lead.at]);
    return rows;
  }
  rows.push(["Source", lead.form === "spain-ga2" ? formTitles(lead.form)[0] : "visa-sc.com (English landing, Spain residency)"]);
  rows.push(["Form", FORM_TITLES[lead.form] || lead.form || "unknown"]);
  if (lead.name) rows.push(["Name", lead.name]);
  rows.push(["Phone", lead.phoneDisplay]);
  if (lead.email) rows.push(["Email", lead.email]);
  if (lead.employment) rows.push(["Employment", lead.employment]);
  if (lead.citizenship) rows.push(["Citizenship", lead.citizenship]);
  if (lead.comment) rows.push(["Comment", lead.comment]);
  if (lead.quiz) {
    if (lead.quiz.citizenship) rows.push(["Quiz: citizenship", lead.quiz.citizenship]);
    if (lead.quiz.location) rows.push(["Quiz: currently in", lead.quiz.location]);
    if (lead.quiz.qualification) rows.push(["Quiz: degree / experience", lead.quiz.qualification]);
    if (lead.quiz.income) rows.push(["Quiz: remote income", lead.quiz.income]);
    if (lead.quiz.incomeLevel) rows.push(["Анкета: доход в месяц", lead.quiz.incomeLevel]);
    if (lead.quiz.price) rows.push(["Анкета: цена подходит", lead.quiz.price]);
    if (lead.quiz.timing) rows.push(["Анкета: когда переезд", lead.quiz.timing]);
    if (lead.quiz.contact) rows.push(["Анкета: связь", lead.quiz.contact]);
  }
  if (lead.order) {
    const o = lead.order;
    if (o.tierLabel) rows.push(["Тариф", `${o.tierLabel} · ${o.priceEach} за человека`]);
    if (o.total) rows.push(["Итого", o.total]);
    (o.travellers || []).forEach((t, i) => {
      const parts = [t.firstName, t.lastName].filter(Boolean).join(" ");
      const extra = [t.passport, t.birth, t.gender].filter(Boolean).join(" · ");
      rows.push([`Путешественник ${i + 1}`, extra ? `${parts} (${extra})` : parts]);
    });
  }
  if (lead.page) rows.push(["Page", lead.page]);
  if (lead.referrer) rows.push(["Referrer", lead.referrer]);
  if (lead.lang) rows.push(["Browser language", lead.lang]);
  const utmKeys = Object.keys(lead.utm || {});
  if (utmKeys.length) rows.push(["UTM", utmKeys.map((k) => `${k}=${lead.utm[k]}`).join(", ")]);
  rows.push(["Received", lead.at]);
  return rows;
}

// ── ВНЖ из рекламы Meta → amoCRM в питерском формате (14.10.2026) ─────────────
// Решение Андрея: заявки со spain.visa-sc.com/fb заводим сразу, как сайт Питера
// (tools/spbAmoPush.js): Отдел Продаж → Ещё не связывались, ответственный
// Visa Services Center, те же поля сделки; тег — Facebook или Instagram (по
// тому, откуда пришёл человек). Остальные формы visa-sc.com по-прежнему только
// письмом (VSCOM_AMO). Выключатель: VSCOM_META_AMO=0.
const META_AMO_ENABLED = process.env.VSCOM_META_AMO !== "0";
const MA = {
  pipeline: 138231, status: 10687611, responsible: 787932,
  f: { page: 479442, url: 568514, form: 479444, created: 571230, ip: 460012,
    utm_source: 447606, utm_medium: 447608, utm_campaign: 447610, utm_term: 447612, utm_content: 545395 },
  selects: [[572046, 1091296], [571454, 1091282], [572064, 1091330]],   // Не Wazzup, Не звонок, Новое обращение
  contactSource: [571754, 1090890]                                        // «Источник» контакта = Основной
};
// Что за страница под Meta: ВНЖ (spain-fb), виза США (usa-fb), Великобритания (uk-fb) — 14.10.2026.
const META_PAGES = {
  "spain-fb": { deal: "Заявка на ВНЖ Испании", page: "ВНЖ Испании: все преимущества жизни в Европе", url: "https://spain.visa-sc.com/fb", what: "ВНЖ Испании" },
  "usa-fb":   { deal: "Заявка на визу в США", page: "Виза в США от 3 дней, на срок до 10 лет", url: "https://visa-sc.com/usa/fb", what: "виза в США" },
  "uk-fb":    { deal: "Заявка на визу в Великобританию", page: "Виза в Великобританию от 3 рабочих дней", url: "https://visa-sc.com/britain/fb", what: "виза в Великобританию" },
  // Лид-форма Meta (анкета внутри Instagram/Facebook, 15.12.2026): заявки забирает metaLeadAds.js.
  "spain-lf": { deal: "Заявка на ВНЖ Испании", page: "ВНЖ Испании: лид-форма Meta с анкетой", url: "https://spain.visa-sc.com/fb", what: "ВНЖ Испании" },
  // Не Meta: анкета-фильтр под Google Ads (15.12.2026) — тот же питерский формат, тег Google Ads.
  "spain-ga2": { deal: "Заявка на ВНЖ Испании, анкета", page: "ВНЖ Испании: анкета-фильтр", url: "https://spain.visa-sc.com/ga2", what: "ВНЖ Испании", net: "Google Ads" }
};
function metaPageOf(lead) {
  const f = String(lead.form || "");
  return META_PAGES[Object.keys(META_PAGES).find((k) => f === k || f.startsWith(k + "-"))] || null;
}
function isMetaVnj(lead) {
  return !!metaPageOf(lead);
}
function metaNetwork(lead) {
  const mp = metaPageOf(lead);
  if (mp && mp.net) return mp.net;
  if (lead.net) return lead.net;           // лид-форма: площадку называет сама Meta (platform ig/fb)
  const u = lead.utm || {};
  if (/instagram/i.test(lead.referrer || "") || /^(instagram|ig)$/i.test(u.utm_source || "") ||
      /^ig$/i.test(u.site_source_name || "")) return "Instagram";
  return "Facebook";
}
async function pushMetaVnjToAmo(lead, deps) {
  const { amoPost, findMatchingContacts, amoBaseUrl } = deps;
  const baseUrl = amoBaseUrl();
  const net = metaNetwork(lead);
  const mp = metaPageOf(lead);
  const txt = (id, v) => (v ? { field_id: id, values: [{ value: String(v).slice(0, 250) }] } : null);
  const u = lead.utm || {};

  let contactId = null;
  try {
    const existing = await findMatchingContacts(baseUrl, lead.phoneDigits);
    if (existing && existing.length) contactId = existing[0].id;
  } catch (e) {
    console.error("VSCOM meta amo find contact:", e.message);
  }
  if (!contactId) {
    const cf = [{ field_code: "PHONE", values: [{ value: lead.phoneDisplay, enum_code: "WORK" }] },
      { field_id: MA.contactSource[0], values: [{ enum_id: MA.contactSource[1] }] }];
    if (lead.email) cf.push({ field_code: "EMAIL", values: [{ value: lead.email, enum_code: "WORK" }] });
    const c = await amoPost(`${baseUrl}/api/v4/contacts`, [{ name: lead.name || "Клиент", custom_fields_values: cf }]);
    contactId = c?._embedded?.contacts?.[0]?.id;
    if (!contactId) throw new Error("не удалось создать контакт");
  }

  const fields = [
    txt(MA.f.page, mp.page),
    txt(MA.f.url, (lead.page || mp.url).split("?")[0]),
    txt(MA.f.form, mp.what + " (" + net + ")"),
    { field_id: MA.f.created, values: [{ value: Math.floor(Date.parse(lead.at) / 1000) }] },
    txt(MA.f.ip, lead.ip),
    txt(MA.f.utm_source, u.utm_source), txt(MA.f.utm_medium, u.utm_medium),
    txt(MA.f.utm_campaign, u.utm_campaign), txt(MA.f.utm_term, u.utm_term), txt(MA.f.utm_content, u.utm_content)
  ].concat(MA.selects.map(([id, e]) => ({ field_id: id, values: [{ enum_id: e }] }))).filter(Boolean);

  const lr = await amoPost(`${baseUrl}/api/v4/leads`, [{
    name: mp.deal + " (" + net + ")",
    pipeline_id: MA.pipeline, status_id: MA.status, responsible_user_id: MA.responsible,
    custom_fields_values: fields,
    _embedded: { contacts: [{ id: contactId }], tags: [{ name: net }] }
  }]);
  const leadId = lr?._embedded?.leads?.[0]?.id;
  if (!leadId) throw new Error("не удалось создать сделку");
  try {
    await amoPost(`${baseUrl}/api/v4/leads/${leadId}/notes`, [{ note_type: "common", params: {
      text: (lead.answers
        ? "Квалифицированная заявка с " + net + ": лид-форма Meta, анкета пройдена (" + mp.what + ").\n"
        : "Заявка с рекламы " + net + " — " + mp.url.replace("https://", "") + " (" + mp.what + ").\n") +
        leadRows(lead).map(([k, v]) => `${k}: ${v}`).join("\n") } }]);
  } catch (e) {
    console.error("VSCOM meta amo note:", e.message);
  }
  return { contactId, leadId };
}

// ── amoCRM: контакт (без дублей) + сделка + закреплённое примечание ──────────
async function pushToAmo(lead, deps) {
  const { amoGetAllPages, amoPost, findMatchingContacts, amoBaseUrl, normalizeText } = deps;
  const baseUrl = amoBaseUrl();
  const phone = lead.phoneDigits;

  let contactId = null;
  try {
    const existing = await findMatchingContacts(baseUrl, phone);
    if (existing && existing.length) contactId = existing[0].id;
  } catch (e) {
    console.error("VSCOM amo find contact:", e.message);
  }

  if (!contactId) {
    const contactBody = [{
      name: lead.name || lead.phoneDisplay,
      custom_fields_values: [{
        field_code: "PHONE",
        values: [{ value: lead.phoneDisplay, enum_code: "WORK" }]
      }].concat(lead.email ? [{
        field_code: "EMAIL",
        values: [{ value: lead.email, enum_code: "WORK" }]
      }] : [])
    }];
    const created = await amoPost(`${baseUrl}/api/v4/contacts`, contactBody);
    contactId = created?._embedded?.contacts?.[0]?.id;
    if (!contactId) throw new Error("не удалось создать контакт");
  }

  // Воронка «Отдел продаж» → «Ещё не связывались» (как при регистрации в ЛК).
  const pipelines = await amoGetAllPages(`${baseUrl}/api/v4/leads/pipelines`);
  let pipelineId = null;
  let statusId = null;
  for (const p of pipelines) {
    const pname = normalizeText(p.name);
    if (pname === PIPELINE_NAME || pname.startsWith(PIPELINE_NAME)) {
      pipelineId = p.id;
      const statuses = await amoGetAllPages(`${baseUrl}/api/v4/leads/pipelines/${p.id}/statuses`);
      for (const s of statuses) {
        if (normalizeText(s.name) === STATUS_NAME) { statusId = s.id; break; }
      }
      break;
    }
  }
  if (!pipelineId || !statusId) throw new Error("не найдена воронка/статус «Отдел продаж» → «Ещё не связывались»");

  const leadBody = [{
    name: "ВНЖ Испании — заявка с visa-sc.com (EN)",
    pipeline_id: pipelineId,
    status_id: statusId,
    _embedded: {
      contacts: [{ id: contactId }],
      tags: [{ name: AMO_TAG }]
    }
  }];
  const created = await amoPost(`${baseUrl}/api/v4/leads`, leadBody);
  const leadId = created?._embedded?.leads?.[0]?.id;
  if (!leadId) throw new Error("не удалось создать сделку");

  const noteText = [
    "Заявка с англоязычного лендинга visa-sc.com (ВНЖ Испании).",
    "Клиент пишет и, скорее всего, говорит по-английски.",
    ""
  ].concat(leadRows(lead).map(([k, v]) => `${k}: ${v}`)).join("\n");

  try {
    await amoPost(`${baseUrl}/api/v4/leads/${leadId}/notes`, [{
      note_type: "common",
      is_pinned: true,
      params: { text: noteText }
    }]);
  } catch (e) {
    console.error("VSCOM amo note:", e.message);
  }

  return { contactId, leadId };
}

// Одна ручка принимает заявки с четырёх разных страниц — подписываем письмо
// по источнику, иначе заявка с виз США приходит как «ВНЖ Испании».
const MAIL_TITLES = {
  "usa-ga":   ["Заявка с visa-sc.com/usa (визы США)", "visa-sc.com/usa: заявка"],
  "spain-ga": ["Заявка с spain.visa-sc.com/ga (ВНЖ Испании)", "spain.visa-sc.com: заявка"],
  "spain":    ["Заявка с spain.visa-sc.com (ВНЖ Испании)", "spain.visa-sc.com: заявка"],
  "spain-ga2": ["Заявка с spain.visa-sc.com/ga2 (ВНЖ Испании, анкета-фильтр, Google Ads)", "spain.visa-sc.com/ga2: анкета"],
  "spain-fb": ["Заявка с spain.visa-sc.com/fb (ВНЖ Испании, реклама Facebook/Instagram)", "spain.visa-sc.com/fb: заявка из Meta"],
  "usa-fb":   ["Заявка с visa-sc.com/usa/fb (виза в США, реклама Facebook/Instagram)", "visa-sc.com/usa/fb: заявка из Meta"],
  "uk-fb":    ["Заявка с visa-sc.com/britain/fb (виза в Великобританию, реклама Facebook/Instagram)", "visa-sc.com/britain/fb: заявка из Meta"],
  "ga":       ["Заявка с visa-sc.com/ga (английский лендинг, ВНЖ Испании)", "visa-sc.com: заявка"],
  "card-ga":  ["Заявка с visa-sc.com/virtual_card (виртуальные карты)", "visa-sc.com/virtual_card: заявка"],
  // Бразильские страницы ETA: пишут по-португальски, отвечать тоже по-португальски.
  "br-gb":    ["Pedido de visa-sc.com/br/gb (ETA Reino Unido, PT-BR)", "br/gb: pedido ETA UK"],
  "br-ca":    ["Pedido de visa-sc.com/br/canada (eTA Canadá, PT-BR)", "br/canada: pedido eTA Canadá"],
  "es-gb":    ["Solicitud de visa-sc.com/es/gb (ETA Reino Unido, ES)", "es/gb: solicitud ETA UK"],
  "it-gb":    ["Richiesta da visa-sc.com/it/gb (ETA Regno Unito, IT)", "it/gb: richiesta ETA UK"],
  "us-gb":    ["Application from visa-sc.com/us/gb (UK ETA, EN-US)", "us/gb: UK ETA application"]
};
function formTitles(form) {
  return MAIL_TITLES[form] || ["Заявка с visa-sc.com (английский лендинг, ВНЖ Испании)", "visa-sc.com: заявка"];
}

// ── письмо-дубль ─────────────────────────────────────────────────────────────
async function mailLead(lead, amo, deps) {
  const rows = leadRows(lead)
    .map(([k, v]) => `<tr><td style="padding:5px 12px 5px 0;color:#6b7280;white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:5px 0"><b>${esc(v)}</b></td></tr>`)
    .join("");
  // Когда amo отключена намеренно, красная плашка «не создана» только пугает.
  const amoLine = amo && amo.leadId
    ? `<p style="margin:0 0 14px">Сделка в amoCRM: <a href="${esc(deps.amoBaseUrl())}/leads/detail/${amo.leadId}">${amo.leadId}</a></p>`
    : (AMO_ENABLED
        ? `<p style="margin:0 0 14px;color:#b8351a">В amoCRM сделка НЕ создана, обработайте вручную.</p>`
        : "");
  const [heading, subjPrefix] = formTitles(lead.form);
  const html = `
    <div style="font-family:Arial,sans-serif;font-size:14px;color:#1b1f21">
      <h2 style="margin:0 0 10px;font-size:18px">${esc(heading)}</h2>
      ${amoLine}
      <table style="border-collapse:collapse">${rows}</table>
    </div>`;
  const res = await deps.sendMail({
    to: LEADS_EMAIL,
    subject: `${subjPrefix} ${lead.phoneDisplay}${lead.name ? " — " + lead.name : ""}`,
    html,
    text: leadRows(lead).map(([k, v]) => `${k}: ${v}`).join("\n")
  });
  if (!res.ok) throw new Error(res.error || "sendMail failed");
}

// ── маршрут ──────────────────────────────────────────────────────────────────
function mount(app, deps) {
  app.post("/api/vscom-lead", async (req, res) => {
    const b = req.body || {};

    // Ловушка для ботов: поле company скрыто через CSS, человек его не заполнит.
    if (clean(b.company)) return res.json({ ok: true });

    const ip = String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim();
    if (!rateOk(ip)) {
      return res.status(429).json({ ok: false, message: "Too many requests. Please call +7 495 369-18-67." });
    }

    const phoneDigits = digitsOnly(b.phone);
    if (phoneDigits.length < 9 || phoneDigits.length > 15) {
      return res.status(400).json({ ok: false, message: "Please enter a valid phone number with the country code." });
    }

    const lead = {
      at: new Date().toISOString(),
      form: clean(b.form, 40),
      name: clean(b.name, 120),
      phoneDigits,
      phoneDisplay: "+" + phoneDigits,
      email: clean(b.email, 160),
      employment: clean(b.employment, 60),
      citizenship: clean(b.citizenship, 60),
      comment: clean(b.comment, 1500),
      quiz: b.quiz && typeof b.quiz === "object" ? {
        citizenship: clean(b.quiz.citizenship, 60),
        location: clean(b.quiz.location, 60),
        qualification: clean(b.quiz.qualification, 60),
        income: clean(b.quiz.income, 60),
        // анкета-фильтр spain.visa-sc.com/ga2 (15.12.2026)
        incomeLevel: clean(b.quiz.incomeLevel, 60),
        price: clean(b.quiz.price, 60),
        timing: clean(b.quiz.timing, 60),
        contact: clean(b.quiz.contact, 80)
      } : null,
      // Заявка с бразильских страниц ETA — это уже оформление, а не просто
      // «перезвоните»: тариф и данные путешественников менеджеру нужны сразу.
      order: sanitizeOrder(b.order),
      page: clean(b.page, 400),
      referrer: clean(b.referrer, 400),
      lang: clean(b.lang, 20),
      utm: b.utm && typeof b.utm === "object" ? b.utm : {},
      ip
    };

    // 1) журнал — первым, он не должен зависеть ни от amo, ни от почты
    let stored = true;
    try {
      saveLead(lead);
    } catch (e) {
      stored = false;
      console.error("VSCOM lead store:", e.message);
    }

    // 2) amoCRM
    let amo = null;
    if (META_AMO_ENABLED && isMetaVnj(lead)) {
      try {
        amo = await pushMetaVnjToAmo(lead, deps);
        console.log(`VSCOM meta lead → amo: contact=${amo.contactId} lead=${amo.leadId} phone=${lead.phoneDisplay}`);
      } catch (e) {
        console.error("VSCOM meta lead → amo FAILED:", e.response?.data || e.message);
      }
    } else if (AMO_ENABLED) {
      try {
        amo = await pushToAmo(lead, deps);
        console.log(`VSCOM lead → amo: contact=${amo.contactId} lead=${amo.leadId} phone=${lead.phoneDisplay}`);
      } catch (e) {
        console.error("VSCOM lead → amo FAILED:", e.response?.data || e.message);
      }
    }

    // 3) письмо. Заявки, дошедшие до amoCRM, письмом не дублируем (Андрей: Meta — 14.10,
    // все остальные — 18.10.2026). Не дошла до amo — письмо уходит, чтобы не потерять.
    if (amo && amo.leadId) {
      return res.json({ ok: true });
    }
    try {
      await mailLead(lead, amo, deps);
    } catch (e) {
      console.error("VSCOM lead → mail FAILED:", e.message);
    }

    if (!stored && !amo) {
      return res.status(500).json({ ok: false, message: "Could not send the request. Please call +7 495 369-18-67." });
    }
    return res.json({ ok: true });
  });

  // Переход в мессенджер с лендинга. Приходит через navigator.sendBeacon, поэтому
  // отвечаем максимально дёшево и никогда не ошибкой: клиент уже ушёл в WhatsApp.
  app.post("/api/vscom-click", (req, res) => {
    res.status(204).end();
    try {
      const b = req.body || {};
      // card — переход по реферальной ссылке на выпуск карты: формы на той
      // странице нет, и это единственный след, что человек пошёл оформляться.
      const what = clean(b.messenger, 20);
      // phone — клик по номеру на странице. Сам звонок мы не видим (номер не наш),
      // но нажатие показывает намерение позвонить, а это уже сигнал интереса.
      // form_start — первое касание мастера оформления: человек начал вводить
      // данные. До конца дойдёт не каждый, но интерес уже проявлен.
      // view — открытие страницы живым браузером (раз за сессию), чтобы видеть
      // реальное число людей с рекламы, а не заходы серверов Google.
      // quiz_disq — анкета ga2 отсеяла человека (note: на каком вопросе и что ответил).
      if (!["whatsapp", "telegram", "card", "phone", "form_start", "view", "quiz_disq"].includes(what)) return;
      saveClick({
        at: new Date().toISOString(),
        messenger: what,
        form: clean(b.form, 40),
        note: clean(b.note, 200) || undefined,
        page: clean(b.page, 400),
        referrer: clean(b.referrer, 400),
        utm: adsource.cleanTouch(b.utm) || {},
        // первый и последний заход с метками — переживает возврат без gclid
        touch: adsource.cleanAds(b.touch),
        ip: String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim(),
        ua: clean(req.headers["user-agent"], 300)
      });
    } catch (e) {
      console.error("VSCOM click store:", e.message);
    }
  });

  // Просмотр журнала заявок — только для сотрудников (guard приходит извне).
  if (deps.requireStaff) {
    app.get("/admin/api/vscom-leads", deps.requireStaff, (req, res) => {
      res.json({ ok: true, leads: loadLeads().slice(-500).reverse() });
    });
  }

  // Лид-формы Meta (анкета внутри Instagram/Facebook) → amo тем же путём, что заявки сайта.
  try {
    const logged = new Set();
    require("./metaLeadAds").start(deps, async (lead, d) => {
      if (!logged.has(lead.metaId)) { logged.add(lead.metaId); try { saveLead(lead); } catch (_) {} }
      return pushMetaVnjToAmo(lead, d);
    });
  } catch (e) {
    console.error("META leadforms start:", e.message);
  }

  console.log(`VSCOM: /api/vscom-lead и /api/vscom-click смонтированы (amo=${AMO_ENABLED ? "вкл, тег " + AMO_TAG : "выкл"}, письма → ${LEADS_EMAIL})`);
}

module.exports = { mount, loadLeads, loadClicks };
