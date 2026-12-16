// ═══════════════════════════════════════════════════════════════════════════
// VOYO mobile — телеграм-бот продажи eSIM (t.me/esimvoyo_bot)
//
// Бот это ВТОРОЕ ЛИЦО того же сервиса: каталог, цены, промокоды, оплата и
// выдача живут в esim.js, бот только разговаривает с человеком и дёргает наш
// же HTTP-API на localhost. Поэтому правка цены или промокода на сайте сразу
// действует и в боте, дублировать логику не нужно.
//
// Поток: /start → страна → пакет → почта (для чека) → ссылка на оплату
//        → банк зовёт /esim/api/pay/notify → esim.js выдаёт eSIM и зовёт
//        onIssued → бот шлёт QR картинкой прямо в чат.
//
// Токен в .env: ESIM_TG_TOKEN. Секрет вебхука — ESIM_TG_SECRET (или считается
// от токена). В git не попадает ни то, ни другое.
// ═══════════════════════════════════════════════════════════════════════════
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const axios = require("axios");

const DIR = path.join(__dirname, ".esim");
const STATE_FILE = path.join(DIR, "tgstate.json");     // с кем на каком шаге говорим
const OFFSET_FILE = path.join(DIR, "tgoffset.json");   // на каком обновлении остановились
const TG_API = "https://api.telegram.org/bot";

// Токен и адрес ретранслятора читаем защитно. 12.09.2026 в .env дописали ключ
// АТС, а файл не заканчивался переносом строки: ключ приклеился к ESIM_TG_RELAY,
// адрес стал битым, ретранслятор отвечал 403, и бот молчал почти сутки.
// Теперь приклеенный хвост отрезается, а в лог и в статус пишется предупреждение.
// Токен телеграма имеет строгий вид «цифры:35 символов», по нему и вырезаем.
const TOKEN_RAW = String(process.env.ESIM_TG_TOKEN || "").trim();
const TOKEN_M = /^(\d{6,12}:[A-Za-z0-9_-]{35})/.exec(TOKEN_RAW);
const TOKEN = TOKEN_M ? TOKEN_M[1] : TOKEN_RAW;
const TOKEN_GLUED = !!TOKEN_M && TOKEN_M[1] !== TOKEN_RAW;
if (TOKEN_GLUED) console.error("tgbot: ESIM_TG_TOKEN в .env склеен с другой строкой — хвост отрезан");
// С прод-сервера исходящие к api.telegram.org не проходят, поэтому наружу
// ходим через свой ретранслятор на Deno (tools/deno-relay-telegram.ts).
function cleanRelay(raw) {
  return String(raw || "").split(/\s/)[0].replace(/[A-Z][A-Z0-9_]{2,}=.*$/, "").replace(/\/+$/, "");
}
const RELAY_RAW = String(process.env.ESIM_TG_RELAY || "");
const RELAY_GLUED = /\s|[A-Z][A-Z0-9_]{2,}=/.test(RELAY_RAW.trim());
if (RELAY_GLUED) console.error("tgbot: ESIM_TG_RELAY в .env склеен с другой строкой — хвост отрезан");
// Запасной ретранслятор: если основной лёг, бот сам переключится на него.
// Пока ESIM_TG_RELAY_FALLBACK не задан, работает только основной.
const RELAYS = [cleanRelay(RELAY_RAW), cleanRelay(process.env.ESIM_TG_RELAY_FALLBACK)].filter(Boolean);
let _relayIdx = 0;
const relay = () => RELAYS[_relayIdx] || "";
const RELAY = RELAYS[0] || "";
const WATCH_FILE = path.join(DIR, "tgwatch.json");     // с какого момента бот без связи и кому уже написали
const ALERT_AFTER_MS = 10 * 60 * 1000;                 // молчит дольше 10 минут — пишем
const ALERT_REPEAT_MS = 12 * 3600 * 1000;              // пока не починили — напоминаем раз в 12 часов
const ALERT_TO = process.env.ESIM_TG_ALERT_TO || "director@visa-sc.ru";
const SELF = process.env.ESIM_SELF_BASE || "http://127.0.0.1:3000";
const BASE_URL = process.env.ESIM_BASE_URL || "https://voyotravel.ru";
const UTM_PROMO = process.env.ESIM_UTM_PROMO || "VSC20OFF3";
// Автоматические SMS — −10%, массовые рассылки — −20% (как на сайте, 18.09.2026)
const UTM_PROMOS = { sms: process.env.ESIM_SMS_PROMO || "VSC10OFF", sms_mass: UTM_PROMO, email: UTM_PROMO, tg: UTM_PROMO };
const SUPPORT_TG = "";   // прямых ссылок на операторов больше нет — только кнопка «Поддержка»
const SITE_SHORT = (process.env.ESIM_REF_SITE || "https://voyomobile.ru").replace(/^https?:\/\//, "");
const BOT_NAME = process.env.ESIM_TG_USERNAME || "esimvoyo_bot";

function ready() { return !!TOKEN; }
// Режим: webhook (по умолчанию) или poll. Опрос оставлен как запасной путь и
// включается сам, если Телеграм перестаёт доставлять вебхуки (29.09.2026).
function tgMode() { return String(process.env.ESIM_TG_MODE || "webhook").toLowerCase(); }
const HOOK_BASE = (process.env.ESIM_TG_WEBHOOK_BASE || "https://voyovoyo.ru").replace(/\/+$/, "");
function hookSecret() {
  return process.env.ESIM_TG_SECRET ||
    crypto.createHash("sha256").update("tg:" + TOKEN).digest("hex").slice(0, 24);
}
function webhookPath() {
  const secret = process.env.ESIM_TG_SECRET ||
    crypto.createHash("sha256").update("tg:" + TOKEN).digest("hex").slice(0, 24);
  return "/tg/esim/" + secret;
}

// ─────────────────────────── состояние диалога ───────────────────────────
// Один файл на всех: чатов немного, а переживать рестарты нужно.
// партнёрский промокод агентства (поле partner в промокоде) или null
function partnerCode(c) {
  const code = String(c || "").toUpperCase(), p = readJson(path.join(DIR, "promos.json"), {})[code];
  return p && p.active !== false && p.partner ? code : null;
}
function readJson(f, dflt) { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (_) { return dflt; } }
function writeJson(f, d) {
  try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(f, JSON.stringify(d, null, 1), "utf8"); }
  catch (e) { console.error("tg write:", e.message); }
}
function getState(chatId) { return readJson(STATE_FILE, {})[String(chatId)] || {}; }
function setState(chatId, patch) {
  const all = readJson(STATE_FILE, {});
  const key = String(chatId);
  all[key] = Object.assign({}, all[key], patch, { ts: Date.now() });
  // Чистим совсем старые диалоги, чтобы файл не пух
  const cut = Date.now() - 180 * 24 * 3600 * 1000;
  Object.keys(all).forEach((k) => { if ((all[k].ts || 0) < cut) delete all[k]; });
  writeJson(STATE_FILE, all);
  return all[key];
}

// ─────────────────────────── разговор с Telegram ───────────────────────────
function callUrl(method) { return relay() ? relay() + "/" + method : TG_API + TOKEN + "/" + method; }
function callHeaders(extra) {
  return Object.assign({}, extra || {}, relay() ? { "X-Bot-Token": TOKEN } : {});
}
// Последняя ошибка связи — по ней сторож ставит диагноз в письме
let _lastErr = null;
// timeoutMs — для длинного опроса: getUpdates держит соединение 25 секунд, и
// при HTTP-таймауте 30 секунд зазора почти нет. Через ретранслятор ответ иногда
// не успевал, и нормальный опрос выглядел обрывом связи (21.09.2026).
// Тексты бота правит Андрей Петров (20.10.2026): esim-bot-texts.json — пары «как написано в коде» →
// «как показать». Подменяем в тексте сообщений, подписях и кнопках прямо перед отправкой, код бота
// не трогаем. Файл читается на лету. Телеграм не принял подменённый текст (сломанная разметка,
// слишком длинно) — сразу шлём исходный: клиент без ответа не останется.
const botTexts = require("./esim-content").jsonWatch(path.join(__dirname, "esim-bot-texts.json"), {});
let _btSrc = null, _btPairs = [];
function btPairs() {
  const j = botTexts();
  if (j !== _btSrc) {
    _btSrc = j;
    const r = (j && j.replace) || {};
    _btPairs = Object.keys(r).filter((k) => k.length >= 2 && typeof r[k] === "string" && r[k] !== k)
      .sort((a, b) => b.length - a.length).map((k) => [k, r[k]]);
  }
  return _btPairs;
}
function btApply(str) {
  if (typeof str !== "string" || !str) return str;
  let out = str;
  for (const [k, v] of btPairs()) if (out.indexOf(k) >= 0) out = out.split(k).join(v);
  return out;
}
// обратно: правленая надпись кнопки → как в коде (только целая надпись, не кусок)
function btBack(str) {
  for (const [k, v] of btPairs()) if (str === v.trim()) return k.trim();
  return str;
}
function btKeyboard(rm) {
  if (!rm || typeof rm !== "object") return rm;
  const rows = (x) => Array.isArray(x) ? x.map((row) => Array.isArray(row) ? row.map((btn) => btn && typeof btn.text === "string" ? Object.assign({}, btn, { text: btApply(btn.text) }) : btn) : row) : x;
  const o = Object.assign({}, rm);
  if (o.inline_keyboard) o.inline_keyboard = rows(o.inline_keyboard);
  if (o.keyboard) o.keyboard = rows(o.keyboard);
  return o;
}
const BT_METHODS = { sendMessage: 1, editMessageText: 1, editMessageReplyMarkup: 1, answerCallbackQuery: 1, editMessageCaption: 1 };
function btPayload(method, payload) {
  if (!BT_METHODS[method] || !payload || !btPairs().length) return null;
  const p = Object.assign({}, payload);
  if (typeof p.text === "string") p.text = btApply(p.text);
  if (typeof p.caption === "string") p.caption = btApply(p.caption);
  if (p.reply_markup) p.reply_markup = btKeyboard(p.reply_markup);
  return JSON.stringify(p) === JSON.stringify(payload) ? null : p;
}
async function tg(method, payload, opts) {
  const alt = btPayload(method, payload);
  if (alt) {
    const r = await tgRaw(method, alt, Object.assign({}, opts, { quiet: true }));
    if (r !== null || !(_lastErr && _lastErr.status === 400 && /parse|entit|too long|BUTTON|button|empty|tag/i.test(_lastErr.desc))) {
      if (r === null && !(opts && opts.quiet)) console.error("tg " + method + ":", _lastErr && _lastErr.desc);
      return r;
    }
    console.error("тексты бота: телеграм не принял правленый текст (" + _lastErr.desc + ") — отправлен исходный");
  }
  return tgRaw(method, payload, opts);
}
async function tgRaw(method, payload, opts) {
  try {
    const r = await axios.post(callUrl(method), payload, { timeout: (opts && opts.timeoutMs) || 30000, headers: callHeaders() });
    return r.data && r.data.result;
  } catch (e) {
    const d = e.response && e.response.data;
    _lastErr = { status: (e.response && e.response.status) || 0,
                 desc: String((d && (d.description || (typeof d === "string" ? d : ""))) || e.message).slice(0, 200) };
    if (!(opts && opts.quiet)) console.error("tg " + method + ":", _lastErr.desc);
    return null;
  }
}
const send = (chatId, text, extra) => tg("sendMessage", Object.assign({
  chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true,
}, extra || {}));
const edit = (chatId, messageId, text, extra) => tg("editMessageText", Object.assign({
  chat_id: chatId, message_id: messageId, text, parse_mode: "HTML", disable_web_page_preview: true,
}, extra || {}));
const answer = (id, text) => tg("answerCallbackQuery", { callback_query_id: id, text: text || undefined });

// QR приходит от поставщика как data:image/png;base64 — отправляем картинкой,
// чтобы человек мог сразу навести на неё камеру со второго телефона или
// открыть на весь экран и отсканировать.
let _qrErr = 0;
async function sendQr(chatId, dataUrl, caption, raw, kb) {
  const m = /^data:image\/(png|jpeg);base64,(.+)$/i.exec(String(dataUrl || ""));
  if (!m) return null;
  const cap = raw ? (caption || "") : btApply(caption || "");
  // правленая подпись не принята (длиннее 1024, битая разметка) — шлём QR с исходной
  if (!raw && cap !== (caption || "")) {
    const r = await sendQr(chatId, dataUrl, cap, true, kb);
    return r || (_qrErr === 400 ? sendQr(chatId, dataUrl, caption, true, kb) : null);
  }
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", cap);
  form.append("parse_mode", "HTML");
  if (kb) form.append("reply_markup", JSON.stringify(btKeyboard(kb)));
  form.append("photo", new Blob([Buffer.from(m[2], "base64")], { type: "image/" + m[1] }), "esim-qr.png");
  try {
    const r = await axios.post(callUrl("sendPhoto"), form, { timeout: 60000, headers: callHeaders() });
    return r.data && r.data.result;
  } catch (e) {
    const d = e.response && e.response.data;
    _qrErr = (e.response && e.response.status) || 0;
    console.error("tg sendPhoto:", (d && d.description) || e.message);
    return null;
  }
}

// ─────────────────────────── наш же API ───────────────────────────
async function api(method, url, body, headers, timeoutMs) {
  const r = await axios({ method, url: SELF + url, data: body, headers, timeout: timeoutMs || 60000, validateStatus: () => true });
  return r.data;
}
// Шаг воронки для панели показателей: /start → страна → пакет → ссылка на оплату
function ev(chatId, step, extra) {
  api("post", "/esim/api/ev", Object.assign({ src: "bot", step, vid: "tg" + chatId, ab: abOf(chatId) }, extra || {})).catch(() => {});
}
// A/B-тест бота (18.09.2026): половина новых чатов после страны сначала выбирает
// срок поездки («1–3 дня · от 59 ₽»), половина видит сразу весь список пакетов.
// Вариант закрепляется за чатом. Итоги — в панели dev.voyomobile.ru.
function abOf(chatId) {
  const st = getState(chatId);
  if (st.ab === "days" || st.ab === "list") return st.ab;
  const v = Math.random() < 0.5 ? "days" : "list";
  setState(chatId, { ab: v });
  return v;
}
// Сроки поездки. Как на сайте: пакет на срок подольше тоже показываем, если он
// выгоднее — среди пакетов на выбранный срок нет такого же формата, где ГБ не
// меньше, а цена не выше. Короче выбранного срока — не показываем.
const DAY_BUCKETS = [[1, 3], [3, 5], [5, 7], [7, 10], [10, 14], [14, 20], [20, 30], [30, 60], [60, 90], [90, 120]];
function byBucket(list, b) {
  const lo = b[0], hi = b[1];
  const inR = list.filter((p) => (p.days || 0) >= lo && (p.days || 0) <= hi);
  const longer = list.filter((p) => (p.days || 0) > hi && !inR.some((q) =>
    !!q.daily === !!p.daily && !!q.unlimited === !!p.unlimited && (q.dataGb || 0) >= (p.dataGb || 0) && q.priceRub <= p.priceRub));
  return inR.concat(longer).sort((a, b2) => a.priceRub - b2.priceRub);
}
function daysWord(b) { return b[0] + "–" + b[1] + " " + plural(b[1], ["день", "дня", "дней"]); }
async function showDays(chatId, iso, messageId) {
  ev(chatId, "country");
  const list = await packsFor(iso);
  if (!list.length) return send(chatId, "По этой стране пакетов сейчас нет. Напишите в «🛟 Поддержка», подберём вручную.");
  const btns = [];
  DAY_BUCKETS.forEach((b, i) => {
    const l = byBucket(list, b);
    if (l.length) btns.push({ text: daysWord(b) + " · от " + RU(l[0].priceRub) + " ₽", callback_data: "d:" + iso + ":" + i + ":0" });
  });
  const rows = [];
  for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
  rows.push([{ text: "Все пакеты (" + list.length + ")", callback_data: "d:" + iso + ":all:0" }]);
  rows.push([{ text: "‹ Другая страна", callback_data: "home" }]);
  setState(chatId, { iso, bucket: null });
  const head = flag(iso) + " <b>" + cname(iso) + "</b>\nНа сколько дней поездка?";
  const kb = { inline_keyboard: rows };
  return messageId ? edit(chatId, messageId, head, { reply_markup: kb }) : send(chatId, head, { reply_markup: kb });
}

