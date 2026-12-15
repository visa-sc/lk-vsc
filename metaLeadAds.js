// ─────────────────────────────────────────────────────────────────────────────
// Лид-формы Meta (Instagram/Facebook) → amoCRM (15.12.2026, просьба Андрея).
//
// Кампания «VSC VNJ Spain LAL+Form (11.01)» собирает заявки не на сайте, а в форме
// внутри Instagram/Facebook («VNJ Spain filter form», анкета из 4 вопросов с отсевом).
// Отсеянные анкетой лидами не становятся, сюда приходят только прошедшие.
// Раз в 5 минут забираем новые заявки через Graph API и заводим в amo ТОЧНО как
// заявки сайта spain.visa-sc.com/fb (vscom.pushMetaVnjToAmo): «Заявка на ВНЖ Испании
// (Instagram)», Отдел Продаж → Ещё не связывались, тег Instagram/Facebook, примечание
// «Квалифицированная заявка с Instagram» и все ответы анкеты.
//
// .env:
//   META_LEADS_TOKEN  — токен страницы VSC с правом leads_retrieval (вводит Андрей)
//   META_LEAD_FORMS   — id лид-форм через запятую
//   META_LEADS_OFF=1  — выключить
// Без токена модуль молчит (только строка в журнале при старте).
// Состояние: .metaLeadAds.json — какие заявки уже заведены (по id Meta), чтобы не
// было дублей и после перезапуска. Не дошла до amo — повторим в следующий проход,
// после 3 неудач письмо Андрею с данными заявки, чтобы не потерять.
// ─────────────────────────────────────────────────────────────────────────────
const fs = require("fs");
const path = require("path");

const STATE = path.join(__dirname, ".metaLeadAds.json");
const GRAPH = "https://graph.facebook.com/v21.0";
const EVERY_MS = 5 * 60 * 1000;
const MAX_TRIES = 3;

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE, "utf8")); } catch (_) { return { done: {}, fails: {} }; }
}
function saveState(s) {
  // старше 120 дней Meta заявки всё равно не отдаёт — не храним
  const cut = Date.now() - 120 * 864e5;
  for (const k of Object.keys(s.done)) if (s.done[k].t < cut) delete s.done[k];
  fs.writeFileSync(STATE + ".tmp", JSON.stringify(s));
  fs.renameSync(STATE + ".tmp", STATE);
}

// Ключи вопросов Meta делает из текста: «откуда_у_вас_основной_доход?» → «Откуда у вас основной доход?»
function prettyKey(k) {
  const s = String(k || "").replace(/_/g, " ").trim();
  return s ? s[0].toUpperCase() + s.slice(1) : s;
}
const CONTACT_KEYS = new Set(["full_name", "first_name", "last_name", "phone_number", "email", "work_email"]);

function toLead(m) {
  const fd = {};
  for (const f of m.field_data || []) fd[f.name] = (f.values || []).join(", ");
  const phoneDigits = String(fd.phone_number || "").replace(/\D/g, "").replace(/^8(\d{10})$/, "7$1");
  const name = fd.full_name || [fd.first_name, fd.last_name].filter(Boolean).join(" ");
  const answers = (m.field_data || []).filter((f) => !CONTACT_KEYS.has(f.name))
    .map((f) => [prettyKey(f.name), (f.values || []).join(", ")]);
  return {
    at: new Date(m.created_time || Date.now()).toISOString(),
    form: "spain-lf",
    metaId: m.id,
    net: m.platform === "ig" ? "Instagram" : "Facebook",
    name: String(name || "").slice(0, 120),
    phoneDigits,
    phoneDisplay: phoneDigits ? "+" + phoneDigits : "",
    email: String(fd.email || fd.work_email || "").slice(0, 160),
    answers,
    campaign: m.campaign_name || "",
    ad: m.ad_name || "",
    page: "https://spain.visa-sc.com/fb",
    utm: { utm_source: m.platform === "ig" ? "instagram" : "facebook", utm_medium: "leadform",
           utm_campaign: m.campaign_name || "", utm_content: m.ad_name || "" },
    ip: ""
  };
}

async function fetchLeads(formId, token) {
  const out = [];
  let url = `${GRAPH}/${formId}/leads?fields=id,created_time,field_data,platform,campaign_name,ad_name&limit=100&access_token=${encodeURIComponent(token)}`;
  for (let page = 0; url && page < 10; page++) {
    const r = await fetch(url);
    const j = await r.json();
    if (!r.ok || j.error) throw new Error((j.error && j.error.message) || ("HTTP " + r.status));
    out.push(...(j.data || []));
    url = j.paging && j.paging.next;
  }
  return out;
}

function start(deps, push) {
  const token = process.env.META_LEADS_TOKEN;
  const forms = String(process.env.META_LEAD_FORMS || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (process.env.META_LEADS_OFF === "1" || !token || !forms.length) {
    console.log("META leadforms: выключено (нет META_LEADS_TOKEN / META_LEAD_FORMS)");
    return;
  }
  let busy = false;
  let lastErrMail = 0;
  async function tick() {
    if (busy) return;
    busy = true;
    const st = loadState();
    try {
      for (const formId of forms) {
        const list = await fetchLeads(formId, token);
        for (const m of list.reverse()) {                     // старые первыми
          if (st.done[m.id]) continue;
          const lead = toLead(m);
          try {
            const amo = await push(lead, deps);
            st.done[m.id] = { t: Date.now(), lead: amo.leadId };
            console.log(`META leadform → amo: meta=${m.id} lead=${amo.leadId} ${lead.net} ${lead.phoneDisplay}`);
          } catch (e) {
            const n = (st.fails[m.id] || 0) + 1;
            st.fails[m.id] = n;
            console.error(`META leadform → amo FAILED (${n}/${MAX_TRIES}) meta=${m.id}:`, e.response?.data || e.message);
            if (n >= MAX_TRIES) {
              st.done[m.id] = { t: Date.now(), lead: null };
              const rows = lead.answers.concat([["Имя", lead.name], ["Телефон", lead.phoneDisplay], ["Почта", lead.email]])
                .map(([k, v]) => `${k}: ${v}`).join("<br>");
              try {
                await deps.sendMail({ to: "director@visa-sc.ru", noHold: true,
                  subject: "Заявка из лид-формы Meta НЕ попала в amo " + lead.phoneDisplay,
                  html: `<p>Заявка из ${lead.net} не завелась в amoCRM за ${MAX_TRIES} попытки, обработайте вручную.</p><p>${rows}</p>` });
              } catch (_) {}
            }
          }
          saveState(st);
        }
      }
    } catch (e) {
      console.error("META leadforms: Graph API:", e.message);
      // протух токен или отняли права — письмо не чаще раза в сутки
      if (Date.now() - lastErrMail > 864e5) {
        lastErrMail = Date.now();
        try {
          await deps.sendMail({ to: "director@visa-sc.ru",
            subject: "Лид-формы Meta: не могу забрать заявки",
            html: `<p>Сервер не может забрать заявки из лид-формы Meta, в amo они сейчас не попадают.</p><p>Ошибка Meta: ${String(e.message).replace(/</g, "&lt;")}</p>` });
        } catch (_) {}
      }
    } finally {
      busy = false;
    }
  }
  setTimeout(tick, 20 * 1000);
  setInterval(tick, EVERY_MS);
  console.log(`META leadforms: опрос раз в 5 мин, форм ${forms.length}`);
}

module.exports = { start, toLead };