let _cat = { ts: 0, products: [], byCountry: {}, index: [] };
const RU = (n) => Math.round(Number(n) || 0).toLocaleString("ru-RU");
let dn; try { dn = new Intl.DisplayNames(["ru"], { type: "region" }); } catch (_) { dn = null; }
const SHORT = { US: "США", GB: "Великобритания", AE: "ОАЭ", KR: "Южная Корея", CZ: "Чехия", "US-HI": "Гавайи", KT: "Северный Кипр" };
function cname(iso) {
  if (iso === "EU-REGION") return "Европа";
  if (SHORT[iso]) return SHORT[iso];
  try { return (dn && dn.of(iso)) || iso; } catch (_) { return iso; }
}
function flag(iso) {
  if (iso === "EU-REGION") return "🇪🇺";
  if (iso === "KT") return "🇨🇾";   // Северный Кипр в турецких пакетах (22.11.2026: в списке стран был «🇰🇹 KT»)
  if (!/^[A-Z]{2}$/.test(iso)) return "🌍";
  return String.fromCodePoint(0x1F1E6 + iso.charCodeAt(0) - 65, 0x1F1E6 + iso.charCodeAt(1) - 65);
}
const EU = "AT BE BG HR CY CZ DK EE FI FR DE GR HU IS IE IT LV LI LT LU MT NL NO PL PT RO SK SI ES SE CH GB"
  .split(" ").reduce((a, c) => (a[c] = 1, a), {});
const isEuroRegional = (p) => p.countries.filter((c) => EU[c]).length >= 15;
// Те же популярные направления, что на витрине: Турция, ОАЭ, Египет, Таиланд,
// Китай, Вьетнам, Грузия, Армения, Казахстан, Европа, Италия, Испания
const POPULAR = ["TR", "AE", "EG", "TH", "CN", "VN", "GE", "AM", "KZ", "EU-REGION", "IT", "ES"];

// Регионы мира — чтобы список покрытия читался, а не был простынёй из 80 строк
const REGIONS = [
  ["Европа", "AL AD AT BY BE BA BG HR CY CZ DK EE FO FI FR DE GI GR GG HU IS IE IM IT JE XK LV LI LT LU MT MD MC ME NL MK NO PL PT RO RU SM RS SK SI ES SE CH TR UA GB VA"],
  ["Азия", "AF AM AZ BD BT BN KH CN GE HK IN ID JP KZ KG LA MO MY MV MN MM NP KP KR PK PH SG LK TW TJ TH TL TM UZ VN"],
  ["Ближний Восток", "BH IQ IR IL JO KW LB OM PS QA SA SY AE YE"],
  ["Африка", "DZ AO BJ BW BF BI CM CV CF TD KM CD CG CI DJ EG GQ ER SZ ET GA GM GH GN GW KE LS LR LY MG MW ML MR MU MA MZ NA NE NG RE RW ST SN SC SL SO ZA SS SD TZ TG TN UG ZM ZW"],
  ["Северная Америка", "US CA BM GL PM"],
  ["Латинская Америка", "AI AG AR AW BS BB BZ BO BQ BR VG KY CL CO CR CU CW DM DO EC SV FK GF GD GP GT GY HT HN JM MQ MX MS NI PA PY PE PR BL KN LC MF VC SR TT TC UY VE"],
  ["Океания", "AS AU CK FJ PF GU KI MH FM NR NC NZ NU MP PW PG WS SB TK TO TV VU WF"],
].map((r) => { const set = {}; r[1].split(" ").forEach((c) => { set[c] = 1; }); return { name: r[0], set }; });

// Поиск страны — общий с витриной модуль: раскладка, транслит, английские
// названия, синонимы и одна опечатка (public/esim_country_search.js).
const countrySearch = require("./public/esim_country_search.js");
const blog = require("./esimblog");      // блогеры: бесплатный интернет за сторис
function searchCountries(list, query) {
  const all = list.some((x) => x.iso === "EU-REGION") ? list : list.concat([{ iso: "EU-REGION", name: "Европа" }]);
  return countrySearch.search(all, query, { withScore: true });
}

async function catalog() {
  if (Date.now() - _cat.ts < 10 * 60 * 1000 && _cat.products.length) return _cat;
  const j = await api("get", "/esim/api/catalog");
  if (!j || !j.success) return _cat;
  const byCountry = {};
  j.products.forEach((p) => (p.countries || []).forEach((c) => { (byCountry[c] = byCountry[c] || []).push(p); }));
  _cat = {
    ts: Date.now(), products: j.products, byCountry, pay: j.pay,
    index: Object.keys(byCountry).map((iso) => ({ iso, name: cname(iso) })),
  };
  return _cat;
}
async function packsFor(iso) {
  const c = await catalog();
  const list = iso === "EU-REGION" ? c.products.filter(isEuroRegional) : (c.byCountry[iso] || []).slice();
  return dropDominated(list, iso === "EU-REGION").sort((a, b) => a.priceRub - b.priceRub);
}
// Пакеты TSim (id «ts_») прячем, если рядом есть не хуже: цена, ГБ, дни и
// покрытие для этой страницы. Та же функция стоит на витрине (public/esim.html).
function dropDominated(list, wide) {
  // полностью одинаковые пакеты — один, самый дешёвый; правило как на сайте (esim.html, 18.09.2026)
  const key = (p) => [p.dataGb || 0, p.days || 0, p.daily ? 1 : 0, p.unlimited ? 1 : 0, p.fiveG ? 1 : 0, p.hotspot === false ? 1 : 0, p.note || ""].join("|");
  const best = {};
  list.forEach((p) => {
    const q = best[key(p)];
    const n = p.countries.length;
    if (!q || p.priceRub < q.priceRub || (p.priceRub === q.priceRub && !!p.topup !== !!q.topup && p.topup) ||
        (p.priceRub === q.priceRub && !!p.topup === !!q.topup &&
        (n !== q.countries.length ? (wide ? n > q.countries.length : n < q.countries.length) : String(p.id) < String(q.id)))) best[key(p)] = p;
  });
  const same = list.filter((p) => best[key(p)] === p);
  // тариф, который хуже соседнего по всем статьям, не показываем — как на сайте (12.10.2026)
  const worseThan = (p, q) => {
    if (p === q || !!p.daily !== !!q.daily) return false;
    if (p.note && p.note !== q.note) return false;
    if (p.ruPick && !q.ruPick) return false;
    if (p.hotspot !== false && q.hotspot === false) return false;
    if (p.fiveG && !q.fiveG) return false;
    if (p.topup && !q.topup) return false; // продлеваемый не прячем за тарифом без продления
    const dataOk = q.unlimited || (!p.unlimited && (q.dataGb || 0) >= (p.dataGb || 0));
    if (!dataOk || (q.days || 0) < (p.days || 0) || q.priceRub > p.priceRub) return false;
    return q.priceRub < p.priceRub || (q.dataGb || 0) > (p.dataGb || 0) || (q.days || 0) > (p.days || 0) || (!!q.unlimited && !p.unlimited);
  };
  return same.filter((p) => !same.some((q) => worseThan(p, q)));
}
const GBN = (n) => (Math.round((Number(n) || 0) * 10) / 10).toLocaleString("ru-RU");
// суточные пакеты TSim: «0,5 ГБ в день»
const gbOf = (p) => (p.unlimited ? "безлимит" : GBN(p.dataGb) + (p.daily ? " ГБ в день" : " ГБ"));
// В списке сразу видно, сколько стран покрывает пакет: иначе «2 ГБ за 590 ₽»
// на Испанию и на всю Европу выглядят одинаково.
// «1 ГБ · 14 дн. · 690 ₽ · +80 стран» — выбранную страну не считаем, показываем
// ровно то, что человек получает сверх неё.
const packLabel = (p, iso) => {
  const extra = p.countries.length - (iso && p.countries.indexOf(iso) >= 0 ? 1 : 0);
  // ✅ у пакетов, которые советуем для российских сервисов в Китае (в карточке пояснение)
  return (p.note ? "✅ " : "") + gbOf(p) + " · " + RU(p.days) + " дн. · " + RU(p.priceRub) + " ₽" +
    (extra > 0 ? " · +" + extra + " " + plural(extra, ["страна", "страны", "стран"]) : "");
};

// ─────────────────────────── экраны ───────────────────────────
function homeKeyboard() {
  const rows = [];
  for (let i = 0; i < POPULAR.length; i += 3) {
    rows.push(POPULAR.slice(i, i + 3).map((iso) => ({ text: flag(iso) + " " + cname(iso), callback_data: "c:" + iso })));
  }
  rows.push([{ text: "🌍 Все страны", callback_data: "all:0" }]);
  rows.push([{ text: "📱 Мои eSIM", callback_data: "my" }, { text: "🛟 Поддержка", callback_data: "support" }]);
  return { inline_keyboard: rows };
}

// Полный список стран страницами: в каталоге их около двух сотен, в одну
// клавиатуру не влезут, а искать словом догадается не каждый.
const PER_PAGE = 24;
async function showAllCountries(chatId, page, messageId) {
  const c = await catalog();
  const all = c.index.slice().sort((a, b) => a.name.localeCompare(b.name, "ru"));
  const pages = Math.max(1, Math.ceil(all.length / PER_PAGE));
  const p = Math.min(Math.max(0, page), pages - 1);
  const slice = all.slice(p * PER_PAGE, p * PER_PAGE + PER_PAGE);
  const rows = [];
  for (let i = 0; i < slice.length; i += 3) {
    rows.push(slice.slice(i, i + 3).map((x) => ({
      text: flag(x.iso) + " " + x.name.slice(0, 18), callback_data: "c:" + x.iso,
    })));
  }
  const nav = [];
  if (p > 0) nav.push({ text: "‹ Назад", callback_data: "all:" + (p - 1) });
  nav.push({ text: (p + 1) + " из " + pages, callback_data: "all:" + p });
  if (p < pages - 1) nav.push({ text: "Далее ›", callback_data: "all:" + (p + 1) });
  rows.push(nav);
  rows.push([{ text: "‹ К популярным", callback_data: "home" }]);
  const head = "<b>Все страны — " + all.length + "</b>\nВыберите из списка или просто напишите название.";
  const kb = { inline_keyboard: rows };
  return messageId ? edit(chatId, messageId, head, { reply_markup: kb }) : send(chatId, head, { reply_markup: kb });
}
// Нижнее меню живёт всегда: с любого шага — хоть с оплаты — можно уйти
// посмотреть свои eSIM и вернуться, ничего не потеряв.
const BTN_BUY = "🌍 Купить eSIM";
const BTN_MY = "📱 Мои eSIM";
const BTN_HELP = "🛟 Поддержка";
const BTN_MAIL = "✉️ Почта для сайта";
const BTN_SITE = "🌐 Перейти на сайт";
const BTN_BONUS = "🎁 Бонусы";
function mainKeyboard() {
  return {
    keyboard: [[{ text: BTN_BUY }, { text: BTN_MY }], [{ text: BTN_BONUS }, { text: BTN_HELP }],
               [{ text: BTN_MAIL }, { text: BTN_SITE }]],
    resize_keyboard: true, is_persistent: true,
  };
}

const HELLO =
  "<b>VOYO mobile: интернет в поездке</b>\n\n" +
  "💳 Оплата картой в рублях, QR-код сразу сюда\n" +
  "📱 Ваша симка остаётся, eSIM добавляется для интернета\n\n" +
  "Куда летите? Нажмите страну или напишите название.";

async function showHome(chatId, welcome) {
  await send(chatId, welcome || "Меню всегда внизу 👇",
    { reply_markup: mainKeyboard() });
  return send(chatId, HELLO, { reply_markup: homeKeyboard() });
}

// Подарок новичку: 100 ₽ на счёт и сразу об этом сообщаем. Баллы включаем
// в оплату по умолчанию — человек их видит в цене, а не ищет кнопку.
async function welcomeGift(chatId) {
  const j = await api("post", "/esim/api/tg/welcome", { tgChatId: String(chatId) }, { "X-Tg-Secret": tgSecret() });
  if (!j || !j.success || !j.granted) return null;
  setState(chatId, { useBalance: true });
  return "<b>Добро пожаловать в VOYO mobile</b>\n\n" +
    "🎁 На балансе <b>" + RU(j.bonusRub) + " ₽</b>, спишем с первой eSIM сами.";
}

async function showCountry(chatId, iso, page, messageId, bucket) {
  ev(chatId, "country");
  const all = await packsFor(iso);
  const bIdx = bucket == null || bucket === "all" ? null : Number(bucket);
  const list = bIdx == null ? all : byBucket(all, DAY_BUCKETS[bIdx] || DAY_BUCKETS[0]);
  const byDays = abOf(chatId) === "days";
  const navCb = (pg) => byDays ? "d:" + iso + ":" + (bIdx == null ? "all" : bIdx) + ":" + pg : "c:" + iso + ":" + pg;
  if (!list.length) {
    return send(chatId, "По этой стране пакетов сейчас нет. Напишите в «🛟 Поддержка», подберём вручную.");
  }
  const PER = 8;
  const pages = Math.max(1, Math.ceil(list.length / PER));
  const pg = Math.min(Math.max(0, page), pages - 1);
  const from = pg * PER;
  const slice = list.slice(from, from + PER);
  const rows = slice.map((p) => [{ text: packLabel(p, iso), callback_data: "p:" + p.id }]);
  // Листаем в обе стороны: человек может уйти вперёд и захотеть вернуться
  const nav = [];
  if (pg > 0) nav.push({ text: "‹ Дешевле", callback_data: navCb(pg - 1) });
  nav.push({ text: (pg + 1) + " из " + pages, callback_data: navCb(pg) });
  if (pg < pages - 1) nav.push({ text: "Дороже ›", callback_data: navCb(pg + 1) });
  if (nav.length > 1) rows.push(nav);
  if (byDays) rows.push([{ text: "‹ Другой срок", callback_data: "c:" + iso }, { text: "‹ Другая страна", callback_data: "home" }]);
  else rows.push([{ text: "‹ Другая страна", callback_data: "home" }]);
  // Галочка в списке ничего не значит без расшифровки: показываем, что именно
  // помечено на этой странице (ChatGPT и TikTok, лучшее покрытие и т. п.)
  const notes = [];
  slice.forEach((p) => { if (p.note && notes.indexOf(p.note) < 0) notes.push(p.note); });
  const head = flag(iso) + " <b>" + cname(iso) + "</b>" + (bIdx != null ? " · " + daysWord(DAY_BUCKETS[bIdx]) : "") +
    " · " + list.length + " " + plural(list.length, ["пакет", "пакета", "пакетов"]) + "\n" +
    (bIdx != null ? "И подольше, если выгоднее. " : "") + "Сначала дешёвые, цены в рублях окончательные." +
    (notes.length ? "\n\n" + notes.map((n) => "✅ " + esc(n)).join("\n") : "");
  const kb = { inline_keyboard: rows };
  setState(chatId, { iso, bucket: byDays ? (bIdx == null ? "all" : bIdx) : null });
  return messageId ? edit(chatId, messageId, head, { reply_markup: kb }) : send(chatId, head, { reply_markup: kb });
}
// «Назад к пакетам»: в тот же список, откуда пришли (с учётом выбранного срока)
function listCb(st, p) {
  const iso = st.iso || p.countries[0];
  if (st.bucket != null && abOf(st._chat) === "days") return "d:" + iso + ":" + st.bucket + ":0";
  return "c:" + iso;
}

async function showPack(chatId, productId, messageId) {
  ev(chatId, "pack");
  const c = await catalog();
  const p = c.products.find((x) => x.id === productId);
  if (!p) return send(chatId, "Пакет больше не доступен, выберите другой.", { reply_markup: homeKeyboard() });
  const prev = getState(chatId);
  // packAt — когда смотрел карточку пакета: по нему напоминание, если ушёл без оплаты (nudgeTick)
  const st = setState(chatId, prev.productId === productId ? { productId, packAt: Date.now() } : { productId, qty: 1, packAt: Date.now() });
  const price = await priceFor(chatId, p);
  const multi = p.countries.length > 1;
  const where = multi ? p.countries.length + " " + plural(p.countries.length, ["страна", "страны", "стран"]) : cname(p.countries[0]);
  let text = "<b>" + (multi ? "🌍 " : flag(p.countries[0]) + " ") + esc(where) + " · " + gbOf(p) + "</b>\n" +
    "<i>" + esc(p.title || "") + (p.operator ? " · сеть " + esc(p.operator) : "") + "</i>\n" +
    (p.without && p.without.length ? "⚠️ Без " + esc(p.without.join(", ")) + ": там этот пакет не работает\n" : "") + "\n" +
    "📶 <b>" + gbOf(p) + "</b> · 🗓 <b>" + RU(p.days) + " дн.</b> с первого подключения\n" +
    "⚡ " + (p.fiveG ? "5G / 4G" : "4G") + " · раздача Wi-Fi: " + (p.hotspot !== false ? "да" : "нет") + "\n" +
    "🔁 Продление: " + (p.topup ? "можно, на эту же eSIM" : "нет, потом новая eSIM") + "\n" +
    // та же сноска, что на витрине: NextLink через Сингапур советуем для российских сервисов
    (p.note ? "✅ " + esc(p.note) + "\n" : "") + "\n";
  if (price.discountRub > 0 || price.balanceUsed > 0) {
    const why = price.discountKind === "ref" ? "скидка по приглашению друга"
      : price.discountKind === "cost" ? "цена по себестоимости"
      : price.discountKind === "test" ? "тестовый промокод " + (st.promo || "")
      : (price.discountKind === "promo" || price.discountKind === "partner") ? "промокод " + (st.promo || "")
      : "скидка";
    text += "💳 Цена: <s>" + RU(price.listPrice) + " ₽</s>  <b>" + RU(price.total) + " ₽</b>\n" +
            (price.discountRub > 0 ? esc(why) + " −" + RU(price.discountRub) + " ₽\n" : "") +
            (price.balanceUsed > 0 ? "бонусами −" + RU(price.balanceUsed) + " ₽\n" : "");
  } else {
    text += "💳 Цена: <b>" + RU(price.total) + " ₽</b>\n";
  }
  // Где ещё работает пакет: пара строк в карточке, полный список по кнопке
  if (multi) {
    const others = p.countries.filter((x) => x !== st.iso).slice(0, 6).map(cname);
    const rest = p.countries.length - 1 - others.length;
    text += "Ещё работает: " + esc(others.join(", ")) + (rest > 0 ? " и ещё " + rest : "") + ".\n";
  }
  text += qtyText(price);
  text += "\nПосле оплаты " + ((price.qty || 1) > 1 ? "QR-коды придут" : "QR-код придёт") + " сюда.";
  const rows = [[{ text: "Оплатить " + RU(price.grandTotal || price.total) + " ₽", callback_data: "buy:" + p.id }]]
    .concat(qtyRow(price, p.id))
    .concat(multi ? [[{ text: "🌍 Где ещё работает", callback_data: "cov:" + p.id }]] : [])
    .concat(discountRows(chatId, price))
    .concat([[{ text: "‹ Назад к пакетам", callback_data: listCb(Object.assign({ _chat: chatId }, st), p) }]]);
  const kb = { inline_keyboard: rows };
  return messageId ? edit(chatId, messageId, text, { reply_markup: kb }) : send(chatId, text, { reply_markup: kb });
}

async function priceFor(chatId, p) {
  const st = getState(chatId);
  const j = await api("post", "/esim/api/price", {
    productId: p.id, promo: st.promo || "", ref: st.ref || "", email: st.email || "",
    tgChatId: String(chatId), useBalance: !!st.useBalance, qty: qtyOf(st),
  }, { "x-tg-secret": hookSecret() });
  if (j && j.success) return j;
  if (qtyOf(st) > 1) setState(chatId, { qty: 1 });
  return { listPrice: p.priceRub, total: p.priceRub, grandTotal: p.priceRub, qty: 1, discountRub: 0, balanceCanUse: 0 };
}

// Сколько eSIM в заказе (18.09.2026, как на сайте): первая по своей цене,
// вторая и следующие −10 %; с процентным промокодом — код на все eSIM.
function qtyOf(st) { return Math.max(1, Math.min(12, parseInt(st && st.qty, 10) || 1)); }
function qtyText(price) {
  const q = price.qty || 1;
  const note = price.extraMode === "promo"
    ? "Промокод действует на все eSIM в заказе: " + RU(price.extraUnit) + " ₽ за каждую."
    : "Каждая следующая eSIM −" + (price.extraPct || 10) + " %: " + RU(price.extraUnit) + " ₽.";
  if (q <= 1) return "\n👥 Не одни? " + note + "\n";
  return "\n👥 <b>eSIM в заказе: " + q + "</b>\nПервая — " + RU(price.total) + " ₽, ещё " + (q - 1) + " × " + RU(price.extraUnit) + " ₽" +
    (price.extraMode === "promo" ? " (по промокоду)" : " (−" + (price.extraPct || 10) + " %)") + "\nК оплате: <b>" + RU(price.grandTotal) + " ₽</b>\n";
}
function qtyRow(price, productId) {
  const q = price.qty || 1, max = price.maxQty || 12;
  return [[
    { text: q > 1 ? "−" : "·", callback_data: q > 1 ? "q:-:" + productId : "q:0" },
    { text: "👥 eSIM: " + q, callback_data: "q:0" },
    { text: q < max ? "+ ещё eSIM" : "·", callback_data: q < max ? "q:+:" + productId : "q:0" },
  ]];
}

// Кнопки скидок под карточкой и под оплатой: промокод и списание бонусов
function discountRows(chatId, price) {
  const st = getState(chatId);
  const rows = [];
  if (st.promo) rows.push([{ text: "🎟 Промокод " + st.promo + " — убрать", callback_data: "promo:off" }]);
  else rows.push([{ text: "🎟 У меня есть промокод", callback_data: "promo:on" }]);
  // Бонусы и скидка не складываются: при активном промокоде кнопку не показываем
  if (price.balanceBlockedBy) {
    if (price.balanceRub > 0) rows.push([{ text: "💰 Бонусы " + RU(price.balanceRub) + " ₽ — вместе со скидкой не списываются", callback_data: "bal:info" }]);
  } else if (price.balanceCanUse > 0 || st.useBalance) {
    rows.push([{ text: st.useBalance
      ? "💰 Бонусы списаны: −" + RU(price.balanceUsed || price.balanceCanUse) + " ₽ (отменить)"
      : "💰 Списать " + RU(price.balanceCanUse) + " ₽ бонусами", callback_data: "bal:" + (st.useBalance ? "off" : "on") }]);
  }
  return rows;
}

// ─────────────────────────── поддержка ───────────────────────────
// Кнопка «🛟 Поддержка»: человек пишет вопрос своими словами, вопрос уходит письмом
// (в рабочее окно, см. esimchat.js), ответ оператора приходит ему сюда же в бот.
async function supportStart(chatId) {
  setState(chatId, { step: "support" });
  return send(chatId,
    "<b>Поддержка VOYO mobile</b>\n\n" +
    "Опишите вопрос одним сообщением: что не так, какой телефон. Ответим здесь.",
    { reply_markup: { inline_keyboard: [[{ text: "‹ В начало", callback_data: "home" }]] } });
}
async function supportText(chatId, text) {
  const st = getState(chatId);
  const j = await api("post", "/esim/api/tg/support",
    { tgChatId: String(chatId), text, email: st.email || "", phone: st.phone || "" },
    { "X-Tg-Secret": tgSecret() }).catch(() => null);
  setState(chatId, { step: null });
  if (!j || !j.success) {
    return send(chatId, "Не получилось отправить вопрос. Попробуйте ещё раз чуть позже.",
      { reply_markup: homeKeyboard() });
  }
  return send(chatId,
    "Передали оператору, ответ придёт сюда.",
    { reply_markup: homeKeyboard() });
}

// ─────────────────────────── блогеры (вход только по ссылке) ───────────────────────────
// t.me/<бот>?start=blogger — отдельная ветка разговора, в обычном меню её нет,
// чтобы не мешать клиентам. Правила и хранилище — esimblog.js (21.09.2026).
const BLOG_HELLO =
  "<b>Бесплатный интернет в поездке за упоминание в сторис</b>\n\n" +
  "Даём блогерам личный промокод: по нему eSIM в любой стране достаётся бесплатно, " +
  "а вы рассказываете о нас в сторис.\n\n" +
  "Четыре коротких вопроса, это займёт минуту.\n\nНапишите <b>имя и фамилию</b>.";
const BLOG_NETS = [
  { id: "instagram", title: "Instagram" }, { id: "telegram", title: "Telegram" },
  { id: "youtube", title: "YouTube" }, { id: "tiktok", title: "TikTok" },
  { id: "vk", title: "ВКонтакте" }, { id: "dzen", title: "Дзен" },
];
function blogNetKeyboard() {
  const rows = [];
  for (let i = 0; i < BLOG_NETS.length; i += 2) {
    rows.push(BLOG_NETS.slice(i, i + 2).map((n) => ({ text: n.title, callback_data: "bnet:" + n.id })));
  }
  rows.push([{ text: "Другая соцсеть", callback_data: "bnet:other" }]);
  return { inline_keyboard: rows };
}
const BLOG_ASK = {
  network: "В какой соцсети выйдет упоминание? Выберите кнопкой или напишите название.",
  nick: "Пришлите ник в этой соцсети или ссылку на профиль, например @travel_ivan.",
  dates: "Напишите даты поездки одной строкой, например: 01.10.2026 - 15.10.2026.\nПоездка не длиннее " + blog.MAX_DAYS + " дней.",
};
const BLOG_WHY = {
  name: "Не похоже на имя и фамилию. Напишите два слова, например: Иван Петров.",
  network: "Напишите название соцсети: Instagram, Telegram, YouTube, TikTok, ВКонтакте.",
  nick: "Не похоже на ник. Пришлите так: @travel_ivan, или ссылкой на профиль.",
  dates: "Не разобрал даты. Напишите их так: 01.10.2026 - 15.10.2026.",
  order: "Дата возвращения раньше даты выезда. Напишите даты ещё раз.",
  past: "Эти даты уже прошли. Напишите даты будущей поездки.",
  long: "Максимальный срок поездки — " + blog.MAX_DAYS + " дней. Укажите даты покороче.",
  month: "В этом месяце бесплатные места уже разобрали — их всего " + blog.MONTH_LIMIT + " в месяц.\n\n" +
    "Напишите нам в начале следующего месяца, и мы вернёмся к вашей заявке.",
  dup: "Промокод вам уже выдавали, и второй раз, к сожалению, выдать не можем: код даём один раз.\n\n" +
    "Если нужен ещё один, это можно согласовать отдельно с нашим менеджером.",
};
// любой тупик заканчивается меню, чтобы человек не остался в пустом чате
async function blogStop(chatId, text) {
  setState(chatId, { blog: null });
  await send(chatId, text, { reply_markup: { inline_keyboard: [
    [{ text: "🛟 Написать в поддержку", callback_data: "support" }],
    [{ text: "Выбрать eSIM", callback_data: "home" }],
  ] } });
  return showHome(chatId);
}
function blogCodeLetter(rec, refCode) {
  const d = (iso) => iso.split("-").reverse().join(".");
  const tgLink = refCode ? "https://t.me/" + BOT_NAME + "?start=ref_" + refCode : "";
  const siteLink = refCode ? (process.env.ESIM_REF_SITE || "https://voyomobile.ru") + "/esim?ref=" + refCode : "";
  // 22.11.2026: короче, только главное (Андрей: меньше текста)
  return "<b>Ваш промокод: <code>" + rec.code + "</code></b>\n" +
    "Действует " + d(rec.from) + " – " + d(rec.to) + ", цена eSIM по нему 0 ₽.\n\n" +
    "<b>Где оформлять</b>\n" +
    "• Здесь, в боте: код уже подставлен, выберите страну и пакет.\n" +
    "• На сайте " + SITE_SHORT + ": код в поле «У меня есть промокод» и ваша почта.\n\n" +
    "<b>Правила</b>\n" +
    "• код личный, у других не сработает;\n" +
    "• одна eSIM не чаще раза в " + blog.COOLDOWN_H + " часа;\n" +
    "• после даты возвращения код не действует.\n\n" +
    "<b>Взамен</b>: упоминание в сторис во время поездки (бот @" + BOT_NAME + " и сайт " + SITE_SHORT + ").\n\n" +
    "<b>Ваша реферальная ссылка</b>: за каждого, кто купит по ней, " + blog.REF_BONUS_RUB + " ₽. Ссылки ниже кнопками и в личном кабинете, " +
    "вывод раз в месяц на ИП или самозанятого.";
}
async function blogStart(chatId) {
  blog.addClick(chatId);                       // переход по QR с картинки — в панель
  setState(chatId, { blog: { step: "name" }, step: null });
  const st = blog.stats();
  return send(chatId, BLOG_HELLO + (st.left > 0 && st.left <= 3 ? "\n\nВ этом месяце осталось мест: " + st.left + "." : ""));
}
async function blogText(chatId, t, b) {
  const miss = (why, patch) => {                     // не понял ответ: подсказываем, после трёх — в меню
    const n = (b.miss || 0) + 1;
    if (n >= 3) return blogStop(chatId, "Давайте не будем мучить форму. Напишите нашему менеджеру — он выдаст промокод руками.");
    setState(chatId, { blog: Object.assign({}, b, patch || {}, { miss: n }) });
    return send(chatId, BLOG_WHY[why] || BLOG_WHY.dates);
  };
  if (b.step === "name") {
    const name = blog.parseName(t);
    if (!name) return miss("name");
    if (blog.load().some((x) => String(x.name).toLowerCase() === name.toLowerCase())) return blogStop(chatId, BLOG_WHY.dup);
    setState(chatId, { blog: Object.assign({}, b, { name, step: "network", miss: 0 }) });
    return send(chatId, "Принял: <b>" + esc(name) + "</b>.\n\n" + BLOG_ASK.network, { reply_markup: blogNetKeyboard() });
  }
  if (b.step === "network" && b.netFree) {            // человек выбрал «другую соцсеть»
    const title = t.replace(/\s+/g, " ").trim().slice(0, 40);
    if (!title) return send(chatId, "Впишите ваш вариант — название соцсети или площадки.");
    const net = { id: "other", title };
    setState(chatId, { blog: Object.assign({}, b, { network: net, step: "nick", miss: 0, netFree: false }) });
    return send(chatId, "Соцсеть: <b>" + esc(title) + "</b>.\n\n" + BLOG_ASK.nick);
  }
  if (b.step === "network") {
    const net = blog.parseNetwork(t);
    if (!net) {
      const n = (b.miss || 0) + 1;
      if (n >= 3) return blogStop(chatId, "Давайте не будем мучить форму. Напишите нашему менеджеру — он выдаст промокод руками.");
      setState(chatId, { blog: Object.assign({}, b, { miss: n }) });
      return send(chatId, BLOG_WHY.network, { reply_markup: blogNetKeyboard() });
    }
    setState(chatId, { blog: Object.assign({}, b, { network: net, step: "nick", miss: 0 }) });
    return send(chatId, "Соцсеть: <b>" + esc(net.title) + "</b>.\n\n" + BLOG_ASK.nick);
  }
  if (b.step === "nick") {
    const nick = blog.parseNick(t);
    if (!nick) return miss("nick");
    const nk = (x) => String(x || "").toLowerCase().replace(/^@+/, "");
    if (blog.load().some((x) => nk(x.nick) === nk(nick))) return blogStop(chatId, BLOG_WHY.dup);
    setState(chatId, { blog: Object.assign({}, b, { nick, step: "dates", miss: 0 }) });
    return send(chatId, "Ник: <b>" + esc(nick) + "</b>.\n\n" + BLOG_ASK.dates);
  }
  if (b.step === "dates") {
    const d = blog.parseDates(t);
    if (!d) return miss("dates");
    const r = blog.create({ name: b.name, network: b.network, nick: b.nick, from: d.from, to: d.to, chatId });
    if (!r.ok) {
      if (["long", "order", "past", "dates"].indexOf(r.why) >= 0) return miss(r.why);
      if (r.why === "dupName" || r.why === "dupNick") return blogStop(chatId, BLOG_WHY.dup);
      return blogStop(chatId, BLOG_WHY[r.why] || "Не получилось выдать код — напишите нашему менеджеру, он поможет.");
    }
    setState(chatId, { blog: null, promo: r.rec.code });   // код подставится в покупку сам
    console.log("tgbot: код блогера", r.rec.code, "—", r.rec.nick, "(" + r.rec.network + ")");
    const bi = await bonusInfo(chatId).catch(() => null);      // личная реферальная ссылка блогера
    if (bi && bi.refCode) setState(chatId, { blogRef: bi.refCode });
    return send(chatId, blogCodeLetter(r.rec, bi && bi.refCode),
      { reply_markup: { inline_keyboard: [
        [{ text: "📋 Скопировать промокод", copy_text: { text: r.rec.code } }],
        (bi && bi.refCode ? [{ text: "🔗 Ссылка на сайт", copy_text: { text: (process.env.ESIM_REF_SITE || "https://voyomobile.ru") + "/esim?ref=" + bi.refCode } },
         { text: "🔗 Ссылка на бота", copy_text: { text: "https://t.me/" + BOT_NAME + "?start=ref_" + bi.refCode } }] : [{ text: "🎁 Бонусы и ссылки", callback_data: "bonus" }]),
        [{ text: "Начать", callback_data: "home" }],
        [{ text: "Оформить на сайте", url: BASE_URL + "/esim" }],
        [{ text: "🛟 Написать в поддержку", callback_data: "support" }],
      ] } });
  }
  setState(chatId, { blog: null });
  return showHome(chatId);
}

// Оплата: спрашиваем почту один раз — на неё уходит чек от онлайн-кассы,
// дальше берём сохранённую и не мучаем человека повторно.
async function startBuy(chatId, productId) {
  const st = setState(chatId, { productId });
  if (st.phone || st.email) return payLink(chatId);
  // Банк обязан отправить чек покупателю, поэтому один контакт всё же нужен.
  // Телефон отдаётся одним касанием — печатать ничего не надо.
  setState(chatId, { step: "contact" });
  return send(chatId,
    "<b>Последний шаг:</b> контакт для чека.\n\n" +
    "Нажмите кнопку ниже, Телеграм передаст номер сам. Чек придёт по СМС, QR-код сюда.",
    { reply_markup: {
      keyboard: [[{ text: "📱 Отправить мой номер", request_contact: true }]],
      resize_keyboard: true, one_time_keyboard: true,
    } });
}

async function payLink(chatId) {
  const st = getState(chatId);
  const c = await catalog();
  const p = c.products.find((x) => x.id === st.productId);
  if (!p) return send(chatId, "Пакет больше не доступен, выберите другой.", { reply_markup: homeKeyboard() });
  // Ровно те же поля, что у расчёта цены (priceFor): без ref и useBalance бот
  // показывал цену со скидкой друга и бонусами, а в банк уходила полная сумма
  // (исправлено 18.09.2026 — до этого ни одна скидка по приглашению и ни одно
  // списание бонусов в боте не срабатывали).
  const j = await api("post", "/esim/api/pay/start", {
    productId: p.id, email: st.email || "", phone: st.phone || "",
    promo: st.promo || "", ref: st.ref || "", useBalance: !!st.useBalance, tgChatId: String(chatId), qty: qtyOf(st),
  }, { "x-tg-secret": hookSecret() });   // бонусы списывает только бот (16.12.2026)
  if (!j || !j.success || !j.url) {
    return send(chatId, "Не получилось открыть оплату. Попробуйте ещё раз или напишите в «🛟 Поддержка».");
  }
  ev(chatId, "pay");
  const price = await priceFor(chatId, p);
  return send(chatId,
    "<b>" + esc(p.title || "") + "</b>\n" + gbOf(p) + " · " + RU(p.days) + " дн.\n\n" +
    ((price.qty || 1) > 1 ? "eSIM: " + price.qty + " шт. (первая " + RU(price.total) + " ₽, остальные по " + RU(price.extraUnit) + " ₽)\n" : "") +
    "💳 К оплате: <b>" + RU(price.grandTotal || price.total) + " ₽</b>\nЧек " + (st.email ? "на " + esc(st.email) : "по СМС на " + esc(st.phone)) + "\n\n" +
    "Кнопка откроет страницу Т-Банка: карта или СБП.",
    { reply_markup: { inline_keyboard: [[{ text: "Оплатить " + RU(price.grandTotal || price.total) + " ₽", url: j.url }]]
      .concat([[{ text: "👥 Изменить количество eSIM", callback_data: "p:" + p.id }]])
      .concat(discountRows(chatId, price))
      .concat([
        [{ text: "‹ Другой пакет", callback_data: listCb(Object.assign({ _chat: chatId }, st), p) },
         { text: "📱 Мои eSIM", callback_data: "my" }],
        [{ text: "‹ В начало", callback_data: "home" }],
      ]) } });
}

// ─────────────────────────── мои eSIM ───────────────────────────
// Показываем только то, что куплено из этого чата: так не нужно проверять,
// действительно ли человек владеет чужой почтой.
function myOrders(chatId) {
  const orders = readJson(path.join(DIR, "orders.json"), []);
  // tgLinked — купленные на сайте, которые человек подтвердил кодом с почты (19.11.2026)
  return orders.filter((o) => (String(o.tgChatId || "") === String(chatId) || String(o.tgLinked || "") === String(chatId)) && o.status === "done" && o.myUrl);
}
async function showMy(chatId) {
  const mine = myOrders(chatId);
  if (!mine.length) {
    // 19.11.2026 (Андрей): купивший на сайте заходил сюда и не находил свою eSIM. Спрашиваем почту,
    // находим по ней eSIM и после кода с почты показываем их здесь.
    setState(chatId, { step: "myemail" });
    return send(chatId,
      "Здесь будут eSIM, купленные в боте.\n\n" +
      "<b>Покупали на сайте?</b> Пришлите почту, на которую пришёл QR-код, покажу их здесь.",
      { reply_markup: { inline_keyboard: [[{ text: "🌍 Купить eSIM", callback_data: "home" }]] } });
  }
  const num = (o) => (o.groupOf ? " · eSIM " + (String(o.id).split("-").pop()) : (Number(o.qty) > 1 ? " · eSIM 1" : ""));
  // 09.12.2026: одна eSIM — одна кнопка, как в кабинете на сайте. Продления (parentOrderId) раньше шли
  // отдельными кнопками с тем же названием; теперь сворачиваются в кнопку самой eSIM. Закончившиеся — внизу.
  const groups = [], byKey = {};
  for (const o of mine.slice().sort((a, b) => (b.paidAt || b.ts || 0) - (a.paidAt || a.ts || 0))) {
    const k = o.parentOrderId || o.mmOrderId || o.id;
    if (!byKey[k]) { byKey[k] = { o, last: o.paidAt || o.ts || 0 }; groups.push(byKey[k]); }
    if (!o.parentOrderId) byKey[k].o = o;   // название и ссылка — у самой eSIM, не у продления
  }
  const top = groups.slice(0, 10).map((g) => g.o);
  // 29.11.2026: по-русски с флагом, как в кабинете на сайте; истёкшие и аннулированные помечены
  const pl = planOf(top);
  const ended = (p) => p && (p.cancelled || p.expired || p.usedUp);
  const order = top.map((o, i) => i).sort((a, b) => (ended(pl[a]) ? 1 : 0) - (ended(pl[b]) ? 1 : 0) || a - b);
  const rows = order.map((i) => { const o = top[i], p = pl[i];
    const name = p ? (ended(p) ? "" : (flagOf(p.cc) ? flagOf(p.cc) + " " : "")) + p.text +
      (p.cancelled ? " · аннулирована" : p.expired ? " · срок истёк" : p.usedUp ? " · трафик закончился" : "") : (o.label || "eSIM");
    return [{ text: name.slice(0, 58) + num(o), callback_data: "m:" + o.id }]; });
  rows.push([{ text: "＋ Купить ещё eSIM", callback_data: "home" }]);
  if (getState(chatId).productId) rows.push([{ text: "‹ Вернуться к оплате", callback_data: "back:pay" }]);
  return send(chatId, "<b>Ваши eSIM</b>\nНажмите, чтобы увидеть остаток и QR-код.",
    { reply_markup: { inline_keyboard: rows } });
}
// Название пакета по-русски берём у esim.js (он уже загружен сервером); нет — прежняя подпись
function planOf(list) { try { return require("./esim").planOfOrders(list); } catch (_) { return []; } }
function flagOf(cc) { return /^[A-Z]{2}$/.test(cc || "") ? String.fromCodePoint(...cc.split("").map((c) => 127397 + c.charCodeAt(0))) : ""; }
async function showMyOne(chatId, localId, allTops) {
  const o = myOrders(chatId).find((x) => x.id === localId);
  if (!o) return showMy(chatId);
  const u = new URL(o.myUrl);
  // Поставщик порой отвечает минуту и дольше (ночью 18.09.2026 клиент дважды
  // нажал и не дождался). Ждём 15 секунд, дальше — ссылка, а не тишина.
  let j = null;
  try {
    j = await api("get", "/esim/api/my?o=" + encodeURIComponent(u.searchParams.get("o")) +
      "&t=" + encodeURIComponent(u.searchParams.get("t")), null, null, 15000);
  } catch (_) { j = null; }
  if (!j || !j.success) {
    return send(chatId, "Оператор отвечает медленно. Остаток и QR-код на странице eSIM:",
      { reply_markup: { inline_keyboard: [[{ text: "Открыть eSIM", url: o.myUrl }], [{ text: "‹ Мои eSIM", callback_data: "my" }]] } });
  }
  const packs = (j.usage && j.usage.packages) || [];
  const total = packs.reduce((a, x) => a + x.totalMb, 0);
  const left = packs.reduce((a, x) => a + x.remainingMb, 0);
  // 09.12.2026: меньше 1 ГБ — в мегабайтах, дробные гигабайты вниз (остаток не завышаем) — как на странице eSIM
  const gb = (mb, down = true) => (mb < 1000 ? Math.round(Math.max(0, mb)) + " МБ"
    : (mb / 1024 >= 10 ? String((down ? Math.floor : Math.round)(mb / 1024)) : String((down ? Math.floor : Math.round)(mb / 102.4) / 10).replace(".", ",")) + " ГБ");
  let exp = null;
  packs.forEach((x) => { if (x.expiresAt && (!exp || new Date(x.expiresAt) > new Date(exp))) exp = x.expiresAt; });
  const day = (iso) => new Date(iso).toLocaleDateString("ru-RU", { day: "numeric", month: "long" });
  // Суточные тарифы на новые сутки обнуляют счётчик, поэтому у законченного
  // пакета остаток снова «полный». Срок кончился — так и пишем, цифру не показываем.
  const over = Boolean(j.usage && j.usage.expired);
  const daily = Boolean(j.usage && j.usage.daily);
  // 09.12.2026: весь трафик израсходован, а срок ещё идёт — не «0 МБ из 1 ГБ», а понятно и с выходом
  const usedUp = !over && Boolean(j.usage && j.usage.usedUp || (total && left <= 0));
  const body = over
    ? "Пакет закончился" + (exp ? " " + day(exp) : "") + ".\neSIM остаётся в телефоне, для интернета нужен новый пакет.\n"
    : usedUp ? "<b>Трафик закончился.</b>\nДокупите гигабайты ниже: они добавятся на эту же eSIM.\n" + (exp ? "Срок до: <b>" + day(exp) + "</b>\n" : "")
    : (total
        ? "Осталось" + (daily ? " на сегодня" : "") + ": <b>" + gb(left) + "</b> из " + gb(total, false) + (daily ? " в день" : "") + "\n"
        : "Пакет ещё не активирован.\n") +
      (exp ? "Действует до: <b>" + day(exp) + "</b>\n" : "");
  const cancelled = Boolean(j.order && j.order.cancelled);
  const text = "<b>" + esc((j.order && j.order.plan) || o.label || "eSIM") + "</b>\n\n" + (cancelled ? "eSIM аннулирована и больше не работает.\nДля интернета возьмите новую eSIM.\n" : body) +
    (!over && packs.length && !packs.some((x) => x.activatedAt) ? "\n<i>Срок пойдёт с первого подключения.</i>" : "");
  const rows = [];
  // Продление тут же, без ухода на сайт: топапы ложатся на ту же eSIM,
  // переустанавливать её не нужно.
  // 09.12.2026: как на сайте — три варианта, остальные по кнопке «Ещё N вариантов»
  const tops = j.topups || [], FOLD = 3, fold = !allTops && tops.length > FOLD + 1;
  (fold ? tops.slice(0, FOLD) : tops).forEach((t) => {
    const vol = t.unlimited ? "безлимит" : RU(t.dataGb) + " ГБ";
    rows.push([{ text: "＋ " + vol + " · " + RU(t.days) + " дн. · " + RU(t.priceRub) + " ₽",
      callback_data: "tp:" + localId + ":" + t.id }]);
  });
  if (fold) { const n = tops.length - FOLD;
    rows.push([{ text: "Ещё " + n + " " + plural(n, ["вариант", "варианта", "вариантов"]) + " ▾", callback_data: "mall:" + localId }]); }
  if (over || cancelled) rows.push([{ text: "🌍 Купить новый пакет", callback_data: "home" }]);
  if (!cancelled) rows.push([{ text: "📲 Установка и QR-код", url: o.myUrl }]);
  rows.push([{ text: "‹ Мои eSIM", callback_data: "my" }, { text: "🌍 Другая страна", callback_data: "home" }]);
  return send(chatId, text + ((j.topups || []).length ? "\n\n<b>Продлить</b> на эту же eSIM:" : ""),
    { reply_markup: { inline_keyboard: rows } });
}

// ── бонусы и приглашение друзей ──
function tgSecret() { return crypto.createHash("sha256").update("tg:" + TOKEN).digest("hex").slice(0, 24); }
async function bonusInfo(chatId) {
  const st = getState(chatId);
  return api("post", "/esim/api/tg/bonus", { tgChatId: String(chatId), email: st.email || "" },
    { "X-Tg-Secret": tgSecret() });
}
async function showBonus(chatId) {
  const j = await bonusInfo(chatId);
  if (!j || !j.success) return send(chatId, "Не удалось получить бонусы, попробуйте позже.");
  const link = "https://t.me/" + BOT_NAME + "?start=ref_" + j.refCode;
  const text =
    "<b>Бонусы VOYO</b>\n\n" +
    "На счету: <b>" + RU(j.balanceRub) + " ₽</b>\n" +
    (j.invitedCount ? "По вашей ссылке купили: <b>" + j.invitedCount + "</b>\n" : "") +
    "\n👥 Позовите друга: ему −" + RU(j.refBonus) + " ₽ на первую eSIM, вам +" + RU(j.refBonus) + " ₽ после его оплаты.\n" +
    "Бонусами можно оплатить до половины пакета.\n\n" +
    "Ваша ссылка:\n<code>" + link + "</code>";
  return send(chatId, text, { reply_markup: { inline_keyboard: [
    [{ text: "Позвать друга", url: "https://t.me/share/url?url=" + encodeURIComponent(link) +
      "&text=" + encodeURIComponent("Интернет в поездке без роуминга: eSIM за минуту, по этой ссылке скидка " + j.refBonus + " ₽") }],
    // Кнопка-копирование: телеграм сам кладёт ссылку в буфер, тыкать в текст не нужно
    [{ text: "📋 Скопировать ссылку", copy_text: { text: link } }],
    [{ text: "🌍 Купить eSIM", callback_data: "home" }, { text: "📱 Мои eSIM", callback_data: "my" }],
  ] } });
}

// ── почта для сайта: необязательная, только чтобы видеть eSIM ещё и в вебе ──
async function askMail(chatId) {
  const st = getState(chatId);
  setState(chatId, { step: "linkmail" });
  return send(chatId,
    "<b>Почта для сайта</b>\n\n" +
    "Необязательно: в боте всё работает. С почтой ваши eSIM и бонусы будут видны и на сайте.\n\n" +
    (st.email ? "Сейчас: <b>" + esc(st.email) + "</b>. Пришлите другую, чтобы поменять." :
      "Напишите вашу почту одним сообщением."));
}
async function linkMail(chatId, email) {
  const j = await api("post", "/esim/api/tg/link-email", { tgChatId: String(chatId), email }, {
    "X-Tg-Secret": crypto.createHash("sha256").update("tg:" + TOKEN).digest("hex").slice(0, 24),
  });
  if (!j || !j.success) return send(chatId, "Не получилось привязать почту, попробуйте позже.");
  const n = j.linked || 0;
  return send(chatId,
    "Готово. Почта <b>" + esc(email) + "</b> привязана" +
    (n ? ", и " + n + " " + plural(n, ["ваша eSIM теперь видна", "ваши eSIM теперь видны", "ваших eSIM теперь видны"]) + " на сайте." : "."),
    { reply_markup: { inline_keyboard: [
      [{ text: "Открыть кабинет на сайте", url: j.accountUrl }],
      [{ text: "📱 Мои eSIM", callback_data: "my" }],
    ] } });
}

// ── «Мои eSIM» для купивших на сайте: почта → код с почты → eSIM в боте (19.11.2026) ──
const TG_SECRET = () => crypto.createHash("sha256").update("tg:" + TOKEN).digest("hex").slice(0, 24);
async function myFindEmail(chatId, email) {
  let j = null;
  try { j = await api("post", "/esim/api/tg/find-email", { tgChatId: String(chatId), email }, { "X-Tg-Secret": TG_SECRET() }, 30000); } catch (_) { j = null; }
  const site = (j && j.accountUrl) || "https://voyomobile.ru/esim/account";
  if (j && j.success && !j.found) {
    return send(chatId,
      "По почте <b>" + esc(email) + "</b> eSIM не нашлось.\n\n" +
      "Проверьте, нет ли опечатки, и пришлите почту ещё раз. Или поищите письмо с QR-кодом в почте и посмотрите на сайте:",
      { reply_markup: { inline_keyboard: [[{ text: "📱 Мои eSIM на сайте", url: site }], [{ text: "🛟 Поддержка", callback_data: "support" }]] } });
  }
  if (j && j.limit) {
    setState(chatId, { step: null });
    return send(chatId, "Слишком много попыток за час. Ваши eSIM можно открыть на сайте по почте:",
      { reply_markup: { inline_keyboard: [[{ text: "📱 Мои eSIM на сайте", url: site }]] } });
  }
  if (!j || !j.success || !j.sent) {
    return send(chatId, "Не получилось отправить код, попробуйте через минуту. Или откройте eSIM на сайте:",
      { reply_markup: { inline_keyboard: [[{ text: "📱 Мои eSIM на сайте", url: site }]] } });
  }
  setState(chatId, { step: "mycode" });
  return send(chatId,
    "Нашёл " + j.found + " " + plural(j.found, ["eSIM", "eSIM", "eSIM"]) + " на почте <b>" + esc(email) + "</b>.\n\n" +
    "Отправил на неё код из 6 цифр, пришлите его сюда.\n" +
    "<i>Не пришло? Загляните в «Спам».</i>");
}
async function myConfirmCode(chatId, code) {
  let j = null;
  try { j = await api("post", "/esim/api/tg/confirm-email", { tgChatId: String(chatId), code }, { "X-Tg-Secret": TG_SECRET() }, 30000); } catch (_) { j = null; }
  if (j && j.ok) {
    setState(chatId, { step: null, email: j.email });
    await send(chatId, "Готово, ваши eSIM теперь и в боте, и на сайте.");
    return showMy(chatId);
  }
  if (j && j.reason === "wrong") return send(chatId, "Код не подошёл. Проверьте и пришлите ещё раз.");
  setState(chatId, { step: "myemail" });
  return send(chatId, "Код устарел. Пришлите почту ещё раз, отправлю новый.");
}

// Полное покрытие по регионам — как на сайте, чтобы не гадать по названию
async function showCoverage(chatId, productId) {
  const c = await catalog();
  const p = c.products.find((x) => x.id === productId);
  if (!p) return showHome(chatId);
  let left = p.countries.slice(), out = "";
  REGIONS.forEach((r) => {
    const mine = left.filter((x) => r.set[x] || r.set[String(x).split("-")[0]]);
    if (!mine.length) return;
    left = left.filter((x) => !(r.set[x] || r.set[String(x).split("-")[0]]));
    out += "\n<b>" + r.name + " · " + mine.length + "</b>\n" +
      esc(mine.map(cname).sort((a, b) => a.localeCompare(b, "ru")).join(", ")) + "\n";
  });
  if (left.length) {
    out += "\n<b>Другие страны · " + left.length + "</b>\n" +
      esc(left.map(cname).sort((a, b) => a.localeCompare(b, "ru")).join(", ")) + "\n";
  }
  const n = p.countries.length;
  return send(chatId,
    "<b>Где работает: " + n + " " + plural(n, ["страна", "страны", "стран"]) + "</b>\nИнтернет включится в любой из них.\n" + out,
    { reply_markup: { inline_keyboard: [[{ text: "‹ К пакету", callback_data: "p:" + productId }]] } });
}

// Оплата продления: те же деньги и тот же банк, но пакет ложится на
// существующую eSIM — поэтому передаём исходный заказ и его подпись.
async function startTopup(chatId, localId, productId) {
  const o = myOrders(chatId).find((x) => x.id === localId);
  if (!o) return showMy(chatId);
  const st = getState(chatId);
  if (!st.phone && !st.email) {
    setState(chatId, { step: "contact", topup: { localId, productId } });
    return send(chatId,
      "Для чека банку нужен контакт. Нажмите кнопку — телеграм передаст ваш номер.",
      { reply_markup: { keyboard: [[{ text: "📱 Отправить мой номер", request_contact: true }]],
        resize_keyboard: true, one_time_keyboard: true } });
  }
  const u = new URL(o.myUrl);
  const j = await api("post", "/esim/api/pay/start", {
    productId, parent: u.searchParams.get("o"), t: u.searchParams.get("t"),
    email: st.email || "", phone: st.phone || "", tgChatId: String(chatId),
    promo: st.promo || "", useBalance: !!st.useBalance,
  }, { "x-tg-secret": hookSecret() });
  if (!j || !j.success || !j.url) {
    return send(chatId, "Не получилось открыть оплату продления. Напишите нам через кнопку «🛟 Поддержка».");
  }
  return send(chatId,
    "<b>Продление</b>\n" + esc(o.label || "") + "\n\nПосле оплаты трафик добавится на эту же eSIM, " +
    "переустанавливать ничего не нужно.",
    { reply_markup: { inline_keyboard: [
      [{ text: "Оплатить продление", url: j.url }],
      [{ text: "‹ Мои eSIM", callback_data: "my" }],
    ] } });
}

// ─────────────────────────── обработка апдейтов ───────────────────────────
function esc(s) { return String(s == null ? "" : s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c])); }
function plural(n, forms) {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return forms[2];
  if (b > 1 && b < 5) return forms[1];
  if (b === 1) return forms[0];
  return forms[2];
}
const validEmail = (e) => /^[^@\s]+@[^@\s.]+\.[^@\s]{2,}$/.test(String(e || "").trim());

async function onText(chatId, text) {
  // кнопка нижнего меню с правленой надписью (esim-bot-texts.json) присылает новую надпись — вернём исходную
  const t = btBack(String(text || "").trim());
  const st = getState(chatId);

  if (/^\/start/i.test(t)) {
    // Ссылка из рассылки: t.me/esimvoyo_bot?start=sms — скидка применится сама
    const payload = (t.split(/\s+/)[1] || "").toLowerCase();
    // Из Instagram: ?start=ig или ?start=ig_reel_turkey — чат попадает в воронку
    // Instagram в панели, после «ig_» — какая это ссылка (06.10.2026)
    const igm = /^(ig|insta|instagram)(?:_(.*))?$/.exec(payload);
    // Из нашего Telegram-канала: ?start=tgch или ?start=tgch_пост (08.10.2026)
    const tcm = /^tgch(?:_(.*))?$/.exec(payload);
    ev(chatId, "start", igm ? { ig: igm[2] || "" } : (tcm ? { tgch: tcm[1] || "" } : (payload ? { from: payload.slice(0, 40) } : null)));
    if (payload.indexOf("ref_") === 0) {
      setState(chatId, { ref: payload.slice(4).toUpperCase(), step: null });
      await send(chatId, "🎁 Скидка от друга учтена, увидите её в цене пакета.");
    } else if (/^p_[a-z0-9]{3,20}$/.test(payload) && partnerCode(payload.slice(2))) {
      // ссылка агентства-партнёра: t.me/<бот>?start=p_<код> (17.11.2026) — код подставится сам,
      // покупка засчитается агентству так же, как на сайте
      setState(chatId, { promo: partnerCode(payload.slice(2)), step: null });
      await send(chatId, "🎁 Скидка 100 ₽ от вашего агентства учтена, увидите её в цене пакета.");
    } else if (UTM_PROMOS[payload]) {
      setState(chatId, { promo: UTM_PROMOS[payload], step: null });
      await send(chatId, "🎁 Скидка по ссылке учтена, увидите её в цене пакета.");
    } else if (payload === "blogger" || payload === "blog") {
      return blogStart(chatId);                    // ветка блогеров: только по ссылке
    } else setState(chatId, { step: null });
    return showHome(chatId, await welcomeGift(chatId));
  }
  // пока идёт разговор с блогером, его ответы разбираем отдельно
  if (st.blog && st.blog.step && t !== BTN_BUY && t !== BTN_MY && t !== BTN_BONUS) return blogText(chatId, t, st.blog);
  if (t === BTN_BUY) return showHome(chatId);
  if (t === BTN_MY || /^\/my|^мои/i.test(t)) return showMy(chatId);
  if (t === BTN_BONUS || /^\/bonus|^бонус/i.test(t)) return showBonus(chatId);
  if (t === BTN_MAIL || /^\/email/i.test(t)) return askMail(chatId);
  if (t === BTN_SITE) {
    return send(chatId, "На сайте всё то же, что в боте.",
      { reply_markup: { inline_keyboard: [
        [{ text: "Открыть voyotravel.ru", url: BASE_URL + "/esim" }],
        [{ text: "📱 Мои eSIM на сайте", url: BASE_URL + "/esim/account" }],
      ] } });
  }
  if (t === BTN_HELP || /^\/help|^помощь|^поддержк/i.test(t)) return supportStart(chatId);
  if (st.step === "support") return supportText(chatId, t);

  if (st.step === "promo") {
    const code = t.trim().toUpperCase();
    const j = await api("post", "/esim/api/price", {
      productId: st.productId, promo: code, ref: st.ref || "", email: st.email || "",
      tgChatId: String(chatId), useBalance: !!st.useBalance,
    }, { "x-tg-secret": hookSecret() });
    if (j && j.promoOk) {
      setState(chatId, { promo: code, step: null });
      await send(chatId, "Промокод принят: −" + RU(j.discountRub) + " ₽");
      return st.productId ? showPack(chatId, st.productId) : showHome(chatId);
    }
    const why = {
      not_found: "Такого промокода нет — проверьте написание.",
      inactive: "Промокод больше не действует.",
      limit: "Промокод исчерпан.",
      first_only: "Промокод только для первой eSIM, а у вас уже есть купленные.",
      floor: "Промокод действует на пакеты от " + RU((j && j.promoMinRub) || 100) + " ₽. Код сохранится для следующей покупки.",
      blog_not_started: "Код блогера начнёт действовать в первый день поездки.",
      blog_expired: "Срок поездки по этому коду закончился.",
      blog_bound: "Этот код закреплён за другим человеком.",
      blog_cooldown: "По коду блогера можно брать одну eSIM раз в " + blog.COOLDOWN_H + " часа. Попробуйте позже.",
      used: "Вы уже использовали этот промокод.",
      not_started: "Акция по этому промокоду ещё не началась.",
      expired: "Срок действия промокода закончился.",
    }[j && j.promoReason] || "Промокод не подошёл.";
    return send(chatId, why + "\n\nПришлите другой код или вернитесь к пакету.",
      { reply_markup: { inline_keyboard: [[{ text: "‹ К пакету", callback_data: "back:pay" }]] } });
  }
  // «Мои eSIM» для купивших на сайте: почта → код на почту → eSIM в боте (19.11.2026).
  // Пишет не почту / не код — значит, передумал: шаг сбрасываем и разбираем текст как обычно.
  if (st.step === "myemail" && validEmail(t)) return myFindEmail(chatId, t.toLowerCase());
  if (st.step === "mycode" && /^\d[\d\s-]{4,8}\d$/.test(t)) return myConfirmCode(chatId, t);
  if (st.step === "myemail" || st.step === "mycode") { setState(chatId, { step: null }); }
  if (st.step === "linkmail") {
    if (!validEmail(t)) return send(chatId, "Похоже, в адресе опечатка. Напишите почту целиком, например ivan@mail.ru");
    setState(chatId, { email: t.toLowerCase(), step: null });
    return linkMail(chatId, t.toLowerCase());
  }
  if (st.step === "contact" || st.step === "email") {
    if (validEmail(t)) {
      setState(chatId, { email: t.toLowerCase(), step: null });
      return payLink(chatId);
    }
    if (/^[\d+][\d\s()-]{9,}$/.test(t)) {
      setState(chatId, { phone: t.replace(/[^\d+]/g, ""), step: null });
      return payLink(chatId);
    }
    // молчим и ждём нажатия кнопки — это не команда и не страна
  }

  // Промокод человек может просто прислать сообщением
  if (/^[A-Z0-9]{4,20}$/.test(t.toUpperCase()) && !/^\d+$/.test(t) && st.productId) {
    const j = await api("post", "/esim/api/price", { productId: st.productId, promo: t.toUpperCase(), email: st.email || "" }, { "x-tg-secret": hookSecret() });
    if (j && j.promoOk) {
      setState(chatId, { promo: t.toUpperCase() });
      await send(chatId, "Промокод принят: −" + RU(j.discountRub) + " ₽");
      return showPack(chatId, st.productId);
    }
  }

  // Иначе считаем, что это страна
  const c = await catalog();
  const scored = searchCountries(c.index, t);
  const hits = scored.map((h) => h.item);
  if (!hits.length) {
    return send(chatId, "Не нашёл такую страну. Напишите иначе или выберите в списке.",
      { reply_markup: homeKeyboard() });
  }
  // Одна страна или лучшая явно впереди («China» → Китай, а не Гонконг и Макао) — открываем сразу
  if (hits.length === 1 || (scored[0].score <= 4 && scored[0].score < scored[1].score)) return abOf(chatId) === "days" ? showDays(chatId, hits[0].iso) : showCountry(chatId, hits[0].iso, 0);
  const rows = hits.slice(0, 8).map((x) => [{ text: flag(x.iso) + " " + x.name, callback_data: "c:" + x.iso }]);
  return send(chatId, "Уточните страну:", { reply_markup: { inline_keyboard: rows } });
}

async function onCallback(q) {
  const chatId = q.message && q.message.chat && q.message.chat.id;
  const messageId = q.message && q.message.message_id;
  const data = String(q.data || "");
  await answer(q.id);
  if (!chatId) return;
  if (data === "home") return edit(chatId, messageId, HELLO, { reply_markup: homeKeyboard() });
  if (data === "my") return showMy(chatId);
  if (data === "mail") return askMail(chatId);
  if (data === "bonus") return showBonus(chatId);
  if (data === "promo:on") {
    setState(chatId, { step: "promo" });
    return send(chatId, "Пришлите промокод одним сообщением.");
  }
  if (data === "promo:off") {
    setState(chatId, { promo: "" });
    const st = getState(chatId);
    return st.productId ? showPack(chatId, st.productId) : showHome(chatId);
  }
  if (data === "bal:info") {
    return tg("sendMessage", { chat_id: chatId, parse_mode: "HTML",
      text: "Бонусы и промокод не складываются: работает что-то одно. Уберите промокод, если хотите списать бонусы. Бонусы не сгорают и останутся до следующей покупки." });
  }
  if (data.indexOf("bal:") === 0) {
    setState(chatId, { useBalance: data.slice(4) === "on" });
    const st = getState(chatId);
    return st.productId ? showPack(chatId, st.productId) : showBonus(chatId);
  }
  if (data.indexOf("all:") === 0) return showAllCountries(chatId, parseInt(data.slice(4), 10) || 0, messageId);
  if (data.indexOf("d:") === 0) {
    const [iso, b, pg] = data.slice(2).split(":");
    return showCountry(chatId, iso, parseInt(pg || "0", 10) || 0, messageId, b);
  }
  if (data.indexOf("c:") === 0) {
    const parts = data.slice(2).split(":");
    // вариант «сначала срок»: страна без номера страницы — выбор срока
    if (parts.length === 1 && abOf(chatId) === "days") return showDays(chatId, parts[0], messageId);
    return showCountry(chatId, parts[0], parseInt(parts[1] || "0", 10) || 0, messageId);
  }
  if (data.indexOf("p:") === 0) return showPack(chatId, data.slice(2), messageId);
  if (data.indexOf("bnet:") === 0) {
    const st = getState(chatId), b = st.blog;
    if (!b || b.step !== "network") return;
    const id = data.slice(5);
    if (id === "other") {
      // свой вариант: принимаем что угодно, лишь бы не пустое
      setState(chatId, { blog: Object.assign({}, b, { miss: 0, netFree: true }) });
      return send(chatId, "Впишите ваш вариант — название соцсети или площадки, как вам удобно.");
    }
    const net = BLOG_NETS.find((n) => n.id === id);
    if (!net) return;
    setState(chatId, { blog: Object.assign({}, b, { network: net, step: "nick", miss: 0 }) });
    return send(chatId, "Соцсеть: <b>" + esc(net.title) + "</b>.\n\n" + BLOG_ASK.nick);
  }
  if (data.indexOf("blogref:") === 0) {
    const ref = (getState(chatId) || {}).blogRef || "";
    if (!ref) return send(chatId, "Ссылку можно взять по кнопке «Бонусы».");
    const link = data.slice(8) === "tg"
      ? "https://t.me/" + BOT_NAME + "?start=ref_" + ref
      : (process.env.ESIM_REF_SITE || "https://voyomobile.ru") + "/esim?ref=" + ref;
    return send(chatId, "<code>" + esc(link) + "</code>\n\nНажмите на ссылку — она скопируется.");
  }
  if (data === "support") return supportStart(chatId);
  if (data.indexOf("rate:") === 0) {
    const p = data.split(":");
    const r = await api("post", "/esim/api/chat/rate", { cid: p[1], v: p[2], tg: String(chatId) }).catch(() => null);
    // кнопки убираем, чтобы не нажать второй раз
    tg("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    if (r && r.success && r.text) return send(chatId, esc(r.text));
    return;
  }
  if (data === "blogcopy") {
    const code = (getState(chatId) || {}).promo || "";
    if (!code) return send(chatId, "Код не найден — напишите /start и получите новый.");
    return send(chatId, "<code>" + esc(code) + "</code>\n\nНажмите на код — он скопируется.");
  }
  if (data.indexOf("q:") === 0) {
    if (data === "q:0") return;
    const sign = data.charAt(2), productId = data.slice(4);
    const st = getState(chatId);
    if (!productId) return;
    // количество относится к пакету этой карточки; нажали на старой — начинаем с 1
    const base = st.productId === productId ? qtyOf(st) : 1;
    setState(chatId, { productId, qty: Math.max(1, Math.min(12, base + (sign === "+" ? 1 : -1))) });
    return showPack(chatId, productId, messageId);
  }
  if (data.indexOf("buy:") === 0) return startBuy(chatId, data.slice(4));
  if (data.indexOf("m:") === 0) return showMyOne(chatId, data.slice(2));
  if (data.indexOf("mall:") === 0) return showMyOne(chatId, data.slice(5), true);
  if (data.indexOf("cov:") === 0) return showCoverage(chatId, data.slice(4));
  if (data.indexOf("tp:") === 0) {
    const [, localId, productId] = data.split(":");
    return startTopup(chatId, localId, productId);
  }
  if (data === "back:pay") {
    const st = getState(chatId);
    if (!st.productId) return showHome(chatId);
    return (st.phone || st.email) ? payLink(chatId) : showPack(chatId, st.productId);
  }
}

// ─────────────────────────── выдача после оплаты ───────────────────────────
// Зовётся из esim.js, когда пакет уже куплен у поставщика.
async function onIssued(order, n, total) {
  n = n || 1; total = total || 1;
  if (!ready() || !order || !order.tgChatId) return;
  const chatId = order.tgChatId;
  if (order.parentOrderId) {                       // продление: eSIM та же, QR прежний
    return send(chatId,
      "<b>Пакет продлён</b>\n" + esc(order.label || "") +
      "\n\nТрафик уже на вашей eSIM, переустанавливать ничего не нужно.",
      { reply_markup: { inline_keyboard: [[{ text: "📱 Мои eSIM", callback_data: "my" }]] } });
  }
  const u = new URL(order.myUrl);
  let j = null;
  try {
    j = await api("get", "/esim/api/my?o=" + encodeURIComponent(u.searchParams.get("o")) +
      "&t=" + encodeURIComponent(u.searchParams.get("t")));
  } catch (e) { console.error("tgbot onIssued my:", e.message); }
  const o = (j && j.order) || {};
  // 22.11.2026: человек читает это с того же телефона — сканировать QR нечем. Главное — кнопка
  // «Установить» (страница eSIM: на iPhone установка в один тап), QR — для второго экрана.
  // 09.12.2026: на iPhone (iOS 26) ручной ввод — «Использовать QR-код» → «Ввести данные вручную», два поля
  const lpa = o.smdp && o.activationCode
    ? "\n\nВручную на iPhone: «Использовать QR-код» → «Ввести данные вручную».\nSM-DP+: <code>" + esc(o.smdp) + "</code>\nКод: <code>" + esc(o.activationCode) + "</code>" +
      (o.lpa ? "\nAndroid: <code>" + esc(o.lpa) + "</code>" : "")
    : (o.lpa ? "\n\nВручную: <code>" + esc(o.lpa) + "</code>" : "");
  const ruLabel = o.plan || order.label || "";
  const instKb = { inline_keyboard: [[{ text: "📲 Установить eSIM" + (total > 1 ? " " + n : ""), url: order.myUrl }]] };
  const caption = total > 1
    ? (n === 1
      ? "<b>eSIM 1 из " + total + ": для вас</b>\n" + esc(ruLabel) +
        "\n\nНажмите «Установить» на своём телефоне. Остальные eSIM ниже перешлите спутникам: каждая ставится на свой телефон."
      : "<b>eSIM " + n + " из " + total + ": для спутника</b>\n" + esc(ruLabel) +
        "\n\nНе ставьте у себя: перешлите это сообщение спутнику, он нажмёт «Установить» на своём телефоне.") + lpa
    : "<b>✅ Ваша eSIM готова</b>\n" + esc(ruLabel) +
      "\n\nНа этом телефоне: кнопка «Установить» ниже.\nНа другом: отсканируйте этот QR." + lpa;
  const sent = await sendQr(chatId, o.qrDataUrl, caption, false, instKb);
  // QR картинкой не ушёл — то же сообщение текстом, с той же кнопкой
  if (!sent) await send(chatId, caption, { reply_markup: instKb });
  // у нескольких eSIM инструкцию шлём один раз — после последней
  if (n < total) return;
  const how = "<b>Как установить</b>\n" +
    "1. Дома по Wi-Fi нажмите «📲 Установить eSIM»" + (total > 1 ? " (у каждого своя)" : "") + ". Или: Настройки → Сотовая связь → Добавить eSIM.\n" +
    "2. В поездке включите «Роуминг данных» для линии eSIM.\n\n" +
    "⚠️ <b>QR срабатывает один раз:</b> ставьте eSIM сразу на телефон, с которым поедете.";
  const st = setState(chatId, { qty: 1 });
  const rows = [[{ text: "📱 Мои eSIM", callback_data: "my" }, { text: "🛟 Поддержка", callback_data: "support" }]];
  if (!st.email) rows.push([{ text: "✉️ Почта для сайта", callback_data: "mail" }]);
  await send(chatId, how, { reply_markup: { inline_keyboard: rows } });
}

async function handleUpdate(upd) {
  try {
    if (upd.callback_query) return await onCallback(upd.callback_query);
    const msg = upd.message || upd.edited_message;
    if (msg && msg.contact && msg.chat) {
      const phone = String(msg.contact.phone_number || "").replace(/[^\d+]/g, "");
      setState(msg.chat.id, { phone, step: null });
      await send(msg.chat.id, "Номер получил, спасибо.", { reply_markup: mainKeyboard() });
      const st = getState(msg.chat.id);
      if (st.topup) {
        setState(msg.chat.id, { topup: null });
        return await startTopup(msg.chat.id, st.topup.localId, st.topup.productId);
      }
      return await payLink(msg.chat.id);
    }
    if (msg && msg.chat && msg.text) return await onText(msg.chat.id, msg.text);
  } catch (e) { console.error("tgbot update:", e.message); noteHandlerError(e); }
}

// Падения на сообщениях считаем: связь при этом жива, опрос идёт, а клиент
// нажимает кнопку и ничего не происходит. Так было 10.09 с ошибкой в коде
// карточки пакета. Счётчик читает сторож и внешний монитор.
function noteHandlerError(e) {
  const w = readJson(WATCH_FILE, {});
  const cut = Date.now() - 30 * 60 * 1000;
  w.handlerErrors = (w.handlerErrors || []).filter((t) => t > cut).concat([Date.now()]).slice(-50);
  w.lastHandlerError = String((e && (e.stack || e.message)) || e).split("\n").slice(0, 3).join(" | ").slice(0, 400);
  writeJson(WATCH_FILE, w);
}

// Вебхук нам не годится: Telegram до нашего сервера не достучится (проверено
// 10.09.2026 — «Connection timed out» на каждой попытке, блокировка работает в
// обе стороны). Поэтому забираем обновления сами длинным опросом через
// ретранслятор: канал наружу у нас есть.
let _polling = false;
// ─────────────────────────── опрос и его сторож ───────────────────────────
// Каждый запуск цикла получает свой номер. Если цикл завис на каком-то await,
// сторож запускает новый, а старый, если когда-нибудь очнётся, увидит чужой
// номер и тихо выйдет. Так двух опросов одновременно не бывает.
let _pollGen = 0;
let _lastLoopAt = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Одно зависшее обновление не должно замораживать весь бот
function withTimeout(p, ms) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("обработка дольше " + ms / 1000 + " с")), ms))]);
}

async function pollLoop() {
  const gen = ++_pollGen;
  _polling = true;
  let offset = readJson(OFFSET_FILE, { offset: 0 }).offset || 0;
  console.log("tgbot: опрос запущен, продолжаем с обновления", offset);
  let lastLogged = "";
  let failStreak = 0;
  while (gen === _pollGen) {
    _lastLoopAt = Date.now();
    try {
      const ups = await tg("getUpdates", {
        offset, timeout: 25, allowed_updates: ["message", "callback_query"],
      }, { quiet: true, timeoutMs: 45000 });   // 25 с ожидания + запас на дорогу
      if (gen !== _pollGen) return;
      if (Array.isArray(ups)) {
        failStreak = 0;
        markOk();
        _lastErr = null;
        if (lastLogged) { console.log("tgbot: связь восстановлена"); lastLogged = ""; }
        for (const u of ups) {
          offset = Math.max(offset, (u.update_id || 0) + 1);
          try { await withTimeout(handleUpdate(u), 60000); }
          catch (e) { console.error("tgbot обновление " + u.update_id + ":", e.message); noteHandlerError(e); }
          writeJson(OFFSET_FILE, { offset });   // сохраняем после каждого, чтобы при сбое не повторять
        }
        continue;
      }
      if (gen !== _pollGen) return;
      failStreak++;
      markFail();
      const st = _lastErr ? _lastErr.status : 0;
      const sig = st + " " + (_lastErr && _lastErr.desc) + " @" + _relayIdx;
      // В лог пишем только смену ошибки: раньше одна и та же строка легла в лог 15 тысяч раз
      if (sig !== lastLogged) { console.error("tgbot опрос не прошёл:", sig); lastLogged = sig; }

      // Автопочинка 1. На боте включён вебхук или его опрашивает кто-то ещё —
      // снимаем вебхук сами, дальше опрос продолжится.
      if (st === 409) {
        // старый цикл или вебхук включаем сами — это не конфликт, а наша же смена режима
        if (gen !== _pollGen || _hookOn || _hookEnabling) return;
        await tg("deleteWebhook", { drop_pending_updates: false }, { quiet: true });
        console.error("tgbot: конфликт опроса, вебхук снят автоматически");
        await sleep(5000);
        continue;
      }
      // Автопочинка 2. Ретранслятор лёг или отказывает, а запасной задан —
      // переключаемся. Токен при этом не виноват, поэтому 401 не считаем.
      if (RELAYS.length > 1 && st !== 401 && failStreak >= 3) {
        _relayIdx = (_relayIdx + 1) % RELAYS.length;
        failStreak = 0;
        console.error("tgbot: ретранслятор не отвечает, переключаюсь на " + (_relayIdx === 0 ? "основной" : "запасной"));
        continue;
      }
      // Отказ в доступе сам не пройдёт — не долбим каждые 5 секунд
      await sleep([401, 403, 404].indexOf(st) >= 0 ? 60000 : 5000);
    } catch (e) {
      console.error("tgbot опрос:", e.message);
      await sleep(5000);
    }
  }
}

// ─────────────────────────── состояние для сторожей ───────────────────────────
// Один файл на всё: переживает перезапуски, его же читает внешний монитор.
// Писать всегда слиянием, чтобы один сторож не стирал поля другого.
function readWatch() { return readJson(WATCH_FILE, {}); }
function patchWatch(patch) {
  const w = Object.assign(readWatch(), patch);
  Object.keys(w).forEach((k) => { if (w[k] === undefined) delete w[k]; });
  writeJson(WATCH_FILE, w);
  return w;
}
let _memOkAt = 0;
function markOk() {
  const now = Date.now();
  _memOkAt = now;
  const w = readWatch();
  // Пустой опрос каждые 25 секунд в файл не пишем — только смену состояния или раз в 10 минут
  if (!w.downSince && w.lastOkAt && now - w.lastOkAt < 600000) return;
  if (w.downSince && w.alertedAt) {
    // Письмо «не работает» уже уходило — значит, нужно и «снова работает».
    // Отправит сторож, когда откроется окно рассылки.
    patchWatch({ lastOkAt: now, downSince: undefined, alertedAt: undefined,
                 recovered: { at: now, downFor: now - w.downSince } });
  } else {
    patchWatch({ lastOkAt: now, downSince: undefined, alertedAt: undefined });
  }
}
function markFail() {
  if (!readWatch().downSince) patchWatch({ downSince: Date.now() });
}

function humanDur(ms) {
  const m = Math.round(ms / 60000);
  if (m < 60) return m + " мин";
  const h = Math.floor(m / 60);
  return h < 48 ? h + " ч " + (m % 60) + " мин" : Math.floor(h / 24) + " дн " + (h % 24) + " ч";
}

// Окно рассылки по просьбе Андрея: с 08:00 понедельника до 15:00 пятницы МСК.
// Вне окна письма не шлём и в очередь не копим: если к утру понедельника
// проблема ещё есть, сторож напишет о ней, а решённая за выходные не тревожит.
function inMailWindow(d) {
  const msk = new Date((d || new Date()).getTime() + 3 * 3600 * 1000);
  const day = msk.getUTCDay(), hour = msk.getUTCHours();
  if (day === 0 || day === 6) return false;
  if (day === 1) return hour >= 8;
  if (day === 5) return hour < 15;
  return true;
}

// Диагноз по коду ошибки — чтобы из письма сразу было понятно, куда смотреть
function diagnose(err) {
  const s = err ? err.status : 0;
  const d = err ? err.desc : "";
  if (s === 401 || /unauthorized/i.test(d)) return "Телеграм не принимает токен бота. Перевыпустите токен в @BotFather и обновите ESIM_TG_TOKEN в /var/www/voyo/.env.";
  if (s === 403 && relay()) return "Ретранслятор на Deno отказывает в доступе. Чаще всего это битый адрес ESIM_TG_RELAY в /var/www/voyo/.env или сменился секрет в проекте на Deno.";
  if (s === 404) return "Метод не найден: либо неверный токен, либо ретранслятор отдаёт не ту страницу. Проверьте ESIM_TG_TOKEN и ESIM_TG_RELAY.";
  if (s >= 500) return "Ретранслятор на Deno падает с ошибкой сервера. Проверьте проект на dash.deno.com." + (RELAYS.length < 2 ? " Запасного ретранслятора нет, переключиться не на что." : "");
  return "Ретранслятор не отвечает (таймаут или нет сети). Проверьте, жив ли проект на dash.deno.com." + (RELAYS.length < 2 ? " Запасного ретранслятора нет, переключиться не на что." : "");
}

function alertMail(subject, html) {
  try {
    const mail = require("./mail.js");
    Promise.resolve(mail.sendMail({ to: ALERT_TO, replyTo: ALERT_TO, subject, html,
      text: html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() }))
      .then((r) => console.log("tgbot сторож: письмо «" + subject + "» " + (r && r.ok === false ? "НЕ ушло: " + r.error : "отправлено")))
      .catch((e) => console.error("tgbot сторож: письмо не ушло:", e.message));
  } catch (e) { console.error("tgbot сторож: почта недоступна:", e.message); }
}

function watchdogTick() {
  const now = Date.now();
  // 1) Цикл опроса завис: одна итерация не может длиться дольше ~90 секунд
  if (_polling && _lastLoopAt && now - _lastLoopAt > 3 * 60 * 1000) {
    console.error("tgbot сторож: опрос завис на " + humanDur(now - _lastLoopAt) + ", перезапускаю цикл");
    pollLoop();
    return;
  }
  if (!inMailWindow()) return;
  const w = readWatch();

  // 2) Починилось после письма о поломке — сообщаем
  if (w.recovered) {
    alertMail("Бот @" + BOT_NAME + " снова работает",
      "<p>Связь с телеграмом восстановлена, бот отвечает клиентам.</p>" +
      "<p>Простой длился " + humanDur(w.recovered.downFor) + ", восстановлен " + fmtMsk(w.recovered.at) + " МСК.</p>");
    patchWatch({ recovered: undefined });
  }

  // 3) Связи нет дольше 10 минут — пишем, пока не починится, напоминаем раз в 12 часов
  if (w.downSince && now - w.downSince >= ALERT_AFTER_MS && !(w.alertedAt && now - w.alertedAt < ALERT_REPEAT_MS)) {
    const err = _lastErr || {};
    alertMail("Бот @" + BOT_NAME + " не отвечает клиентам " + humanDur(now - w.downSince),
      "<p><b>Бот продажи eSIM не получает сообщения " + humanDur(now - w.downSince) + ".</b> Клиенты пишут /start и не получают ответа.</p>" +
      "<p><b>Что случилось:</b> " + diagnose(err) + "</p>" +
      "<p style=\"color:#8b93a5\">Код ошибки: " + (err.status || "нет ответа") + (err.desc ? ", " + String(err.desc).replace(/</g, "&lt;") : "") + "</p>" +
      "<p style=\"color:#8b93a5\">Когда связь вернётся, придёт письмо «снова работает». Повтор этого письма — через 12 часов, если не починится.</p>");
    patchWatch({ alertedAt: now });
  }

  // 4) Бот на связи, но падает на сообщениях: клиент жмёт кнопку, и ничего не происходит
  const errs = (w.handlerErrors || []).filter((t) => t > now - 30 * 60 * 1000);
  if (errs.length >= 5 && !(w.crashAlertedAt && now - w.crashAlertedAt < ALERT_REPEAT_MS)) {
    alertMail("Бот @" + BOT_NAME + " падает на сообщениях клиентов",
      "<p><b>За последние 30 минут бот " + errs.length + " раз упал при обработке сообщений.</b> Связь при этом есть, но клиенты жмут кнопки и не получают ответа.</p>" +
      "<p><b>Что случилось:</b> это ошибка в коде бота, сама она не пройдёт. Нужен разработчик.</p>" +
      "<p style=\"color:#8b93a5\">Последняя ошибка: " + String(w.lastHandlerError || "").replace(/</g, "&lt;") + "</p>");
    patchWatch({ crashAlertedAt: now });
  }
}

function fmtMsk(ts) {
  const d = new Date(ts + 3 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return p(d.getUTCDate()) + "." + p(d.getUTCMonth() + 1) + " " + p(d.getUTCHours()) + ":" + p(d.getUTCMinutes());
}

function botStatus() {
  const w = readWatch();
  const now = Date.now();
  return {
    relays: RELAYS.length, relayActive: _relayIdx === 0 ? "основной" : "запасной",
    relayGlued: RELAY_GLUED, tokenGlued: TOKEN_GLUED, polling: _polling,
    mode: _hookOn ? "вебхук" : "опрос", lastHookAt: _lastHookAt || null,
    lastOkAt: Math.max(w.lastOkAt || 0, _memOkAt) || null,
    downSince: w.downSince || null, alertedAt: w.alertedAt || null,
    lastLoopAgoSec: _lastLoopAt ? Math.round((now - _lastLoopAt) / 1000) : null,
    handlerErrors30m: (w.handlerErrors || []).filter((t) => t > now - 30 * 60 * 1000).length,
    lastHandlerError: w.lastHandlerError || null,
    lastError: _lastErr,
  };
}

// Напоминания: пакет заканчивается или гигабайты на исходе. Приходят прямо
// в чат — открываемость выше, чем у письма, а покупателю из бота письмо и
// слать некуда: почту мы у него не спрашиваем.
async function notifyUsage({ chatId, kind, label, left, total, days, canTopup, myUrl, bonusRub, refCode }) {
  if (!ready() || !chatId) return;
  // «печатает…» пока поддержка готовит ответ (16.12.2026): Telegram держит его 5 с, esim.js повторяет
  if (kind === "typing") return tg("sendChatAction", { chat_id: chatId, action: "typing" }, { quiet: true, timeoutMs: 8000 }).catch(() => {});
  // ответ оператора на обращение из бота (esimchat.js → esim.js → сюда)
  if (kind === "support") {
    return send(chatId, "<b>Ответ поддержки VOYO mobile</b>\n\n" + esc(arguments[0].text || "") +
      "\n\nЕщё вопрос? Кнопка «🛟 Поддержка».",
      { reply_markup: homeKeyboard() });
  }
  // Через сутки после первой оплаты: человек уже проверил, что eSIM работает,
  // и предложение позвать друга читается как польза, а не как реклама вдогонку.
  if (kind === "refInvite") {
    const link = "https://t.me/" + BOT_NAME + "?start=ref_" + refCode;
    return send(chatId,
      "<b>Спасибо за покупку!</b>\n\n" +
      "👥 Позовите друзей: им −<b>" + RU(bonusRub) + " ₽</b> на первую eSIM, вам +<b>" + RU(bonusRub) + " ₽</b> за каждого.\n\n" +
      "Промокод: <code>" + esc(refCode) + "</code>\nСсылка: <code>" + link + "</code>\n\n" +
      "Бонусы не сгорают, ими можно оплатить до половины eSIM.",
      { reply_markup: { inline_keyboard: [
        [{ text: "Позвать друга", url: "https://t.me/share/url?url=" + encodeURIComponent(link) +
          "&text=" + encodeURIComponent("Интернет в поездке без роуминга: eSIM за минуту, по этой ссылке скидка " + bonusRub + " ₽") }],
        [{ text: "📋 Скопировать ссылку", copy_text: { text: link } }],
        [{ text: "🎁 Мои бонусы", callback_data: "bonus" }, { text: "🌍 Купить eSIM", callback_data: "home" }],
      ] } });
  }
  // «Получилось решить вопрос?» — один раз после затихшей переписки, отвечать необязательно
  if (kind === "rateAsk") {
    const cid = String(arguments[0].cid || "");
    return send(chatId, "Получилось решить вопрос? Ответ по желанию.",
      { reply_markup: { inline_keyboard: [[{ text: "Да", callback_data: "rate:" + cid + ":y" }, { text: "Нет", callback_data: "rate:" + cid + ":n" }]] } });
  }
  // eSIM вышла в сеть, а интернета нет несколько часов: пишем первыми (esim.js, 12.10.2026)
  if (kind === "noNet") {
    return send(chatId,
      "<b>eSIM в сети, а интернета нет?</b>\n" + esc(label || "") + "\n\n" +
      "Обычно помогает:\n" +
      "1. Настройки → Сотовая связь → линия eSIM → «Роуминг данных» вкл.\n" +
      "2. «Сотовые данные»: выберите линию eSIM.\n" +
      "3. Режим полёта на 15 секунд.\n\n" +
      "Интернет уже есть? Просто не обращайте внимания. Не помогло: «🛟 Поддержка».",
      { reply_markup: { inline_keyboard: [[{ text: "🛟 Поддержка", callback_data: "support" }, { text: "📱 Мои eSIM", callback_data: "my" }]] } });
  }
  if (kind === "refBonus") {
    return send(chatId,
      "<b>+" + RU(bonusRub) + " ₽ на ваш счёт</b>\nДруг купил eSIM по вашей ссылке. " +
      "Бонусы спишутся при следующей покупке — предложу при оплате.",
      { reply_markup: { inline_keyboard: [[{ text: "🎁 Мои бонусы", callback_data: "bonus" }]] } });
  }
  const isData = kind === "lowData";
  const title = isData ? "Интернет почти закончился"
    : (days <= 0 ? "Пакет заканчивается сегодня"
                 : "Пакет заканчивается через " + days + " " + plural(days, ["день", "дня", "дней"]));
  const body = isData
    // 09.12.2026: те же короткие формулировки, что в письме (esim.js notifyLetter)
    ? ("Осталось " + left + " из " + total + ". " +
       (canTopup ? "Докупите гигабайты: они добавятся на эту же eSIM, переустанавливать ничего не нужно."
                 : "На этом тарифе трафик не добавить, но можно взять ещё одну eSIM."))
    : ((days <= 0 ? "Сегодня последний день пакета. "
                  : "Через " + days + " " + plural(days, ["день", "дня", "дней"]) + " пакет перестанет работать. ") +
       (canTopup ? "Продлите его: добавятся и дни, и гигабайты на этой же eSIM."
                 : "Продлить этот тариф нельзя. Если поездка продолжается, возьмите новый пакет."));
  return send(chatId,
    "<b>" + esc(title) + "</b>\n" + esc(label || "") + "\n\n" + esc(body),
    { reply_markup: { inline_keyboard: [
      [{ text: canTopup ? "Продлить пакет" : "Купить ещё eSIM", url: myUrl }],
      [{ text: "📱 Мои eSIM", callback_data: "my" }, { text: "🌍 Другая страна", callback_data: "home" }],
    ] } });
}

// ── вебхук: включение и присмотр ──
let _lastHookAt = 0;
let _hookOn = false;
let _hookSince = 0;
// 07.10.2026: одна доставка не дошла (Read timeout expired) — и бот ушёл на
// опрос насовсем, с письмом Андрею. Телеграм сам повторяет недоставленное,
// поэтому одна ошибка ничего не теряет. Теперь на опрос уходим, только если
// ошибки повторяются (две разные за полчаса), застряла очередь или вебхук
// стоит не тот. С опроса через полчаса пробуем вернуться сами. Письмо — только
// если за сутки пришлось отступать трижды: тогда это уже не случайность.
let _hookErrs = [];         // моменты разных ошибок доставки после включения
let _fellBackAt = 0;        // когда ушли на опрос из-за ошибок
let _fallbacks = [];        // моменты отступлений за последние сутки
let _hookEnabling = false;  // идёт включение вебхука — опрос не должен его снимать
let _pendingSince = 0;      // с какого момента у Телеграма висят недоставленные сообщения
// Адрес, на который должен смотреть вебхук
function hookUrl() {
  // Телеграм до нашего сервера не достукивается напрямую (проверено 29.09.2026),
  // поэтому вебхук регистрируем на ретранслятор: он примет и перешлёт нам.
  // ESIM_TG_HOOK_VIA_RELAY=0 вернёт прямой адрес, если блокировка снимется.
  const viaRelay = String(process.env.ESIM_TG_HOOK_VIA_RELAY || "1") !== "0" && !!relay();
  return viaRelay ? relay() + "/hook" + webhookPath().replace("/tg/esim", "") : HOOK_BASE + webhookPath();
}
// Ставит вебхук и проверяет, что Телеграм его принял. 16.10.2026: tg() при сбое
// не бросает ошибку, а возвращает null — и бот считал вебхук включённым, хотя
// ретранслятор команду не донёс: опрос стоял, вебхука не было, сообщения ждали
// у Телеграма до следующей проверки. Теперь — до трёх попыток со сверкой адреса.
async function setHookChecked(url) {
  for (let i = 1; i <= 3; i++) {
    const ok = await tg("setWebhook", {
      url, secret_token: hookSecret(), drop_pending_updates: false,
      max_connections: 20, allowed_updates: ["message", "callback_query", "my_chat_member"],
    }, { quiet: true });
    const info = ok ? await tg("getWebhookInfo", {}, { quiet: true }) : null;
    if (info && String(info.url || "") === url) return true;
    await sleep(3000 * i);
  }
  return false;
}
async function enableWebhook() {
  const url = hookUrl();
  // 16.10.2026: опрос останавливаем ДО setWebhook. Телеграм обрывает висящий
  // getUpdates ошибкой 409 раньше, чем отвечает на setWebhook, и старый цикл
  // успевал «починить конфликт» — снять только что включённый вебхук. Сторож
  // видел пустой адрес, считал это сбоем, и за сутки набегало три «сбоя».
  _pollGen++;
  _polling = false;
  _hookEnabling = true;
  try {
    if (!(await setHookChecked(url))) throw new Error((_lastErr && _lastErr.desc) || "Телеграм не подтвердил адрес");
    _hookOn = true;
    _hookSince = Date.now();
    _hookErrs = [];
    _fellBackAt = 0;
    _hookEnabling = false;
    console.log("tgbot: включён вебхук " + url.replace(/\/tg\/esim\/.*/, "/tg/esim/…"));
  } catch (e) {
    console.error("tgbot: вебхук не включился (" + e.message + "), остаёмся на опросе");
    _hookOn = false;
    _hookEnabling = false;
    _fellBackAt = Date.now();
    pollLoop();
  }
}
// Телеграм не доставляет вебхуки — молча возвращаемся на опрос, клиент этого не заметит
async function webhookWatch() {
  if (!_hookOn || tgMode() === "poll") return;
  let info = null;
  try { info = await tg("getWebhookInfo", {}, { quiet: true }); } catch (_) { return; }
  if (!info) return;
  const want = hookUrl();
  let badUrl = String(info.url || "") !== want;
  // Самопочинка: вебхук пропал или смотрит не туда — ставим заново. Сообщения
  // за это время ждут у Телеграма и придут сразу после установки.
  if (badUrl && (await setHookChecked(want))) {
    console.log("tgbot: вебхук пропал (" + (info.url ? "чужой адрес" : "пустой адрес") + "), поставлен заново");
    _hookSince = Date.now();
    return;
  }
  const lastErr = Number(info.last_error_date || 0) * 1000;
  // ошибка до включения нас не касается: она осталась от прошлой попытки
  const freshErr = lastErr && lastErr > _hookSince && Date.now() - lastErr < 15 * 60 * 1000;
  if (freshErr && _hookErrs.indexOf(lastErr) < 0) _hookErrs.push(lastErr);
  _hookErrs = _hookErrs.filter((t) => Date.now() - t < 30 * 60 * 1000);
  const pending = Number(info.pending_update_count || 0);
  if (pending > 0) { if (!_pendingSince) _pendingSince = Date.now(); } else _pendingSince = 0;
  const stuck = pending > 30;
  // 16.10.2026: разовые «Read timeout» Телеграм сам передоставляет — очередь при
  // этом пустая, и уходить на опрос незачем.
  // 18.10.2026: но если сообщения при этом висят, клиент ждёт: Телеграм повторяет
  // доставку с растущей паузой, и Андрей ждал ответа 5 минут (ретранслятор не
  // достукивался до сервера). Теперь проверка раз в 30 с, и на опрос уходим, как
  // только сообщения висят дольше ~25 с или по свежей ошибке доставки есть очередь.
  const stalled = pending > 0 && ((freshErr && Date.now() - lastErr < 3 * 60 * 1000) ||
    (_pendingSince && Date.now() - _pendingSince >= 25 * 1000));
  if (!badUrl && !stuck && !stalled && !(_hookErrs.length >= 2 && pending > 0)) return;
  _pendingSince = 0;
  console.error("tgbot: вебхук не работает (" + (info.last_error_message || (badUrl ? "чужой адрес" : "очередь " + info.pending_update_count)) + "), возвращаюсь на опрос");
  _hookOn = false;
  _fellBackAt = Date.now();
  _fallbacks = _fallbacks.filter((t) => Date.now() - t < 24 * 3600 * 1000).concat(Date.now());
  try { await tg("deleteWebhook", { drop_pending_updates: false }); } catch (_) {}
  if (!_polling) pollLoop();
  if (_fallbacks.length !== 6) return;   // письмо одно, на шестом отступлении за сутки (бот чинится сам)
  try {
    require("./mail.js").sendMail({ to: ALERT_TO, subject: "VOYO eSIM: вебхук бота за сутки сбоил 6 раз",
      text: "Телеграм не может доставлять сообщения боту через ретранслятор: " + (info.last_error_message || "нет деталей") +
        ".\nБот работает через опрос, клиенты ничего не замечают, каждые полчаса он пробует вернуться на вебхук.\n" +
        "Пока он на опросе, растёт расход на Deno Deploy." }).catch(() => {});
  } catch (_) {}
}
// С опроса через полчаса пробуем вернуться на вебхук: разовый сбой прошёл —
// бот снова тратит меньше на Deno Deploy. Не вышло — webhookWatch вернёт опрос.
function webhookRetry() {
  if (_hookOn || !_fellBackAt || tgMode() === "poll") return;
  if (Date.now() - _fellBackAt < 30 * 60 * 1000) return;
  console.log("tgbot: пробую вернуться на вебхук");
  enableWebhook().catch(() => {});
}

// ─────────────────────────── подключение ───────────────────────────
// ── Напоминание о выбранном и не оплаченном пакете (16.11.2026, Андрей) ──
// Человек открыл карточку пакета и 20 минут ничего не делал (было час, Андрей 16.11: «20 минут»), а оплаты из этого чата нет — одно
// сообщение с кнопкой «Оформить» (та же карточка со свежей ценой). Не чаще раза в неделю на чат,
// ночью (22–9 МСК) не пишем — утром, если выбор был не раньше чем за 16 часов.
// Задержка — ESIM_TG_NUDGE_MIN (минуты, по умолчанию 20), выключить — ESIM_TG_NUDGE=0.
const NUDGE_MS = Number(process.env.ESIM_TG_NUDGE_MIN || 20) * 60000;
let _nudgeBusy = false;
async function nudgeTick() {
  if (_nudgeBusy || process.env.ESIM_TG_NUDGE === "0") return;
  const mskH = (new Date().getUTCHours() + 3) % 24;
  if (mskH >= 22 || mskH < 9) return;
  _nudgeBusy = true;
  try {
    const now = Date.now();
    const all = readJson(STATE_FILE, {});
    const due = Object.keys(all).filter((k) => {
      const st = all[k];
      return st.productId && st.packAt && now - st.packAt >= NUDGE_MS && now - st.packAt < 16 * 3600e3 &&
        now - (st.ts || 0) >= NUDGE_MS &&                       // с тех пор ничего не делал
        !(st.nudgedAt && now - st.nudgedAt < 7 * 864e5);       // раз в неделю, не чаще
    });
    if (!due.length) return;
    const orders = readJson(path.join(DIR, "orders.json"), []);
    const c = await catalog();
    for (const chatId of due) {
      const st = all[chatId];
      // оплатил после выбора (этот или другой пакет) — молчим, только помечаем
      const paid = orders.some((o) => String(o.tgChatId || "") === chatId && o.paidAt && o.paidAt > st.packAt - 60000);
      const p = c.products.find((x) => x.id === st.productId);
      if (paid || !p) { setState(chatId, { nudgedAt: now, nudgeSkip: paid ? "paid" : "gone" }); continue; }
      let price = null;
      try { price = await priceFor(chatId, p); } catch (_) {}
      const sum = (price && (price.grandTotal || price.total)) || p.priceRub;
      const where = p.countries.length > 1 ? p.countries.length + " " + plural(p.countries.length, ["страна", "страны", "стран"]) : cname(p.countries[0]);
      const r = await send(chatId,
        "Вы выбирали eSIM: <b>" + esc(where) + " · " + gbOf(p) + "</b>, " + RU(p.days) + " дн., " + RU(sum) + " ₽.\n\n" +
        "Оформление за минуту, QR-код придёт сюда.",
        { reply_markup: { inline_keyboard: [
          [{ text: "Оформить за " + RU(sum) + " ₽", callback_data: "p:" + p.id }],
          [{ text: "Подобрать другой пакет", callback_data: "home" }],
          [{ text: "🛟 Поддержка", callback_data: "support" }],
        ] } }).catch(() => null);
      setState(chatId, { nudgedAt: now, nudgedPack: p.id });
      console.log("tgbot: напоминание о пакете", p.id, "чат", chatId, r && r.ok !== false ? "отправлено" : "не ушло");
      await new Promise((res) => setTimeout(res, 300));
    }
  } catch (e) { console.error("tgbot nudge:", e.message); }
  finally { _nudgeBusy = false; }
}

function mount(app, opts) {
  if (!ready()) { console.log("tgbot: ESIM_TG_TOKEN не задан, бот выключен"); return { onIssued: () => {} }; }
  setInterval(() => { nudgeTick(); }, 5 * 60 * 1000);
  const hook = webhookPath();

  // Вебхук оставлен на случай, если однажды до нас начнут доходить запросы
  app.post(hook, require("express").json({ limit: "1mb" }), async (req, res) => {
    // Телеграм присылает наш секрет заголовком: чужой запрос дальше не пустим
    const sent = String(req.headers["x-telegram-bot-api-secret-token"] || "");
    if (sent && sent !== hookSecret()) return res.status(403).json({ ok: false });
    res.json({ ok: true });
    _lastHookAt = Date.now();
    _lastOkAt = Date.now();
    await handleUpdate(req.body || {});
  });

  setTimeout(async () => {
    if (tgMode() === "poll") {
      await tg("deleteWebhook", { drop_pending_updates: false });
      pollLoop();
      return;
    }
    await enableWebhook();
  }, 4000);

  // Сторож: зависший опрос перезапускает, долгое молчание сообщает письмом
  setInterval(watchdogTick, 60 * 1000);
  // Сторож вебхука: если Телеграм не может до нас достучаться, возвращаемся на опрос
  // раз в 30 с: застрявшие сообщения = клиент ждёт; проверки не накладываются друг на друга
  let watchBusy = false;
  setInterval(() => {
    if (watchBusy) return;
    watchBusy = true;
    webhookWatch().catch(() => {}).finally(() => { watchBusy = false; });
  }, 30 * 1000);
  setInterval(webhookRetry, 10 * 60 * 1000);
  setTimeout(() => { webhookWatch().catch(() => {}); }, 3 * 60 * 1000);

  // Состояние бота для проверки руками: /esim/api/tg/health?adm=КОД
  app.get("/esim/api/tg/health", (req, res) => {
    if (String(req.query.adm || "") !== String(process.env.ESIM_ADMIN_CODE || "280992")) return res.status(403).json({ success: false });
    const s = botStatus();
    res.json(Object.assign({ success: true, ok: !s.downSince && !!s.lastOkAt }, s));
  });

  console.log("tgbot: бот подключён" + (RELAY ? " (наружу через ретранслятор)" : " (напрямую)"));
  return { onIssued, notifyUsage, status: botStatus };
}

module.exports = { mount, onIssued, notifyUsage, ready };
