// ─────────────────────────────────────────────────────────────────────────
// VOYO eSIM (/esim) — продажа туристических eSIM под брендом VOYO.
// Создан 02.09.2026 по решению Андрея (handoff «eSIM MobiMatter»).
//
// Архитектура: поставщик спрятан за интерфейсом (сейчас MobiMatter, на
// объёме планируется eSIM Go/Maya — витрина при смене не переделывается).
// Интерфейс поставщика: fetchProducts() / createOrder() / getBalance().
//
// Режимы:
//  • БЕЗ ключей API (env MOBIMATTER_MERCHANT_ID + MOBIMATTER_API_KEY не
//    заданы) — работает ДЕМО-каталог: реальные закупочные цены, снятые
//    вручную с partner.mobimatter.com 02.09.2026. Витрина полностью живая,
//    покупка отвечает «оплата подключается».
//  • С ключами — каталог тянется из API MobiMatter и кэшируется в
//    .esim/catalog.json (обновление раз в 6 ч и при рестарте).
//    ⚠ Эндпоинты заказа сверить с доками в портале при первом реальном
//    заказе — написаны по публичной документации v2.
//
// Цены: розница ₽ = закупка $ × курс ЦБ USD × наценка, округление вверх до …90
// (990/1490/2190…), минимум ESIM_MIN_RUB.
// Наценка УБЫВАЮЩАЯ по ступеням закупки (12.09.2026): плоские ×2,5 делали
// дорогие направления непродаваемыми — на Мальдивах те же проценты давали
// +2500 ₽ вместо +350 ₽ на Турции. Ступени задаются ESIM_MARKUP_TIERS.
// ОТКАТ к прежней схеме: ESIM_MARKUP_TIERS=*:2.5 в .env + pm2 restart voyo.
// Закупка и маржа клиенту НЕ отдаются; на тестовой странице видны только
// с ?adm=<ESIM_ADMIN_CODE>.
//
// env: MOBIMATTER_MERCHANT_ID, MOBIMATTER_API_KEY — ключи из портала;
// ESIM_MARKUP_TIERS (дефолт «3:2.5,15:2.45,22:2.04,40:1.93,*:1.85»),
// ESIM_MARKUP (2.5 — запасной множитель, если ступени не разобрались),
// ESIM_MIN_RUB (590), ESIM_USD_FALLBACK (90),
// ESIM_ADMIN_CODE (дефолт 280992 — превью-код Андрея).
// ─────────────────────────────────────────────────────────────────────────
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const axios = require("axios");
const express = require("express"); // нужен для express.json() на ручке бота
const tbank = require("./tbank"); // Т-Касса: приём оплат (банк за интерфейсом, как и поставщик eSIM)
const blog = require("./esimblog");      // блогеры: бесплатный интернет за сторис
const support = require("./esimchat");   // чат и обращения: очередь писем и ответы с почты      // блогеры: бесплатный интернет за сторис
const doctor = require("./esimdoctor.js");   // разбор проблемы клиента головой, а не шаблоном
const agent = require("./esimagent.js");     // 16.12.2026: робот второй линии решает обращения сам, людей зовёт в критических случаях
const partner = require("./esimpartner.js");   // партнёрские коды: процент турагентству
const adsource = require("./adsource"); // откуда пришёл покупатель: метки Google Ads, utm и т.п.

const BASE_URL = process.env.ESIM_BASE_URL || "https://voyotravel.ru";
// Витрина открыта ещё на esim.voyotravel.ru, voyomobile.ru и voyomobile.com. Возврат из
// банка и ссылка входа в кабинет ведут туда же, где человек покупал: кука кабинета у
// каждого домена своя, и с чужого домена он оказался бы не вошедшим. Список доменов
// общий с server.js (ESIM_SITE_HOSTS).
const ESIM_HOSTS = {
  "esim.voyotravel.ru": "https://esim.voyotravel.ru",
  "voyomobile.ru": "https://voyomobile.ru",
  "voyomobile.com": "https://voyomobile.com",
  // витрина VSC mobile внутри сайта визового центра: visa-sc.ru/esim (nginx ведёт сюда только /esim*, 16.11.2026)
  "visa-sc.ru": "https://visa-sc.ru",
  "visa-gum.ru": "https://visa-gum.ru",
};
function baseFor(req) {
  return ESIM_HOSTS[String((req && req.hostname) || "").toLowerCase()] || BASE_URL;
}
const DIR = path.join(__dirname, ".esim");
// Почта Андрея для своих проверок и образцов писем: из .env (ESIM_OWNER_EMAIL), не в коде (16.11.2026)
const OWNER_EMAIL = String(process.env.ESIM_OWNER_EMAIL || "").trim().toLowerCase();
const CATALOG_FILE = path.join(DIR, "catalog.json");
const ORDERS_FILE = path.join(DIR, "orders.json");
const CUSTOMERS_FILE = path.join(DIR, "customers.json"); // баланс и реф-коды клиентов
const PROMOS_FILE = path.join(DIR, "promos.json");       // промокоды
const NOTIFY_FILE = path.join(DIR, "notify.json");       // какие напоминания уже отправлены
const WORKS_FILE = path.join(DIR, "works-rates.json");   // ответы на письмо «Интернет работает? 1–5» (16.12.2026)
const LKBIND_FILE = path.join(DIR, "lkbind.json");       // телефон в ЛК → почты, на которые куплены eSIM
const TGWELCOME_FILE = path.join(DIR, "tgwelcome.json"); // каким чатам уже дарили приветственные баллы

// Напоминания о продлении: чем ближе конец пакета, тем выше шанс, что клиент
// докупит — но письмо каждого типа шлём ровно один раз на eSIM.
const NOTIFY_DAYS_BEFORE = Number(process.env.ESIM_NOTIFY_DAYS || 2);   // за сколько дней до конца срока
const NOTIFY_LOW_SHARE = Number(process.env.ESIM_NOTIFY_LOW || 0.2);    // остаток трафика ниже 20%
const NOTIFY_EVERY_MS = Number(process.env.ESIM_NOTIFY_EVERY_H || 2) * 3600 * 1000;   // было 4 ч, с 12.10.2026 — 2 ч ради «нет интернета»
// Приглашение друзей: письмо (или сообщение в бот) через сутки после первой
// оплаты — человек уже попользовался eSIM и знает, что она работает.
// Одному клиенту отправляем один раз, отметки в .esim/refinvite.json.
const REFINVITE_FILE = path.join(DIR, "refinvite.json");
const REFINVITE_AFTER_MS = Number(process.env.ESIM_REFINVITE_H || 24) * 3600 * 1000;
const REF_SITE = process.env.ESIM_REF_SITE || "https://voyomobile.ru";

// Скидки: промокод и реферальная программа дают фиксированную сумму в рублях.
// К оплате всегда остаётся не меньше MIN_PAY_RUB — иначе банку нечего проводить,
// а нам нечем подтвердить покупку и выбить чек.
const REF_BONUS_RUB = Number(process.env.ESIM_REF_BONUS || 100);
const TG_WELCOME_RUB = Number(process.env.ESIM_TG_WELCOME || 100);   // подарок новичку в боте   // другу и пригласившему
const MIN_PAY_RUB = Number(process.env.ESIM_MIN_PAY || 100);
// Замена профиля (новый QR вместо скачанного не на тот телефон) стоит нам ещё
// одну закупку: отзыв у eSIM Access денег не возвращает. До этого порога клиент
// меняет сам кнопкой, дороже — с подтверждения оператора (24.09.2026).
const REISSUE_MAX_USD = Number(process.env.ESIM_REISSUE_MAX_USD || 5);
// Несколько eSIM в одном платеже (18.09.2026): первая — по обычной цене (с
// промокодом, бонусами), каждая следующая — со скидкой EXTRA_PCT от цены
// пакета, но не ниже того же пола по себестоимости, что и у промокодов.
const EXTRA_PCT = Number(process.env.ESIM_EXTRA_PCT || 10);
const MAX_QTY = Number(process.env.ESIM_MAX_QTY || 12);
// Скидка на вторую и следующие eSIM действует и на самых дешёвых пакетах (59 ₽ →
// 53 ₽): порог в 100 ₽ здесь не нужен, он для промокодов (Андрей, 18.09.2026).
// Остаётся только пол по себестоимости — в минус не продаём.
function extraUnitPrice(listPrice, costRub) {
  const floorRub = Math.min(listPrice, Math.max(1, Math.ceil((Number(costRub) || 0) * DISCOUNT_FLOOR_K)));
  return Math.max(floorRub, Math.round(listPrice * (1 - EXTRA_PCT / 100)));
}
// Цена второй и следующих eSIM в заказе. Правило Андрея 18.09.2026:
//  • покупка с процентным промокодом (−10 %, −20 %…) — дополнительной скидки нет,
//    промокод просто действует на все eSIM заказа (та же цена, что у первой);
//  • иначе (без кода, код в рублях, реферал, баллы) — первая по своей цене,
//    каждая следующая −EXTRA_PCT % от обычной цены, не ниже пола.
function extrasFor(calc, listPrice, costRub) {
  if (calc && (calc.discountKind === "cost" || (calc.discountKind === "promo" && calc.promoPct > 0))) {
    return { unit: calc.total, mode: "promo", pct: calc.promoPct || 0 };
  }
  return { unit: extraUnitPrice(listPrice, costRub), mode: "extra", pct: EXTRA_PCT };
}
function qtyOf(b) { return Math.max(1, Math.min(MAX_QTY, Math.floor(Number(b && b.qty) || 1))); }
// Бонусами можно закрыть не больше половины стоимости пакета — остальное деньгами
const MAX_BONUS_SHARE = Number(process.env.ESIM_MAX_BONUS_SHARE || 0.5);
// Запас над себестоимостью, ниже которого не пускаем скидки и баллы
const DISCOUNT_FLOOR_K = Number(process.env.ESIM_DISCOUNT_FLOOR || 1.08);

const MARKUP = Number(process.env.ESIM_MARKUP || 2.5);
// Ступени наценки: «порог закупки в $ : множитель», последняя со звёздочкой —
// всё, что дороже. Разбирается из строки, чтобы менять без выкатки кода.
const MARKUP_TIERS = (function () {
  const raw = String(process.env.ESIM_MARKUP_TIERS || "3:2.5,15:2.45,22:2.04,40:1.93,*:1.85");
  const tiers = [];
  for (const part of raw.split(",")) {
    const [lim, mul] = part.split(":");
    const m = Number(mul);
    if (!m || m <= 0) continue;
    tiers.push({ upTo: String(lim).trim() === "*" ? Infinity : Number(lim), mul: m });
  }
  tiers.sort((a, b) => a.upTo - b.upTo);
  return tiers.length ? tiers : [{ upTo: Infinity, mul: MARKUP }];
})();
function markupFor(costUsd) {
  const u = Number(costUsd) || 0;
  for (const t of MARKUP_TIERS) if (u <= t.upTo) return t.mul;
  return MARKUP;
}
// Человекочитаемые ступени для админки и сторожа
function markupLabel() {
  return MARKUP_TIERS.map((t) => (t.upTo === Infinity ? ">" + "$" : "≤$" + t.upTo) + " ×" + t.mul).join(", ");
}
const MIN_RUB = Number(process.env.ESIM_MIN_RUB || 590);
// Цена за гигабайт на карточке: так делают Yotti и Telwel, и у нас она лучше.
// Выключить: ESIM_PER_GB=0 в .env и pm2 restart voyo.
const SHOW_PER_GB = String(process.env.ESIM_PER_GB || "1") !== "0";
const USD_FALLBACK = Number(process.env.ESIM_USD_FALLBACK || 90);
const ADMIN_CODE = String(process.env.ESIM_ADMIN_CODE || "280992");
const CATALOG_TTL_MS = 6 * 60 * 60 * 1000;

function ensureDir() { try { fs.mkdirSync(DIR, { recursive: true }); } catch (_) {} }
function readJson(f, dflt) { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (_) { return dflt; } }
function writeJson(f, d) { ensureDir(); try { fs.writeFileSync(f, JSON.stringify(d, null, 1), "utf8"); } catch (e) { console.error("esim write:", e.message); } }

// ── округление розницы: вверх до ближайших …90 ──
// Свой промокод «по себестоимости»: закупка у поставщика по курсу ЦБ плюс запас
// на разницу курса конвертации и комиссия эквайринга — чтобы такая продажа
// выходила в ноль, а не в минус.
const FX_SPREAD = Number(process.env.ESIM_FX_SPREAD || 0.05);   // 5% на конвертацию
const ACQ_FEE = Number(process.env.ESIM_ACQ_FEE || 0.015);      // 1,5% эквайринг
function toCostRub(costUsd, usdRate) {
  return Math.ceil(Number(costUsd) * usdRate * (1 + FX_SPREAD) * (1 + ACQ_FEE));
}

function toRetailRub(costUsd, usdRate, minRub) {
  const raw = costUsd * usdRate * markupFor(costUsd);
  const rounded = Math.ceil((raw + 10) / 100) * 100 - 10; // 1462→1490, 930→990
  return Math.max(minRub == null ? MIN_RUB : minRub, rounded);
}

// ── Рекомендации для eSIM на Китай (14.09.2026) ──
// Любая eSIM в Китае выпускает трафик за границей, поэтому сеть бывает
// нестабильной, а российские сайты медленные. Появилось после жалобы клиента:
// сеть пропадала до авиарежима, CRM на ноутбуке еле грузились. Шаги ниже
// уходят в письмо о выдаче и открываются кнопкой на странице «Моя eSIM»
// (там свой текст в public/esim-my.html, держать одинаковым). Только Китай:
// пакеты, в названии которых есть China.
const CHINA_TIPS = [
  "Настройки → Сотовая связь → линия eSIM → «Выбор сети»: выключите «Автоматически» и выберите China Mobile. Если связь слабая, попробуйте China Unicom.",
  "Там же «Голос и данные» → LTE вместо 5G.",
  "Раздаёте интернет на компьютер: «Режим модема» → включите «Максимальная совместимость».",
  "Не включайте VPN: мессенджеры и Google работают и без него, а с ним всё медленнее.",
];
const CHINA_TIPS_NOTE = "Российские сайты в Китае открываются медленнее, чем дома. Это нормально для любой eSIM.";
const CHINA_TIPS_TEXT = "Если интернет в Китае тормозит или пропадает:\n" +
  CHINA_TIPS.map((t, i) => (i + 1) + ". " + t).join("\n") + "\n" + CHINA_TIPS_NOTE + "\n";
function isChinaLabel(label) { return /china/i.test(String(label || "")); }
function chinaTipsHtml() {
  return '<div style="background:#f4f9fd;border:1px solid #ddedf7;border-radius:12px;padding:12px 16px;margin:0 0 14px">' +
    '<p style="font-size:14px;font-weight:700;margin:0 0 6px;color:#16202e">Если интернет в Китае тормозит или пропадает</p>' +
    '<ol style="margin:0 0 8px;padding-left:18px;font-size:13.5px;line-height:1.55;color:#3a4356">' +
    CHINA_TIPS.map((t) => '<li style="margin:0 0 4px">' + t + "</li>").join("") + "</ol>" +
    '<p style="font-size:12.5px;line-height:1.5;color:#8b93a5;margin:0">' + CHINA_TIPS_NOTE + "</p></div>";
}

// Пакеты на Китай, которые советуем для работы с российскими сервисами
// (Битрикс, amoCRM и т.п.): сеть NextLink с выходом в интернет через Сингапур.
// Решение Андрея 15.09.2026 после жалобы клиента на медленные CRM через
// гонконгский выход. На витрине и в боте такие пакеты помечены зелёной сноской.
function isRuServicesPick(p) {
  return p && p.operator === "NextLink" && /singapore/i.test(p.ipBreakout || "") &&
    (p.countries || []).indexOf("CN") >= 0;
}

// Подпись под карточкой пакета (зелёная строка на витрине и в боте). Нужна там,
// где рядом стоят два внешне одинаковых пакета и клиент не видит разницы:
// у TSim на Китай это (T+C) и (Premium). Текст короткий — карточка узкая.
function packNote(p) {
  if (!p) return "";
  const t = String(p.title || "");
  const cn = (p.countries || []).indexOf("CN") >= 0;
  if (cn && /\(T\+C\)/i.test(t)) return "Работают ChatGPT и TikTok без VPN";
  if (cn && /premium/i.test(t) && p.src === "tsim") return "Сеть China Mobile, лучшее покрытие";
  if (isRuServicesPick(p)) return "Рекомендуем для Битрикс, amoCRM и др. российских сервисов в Китае";
  return "";
}

// ═══════════════ ПОСТАВЩИК: MobiMatter ═══════════════
const MM_BASE = "https://api.mobimatter.com/mobimatter/api/v2";
function mmHeaders() {
  return { "api-key": process.env.MOBIMATTER_API_KEY, merchantId: process.env.MOBIMATTER_MERCHANT_ID };
}
const mobimatter = {
  name: "mobimatter",
  ready() { return Boolean(process.env.MOBIMATTER_API_KEY && process.env.MOBIMATTER_MERCHANT_ID); },
  // Каталог → нормализованный формат витрины (одинаковый для любого поставщика).
  // Структура сверена с живым API 02.09.2026: PLAN_VALIDITY — в ЧАСАХ (720=30 дн).
  // Продаём esim_realtime (мгновенная выдача QR); esim_addon — ТОПАПЫ, идут
  // отдельным списком: топап совместим с eSIM, если у их продуктов одинаковый
  // productFamilyId (правило из доков). esim_delayed/replacement не берём.
  async fetchProducts() {
    const r = await axios.get(MM_BASE + "/products", { headers: mmHeaders(), timeout: 60000 });
    const list = (r.data && (r.data.result || r.data)) || [];
    const products = [], addons = [];
    for (const p of list) {
      if (p.productCategory !== "esim_realtime" && p.productCategory !== "esim_addon") continue;
      const det = {};
      (p.productDetails || []).forEach((d) => { det[String(d.name || "").trim()] = d.value; });
      const rawData = parseFloat(det.PLAN_DATA_LIMIT || "") || null;
      const unit = String(det.PLAN_DATA_UNIT || "GB").toUpperCase();
      const hours = parseInt(det.PLAN_VALIDITY || "", 10) || 0;
      const cost = Number(p.wholesalePrice || 0);
      if (!cost) continue;
      const item = {
        id: String(p.productId || p.uniqueId),
        familyId: String(p.productFamilyId || ""),
        title: det.PLAN_TITLE || "",
        operator: p.providerName || "",
        countries: p.countries || [],
        dataGb: unit === "MB" && rawData ? Math.round((rawData / 1024) * 10) / 10 : rawData,
        unlimited: det.UNLIMITED === "1",
        days: hours ? Math.round(hours / 24) : null,
        costUsd: cost,
        retailUsd: Number(p.retailPrice || 0) || null,
        fiveG: det.FIVEG === "1",
        hotspot: det.HOTSPOT === "1",
        topup: det.TOPUP === "1",
        // где трафик выходит в интернет: Hong Kong, Singapore и т.д. (нужно для подсказки ниже)
        ipBreakout: String(det.IP_BREAKOUT || "").trim(),
      };
      (p.productCategory === "esim_addon" ? addons : products).push(item);
    }
    return { products, addons };
  },
  // Заказ — два шага, ОБКАТАНО на тест-продукте 02.09.2026 (AKGR-23460525):
  //  1) POST /order {productId, productCategory} → orderId (холд на кошельке);
  //  2) PUT /order/complete {orderId} → orderState=Completed + lineItemDetails
  //     с ICCID, LPA-строкой, кодом активации, APN и ГОТОВЫМ QR (data:image/png).
  // Возвращаем нормализованный объект — витрине всё равно, кто поставщик.
  async createOrder(productId) { return this._order({ productId, productCategory: "esim_realtime" }); },
  // Топап (продление) существующей eSIM: та же пара create→complete, но категория
  // esim_addon + addOnOrderIdentifier = ИСХОДНЫЙ заказ esim_realtime (из доков).
  async createTopup(productId, parentOrderId) {
    return this._order({ productId, productCategory: "esim_addon", addOnOrderIdentifier: parentOrderId });
  },
  async _order(body) {
    const c = await axios.post(MM_BASE + "/order", body, { headers: mmHeaders(), timeout: 60000 });
    const orderId = c.data && c.data.result && c.data.result.orderId;
    if (!orderId) throw new Error("MobiMatter: заказ не создан");
    const d = await axios.put(MM_BASE + "/order/complete", { orderId }, { headers: mmHeaders(), timeout: 120000 });
    const resErr = !d.data || !d.data.result || d.data.result.orderState !== "Completed";
    if (resErr) throw new Error("MobiMatter: заказ " + orderId + " не завершился: " + JSON.stringify(d.data).slice(0, 200));
    const li = d.data.result.orderLineItem || {};
    const det = {};
    (li.lineItemDetails || []).forEach((x) => { det[x.name] = x.value; });
    return {
      orderId, state: d.data.result.orderState, title: li.title || "",
      costUsd: Number(li.wholesalePrice || 0),
      iccid: det.ICCID || null, lpa: det.LOCAL_PROFILE_ASSISTANT || null,
      activationCode: det.ACTIVATION_CODE || null, smdp: det.SMDP_ADDRESS || null,
      apn: det.ACCESS_POINT_NAME || null, qrDataUrl: det.QR_CODE || null,
    };
  },
  async getOrder(orderId) {
    const r = await axios.get(MM_BASE + "/order/" + encodeURIComponent(orderId), { headers: mmHeaders(), timeout: 30000 });
    return r.data && (r.data.result || r.data);
  },
  // Остаток трафика по купленной eSIM — для «моя eSIM» в ЛК (сверено 02.09.2026
  // на тест-заказе): GET /provider/info/{orderId} → esim.installationStatus +
  // packages[{totalAllowanceMb, usedMb, activationDate, expirationDate}]
  async getUsage(orderId) {
    const r = await axios.get(MM_BASE + "/provider/info/" + encodeURIComponent(orderId), { headers: mmHeaders(), timeout: 30000 });
    const d = (r.data && (r.data.result || r.data)) || {};
    const es = d.esim || {};
    return {
      installed: es.installationStatus === "INSTALLED",
      eid: es.eid || es.EID || null,
      status: es.status || null, iccid: es.iccid || null, suspended: !!es.isSuspended,
      packages: (d.packages || []).map((p) => ({
        name: p.name, totalMb: Number(p.totalAllowanceMb || 0), usedMb: Number(p.usedMb || 0),
        remainingMb: Math.max(0, Number(p.totalAllowanceMb || 0) - Number(p.usedMb || 0)),
        activatedAt: p.activationDate || null, expiresAt: p.expirationDate || null,
      })),
    };
  },
  // Возврат за нетронутый заказ: PUT /order/refund → «Order refunded», статус
  // PendingRefund, деньги на кошелёк через сутки-двое (не каждый оператор даёт,
  // Airalo отказывает). Проверено: AKGR-23490304, AKGR-24342566.
  async refund(orderId) {
    const r = await axios.put(MM_BASE + "/order/refund", { orderId: String(orderId) },
      { headers: Object.assign({ "Content-Type": "application/json" }, mmHeaders()), timeout: 60000, validateStatus: () => true });
    const ok = r.status === 200 && /refund/i.test(JSON.stringify(r.data || ""));
    if (!ok) { const e = new Error("MobiMatter refund: " + JSON.stringify(r.data || r.status).slice(0, 160)); throw e; }
    return true;
  },
  async getBalance() {
    // сверено 02.09.2026: GET /merchant/balance → { result: { balance: 250 } }
    const r = await axios.get(MM_BASE + "/merchant/balance", { headers: mmHeaders(), timeout: 15000 });
    return r.data && (r.data.result || r.data);
  },
};
const provider = mobimatter; // основной поставщик: каталог, топапы, служебные ручки

// ═══════════════ ПОСТАВЩИК №2: TSim Tech напрямую (15.09.2026) ═══════════════
// Пакеты TSim лежат в той же витрине, клиент поставщика не видит. Незаметная
// метка: id пакета начинается с «ts_», номер заказа с «TS-», в заказе src:"tsim".
// Выключить все пакеты TSim разом: ESIM_TSIM=0 в .env и pm2 restart voyo.
// Такие же пакеты MobiMatter, спрятанные как дубли, вернутся на витрину сами.
// API сверен 15.09.2026: подпись HMAC-SHA256(account+nonce+timestamp), тело JSON,
// ответ {code:1,msg,result}; запросы пускают только с IP боевого сервера.
const TSIM_BASE = "https://api.tsimtech.com";
const TSIM_CATALOG_FILE = path.join(DIR, "catalog-tsim.json");
const TSIM_WATCH_FILE = path.join(DIR, "tsimwatch.json");
// Баланса в API нет, поэтому считаем сами: сколько всего внесено (тест $100,
// дальше депозиты) минус закупка по выданным заказам. Когда остаётся меньше
// резерва, пакеты TSim прячутся с витрины, а на почту уходит письмо.
const TSIM_CREDIT_USD = Number(process.env.ESIM_TSIM_CREDIT_USD || 100);
const TSIM_RESERVE_USD = Number(process.env.ESIM_TSIM_RESERVE_USD || 10);
// Нижняя цена для TSim своя: у них есть суточные пакеты и 1 ГБ за $0,5–1,
// и общий пол 590 ₽ съел бы весь смысл дешёвого входа. Наценка та же.
const TSIM_MIN_RUB = Number(process.env.ESIM_TSIM_MIN_RUB || 190);
function isTsimId(id) { return /^(ts_|TS-)/.test(String(id || "")); }

// ── Своё ценообразование для пакетов TSim (16.09.2026, просьба Андрея) ──
// У MobiMatter всё остаётся как было. Здесь: себестоимость = закупка × курс ЦБ
// + 5% на конвертацию + 11% налога. Наценка убывает с объёмом: ×1,8 на самых
// маленьких пакетах и ×1,4 на самых больших, цена округляется вверх до …9.
// Дальше лестница внутри страны: каждый следующий по объёму пакет ДЕШЕВЛЕ за
// гигабайт, а прибыль в рублях не меньше, чем у предыдущего (деньги важнее,
// если условия спорят). Откат к прежней схеме: ESIM_TSIM_PRICING=tiers в .env
// (тогда работает общая ступенчатая наценка и пол ESIM_TSIM_MIN_RUB), снимок
// прежних цен лежит в .esim/tsim-prices-before-ladder.json.
const TSIM_PRICING = String(process.env.ESIM_TSIM_PRICING || "ladder");
const TSIM_TAX = Number(process.env.ESIM_TSIM_TAX || 0.11);
const TSIM_FX = Number(process.env.ESIM_TSIM_FX || 0.05);
const TSIM_MUL_HI = Number(process.env.ESIM_TSIM_MUL_HI || 1.8);   // маленький пакет
const TSIM_MUL_LO = Number(process.env.ESIM_TSIM_MUL_LO || 1.4);   // самый большой
const TSIM_GB_HI = Number(process.env.ESIM_TSIM_GB_HI || 1);       // до этого объёма держим ×1,8
const TSIM_GB_LO = Number(process.env.ESIM_TSIM_GB_LO || 50);      // с этого объёма ×1,4
function tsimCostRub(costUsd, rate) { return Math.ceil(Number(costUsd) * rate * (1 + TSIM_FX) * (1 + TSIM_TAX)); }
function up9(x) { return Math.ceil((x + 1) / 10) * 10 - 1; }       // 190 → 199
function down9(x) { return Math.floor((x + 1) / 10) * 10 - 1; }    // 205 → 199
function tsimMul(gb) {
  const g = Math.max(0.1, Number(gb) || 0.1);
  if (g <= TSIM_GB_HI) return TSIM_MUL_HI;
  if (g >= TSIM_GB_LO) return TSIM_MUL_LO;
  return TSIM_MUL_HI - (TSIM_MUL_HI - TSIM_MUL_LO) * (Math.log(g / TSIM_GB_HI) / Math.log(TSIM_GB_LO / TSIM_GB_HI));
}
// Сколько гигабайт человек получает за весь срок: у суточного пакета это объём в сутки × дни
function totalGb(p) { return (Number(p.dataGb) || 0) * (p.daily ? (Number(p.days) || 1) : 1); }
const _ladderCache = {};
function tsimPriceMap(rate) {
  const cat = loadTsimCatalog();
  return ladderMap("tsim", (cat && cat.products) || [], rate, (cat && cat.ts) || 0);
}
// Лестница цен для каталога одного поставщика (см. описание выше)
function ladderMap(who, products, rate, ts) {
  const key = rate + ":" + ts + ":" + products.length;
  if (_ladderCache[who] && _ladderCache[who].key === key) return _ladderCache[who].map;
  const map = new Map();
  const groups = new Map();
  products.forEach((p) => {
    // Суточные пакеты 500 МБ/сут и 1 ГБ/сут — разные линейки: внутри каждой
    // больше дней значит больше гигабайт и дешевле за гигабайт. Если смешать,
    // «7 дней по 500 МБ» окажется дороже за гигабайт, чем «3 дня по 1 ГБ».
    const g = (p.countries || []).slice().sort().join(",") + (p.daily ? "|сут" + p.dataGb : "|пакет");
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(p);
  });
  for (const list of groups.values()) {
    const all = list.map((p) => {
      const cost = tsimCostRub(p.costUsd, rate), gb = totalGb(p);
      return { p, gb, cost, price: Math.max(up9(cost * tsimMul(gb)), cost + 1) };
    }).sort((a, b) => a.gb - b.gb || a.price - b.price);
    // Лестницу строим по основным срокам. Короткие сроки (только для страниц
    // стран) в неё не входят: иначе каждый добавленный пакет поднимал бы цену
    // следующих ступеней, и большие пакеты дорожали бы на ровном месте.
    const items = all.filter((x) => !x.p.landOnly);
    const extra = all.filter((x) => x.p.landOnly);
    let prevPerGb = Infinity, prevMargin = 0, i = 0;
    while (i < items.length) {
      let j = i;
      while (j < items.length && items[j].gb === items[i].gb) j++;
      const tier = items.slice(i, j);
      const lead = tier[0];                       // самый дешёвый пакет этого объёма — он и держит лестницу
      let price = lead.price;
      if (prevPerGb !== Infinity) price = Math.min(price, down9(prevPerGb * lead.gb - 0.01));
      if (prevMargin > 0) price = Math.max(price, up9(lead.cost + prevMargin));
      price = Math.max(price, lead.cost + 1);
      tier.forEach((x) => { map.set(x.p.id, x === lead ? price : Math.max(x.price, price)); });
      prevPerGb = price / lead.gb;
      prevMargin = price - lead.cost;
      i = j;
    }
    // Короткий срок не может стоить меньше такого же объёма из лестницы
    extra.forEach((x) => {
      const same = items.filter((y) => y.gb === x.gb).map((y) => map.get(y.p.id) || 0);
      map.set(x.p.id, Math.max(x.price, same.length ? Math.min.apply(null, same) : 0, x.cost + 1));
    });
  }
  _ladderCache[who] = { key, map };
  return map;
}
function tsimOn() {
  return Boolean(process.env.TSIM_ACCOUNT && process.env.TSIM_SECRET) && String(process.env.ESIM_TSIM || "1") !== "0";
}
// ESIM_TSIM=adm — пакеты видны и продаются только по админ-коду (обкатка до
// депозита и полного прайса). 15.09.2026 Андрей: «не работает — на витрину не надо».
function tsimAdmOnly() { return String(process.env.ESIM_TSIM || "1") === "adm"; }
function tsimHeaders(json) {
  const nonce = crypto.randomBytes(8).toString("hex");
  const ts = String(Math.floor(Date.now() / 1000));
  const sign = crypto.createHmac("sha256", String(process.env.TSIM_SECRET || ""))
    .update(String(process.env.TSIM_ACCOUNT || "") + nonce + ts).digest("hex");
  const h = { "TSIM-ACCOUNT": process.env.TSIM_ACCOUNT, "TSIM-NONCE": nonce, "TSIM-TIMESTAMP": ts, "TSIM-SIGN": sign };
  if (json) h["Content-Type"] = "application/json";
  return h;
}
async function tsimCall(method, p, body) {
  const r = await axios({ method, url: TSIM_BASE + p, data: body ? JSON.stringify(body) : undefined,
    headers: tsimHeaders(!!body), timeout: 60000 });
  const d = r.data || {};
  if (Number(d.code) !== 1) {
    const e = new Error("TSim " + p.split("?")[0] + ": " + (d.msg || "ошибка"));
    e.tsimCode = d.code;
    throw e;
  }
  return d.result;
}
// Время у TSim — пекинское (UTC+8) строкой «2025-10-27 12:17:06»
function tsimTime(s) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/.exec(String(s || "").trim());
  return m ? new Date(m[1] + "T" + m[2] + "+08:00").toISOString() : null;
}
function lpaParts(lpa) {
  const m = /^LPA:1\$([^$]+)\$(.+)$/.exec(String(lpa || ""));
  return m ? { smdp: m[1], code: m[2] } : { smdp: null, code: null };
}
// QR рисуем сами из LPA-строки; если библиотека не загрузилась, берём картинку TSim
async function qrFromLpa(lpa, remoteUrl) {
  try { return await require("qrcode").toDataURL(lpa, { margin: 1, width: 480 }); } catch (_) {}
  if (!remoteUrl) return null;
  try {
    const r = await axios.get(remoteUrl, { responseType: "arraybuffer", timeout: 20000 });
    const ct = String(r.headers["content-type"] || "image/png").split(";")[0];
    return /^image\//.test(ct) ? "data:" + ct + ";base64," + Buffer.from(r.data).toString("base64") : null;
  } catch (_) { return null; }
}
// У TSim на каждую страну по 70–80 вариантов: 8 сроков на каждый объём и 11
// сроков у суточных. Чтобы витрина не превратилась в кашу, берём привычные
// сроки. Списки меняются в .env без выкатки кода.
// Обычные сроки в общем каталоге — 7, 15 и 30 дней, как было. Короткие 3, 5 и
// 10 дней добавлены 16.09.2026 только для рекламных страниц стран
// (voyomobile.ru/turkey и /china): там спрос на короткие поездки, а общий
// каталог от них разбухает. Оба списка меняются в .env.
const TSIM_DAYS = String(process.env.ESIM_TSIM_DAYS || "7,15,30").split(",").map(Number);
const TSIM_DAYS_LAND = String(process.env.ESIM_TSIM_DAYS_LAND || "3,5,10").split(",").map(Number).filter((d) => d);
const TSIM_DAILY_DAYS = String(process.env.ESIM_TSIM_DAILY_DAYS || "1,3,5,7,10,15").split(",").map(Number);
const TSIM_DAILY_MAX_MB = Number(process.env.ESIM_TSIM_DAILY_MAX_MB || 1024);
function tsimItem(p) {
  if (p.status != null && String(p.status) !== "1") return null;
  const isDaily = p.is_daily === true || String(p.is_daily) === "1";
  const days = Number(p.day) || 0;
  // У суточных пакетов data_allowance — трафик за ВЕСЬ срок (3 дня × 500 МБ = 1500),
  // а на витрине нужен объём в сутки. Сверено с прайсом 16.09.2026.
  const perDayMb = isDaily && days ? Math.round(Number(p.data_allowance) / days) : Number(p.data_allowance);
  const landOnly = !isDaily && TSIM_DAYS.indexOf(days) < 0 && TSIM_DAYS_LAND.indexOf(days) >= 0;
  if (isDaily ? (TSIM_DAILY_DAYS.indexOf(days) < 0 || perDayMb > TSIM_DAILY_MAX_MB)
              : (TSIM_DAYS.indexOf(days) < 0 && !landOnly)) return null;
  if (String(p.currency || "USD").toUpperCase() !== "USD") return null;
  // пакеты с датой активации «на заказ» требуют дату при покупке — не наш случай
  if (Number(p.scheduled_activation) === 1) return null;
  const cost = Number(p.price);
  const mb = perDayMb;   // суточный — за сутки, обычный — весь пакет
  const countries = (p.coverages || []).map((c) => String(c.country_code || "").toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
  if (!cost || !mb || mb <= 0 || !countries.length || !p.channel_dataplan_id) return null;
  const name = String(p.channel_dataplan_name || "");
  return {
    id: "ts_" + p.channel_dataplan_id, src: "tsim", familyId: "",
    title: name, operator: "TSimTech", countries,
    dataGb: Math.round((mb / 1024) * 10) / 10, unlimited: false,
    daily: isDaily,
    days: days || null, costUsd: cost, retailUsd: null,
    fiveG: /5g/i.test(name + " " + (p.spec_name || "")), hotspot: true,
    topup: Number(p.topup_support) === 1,
    landOnly,   // короткий срок: показываем только на страницах стран
    ipBreakout: /\(T\+C\)/i.test(name) ? "T+C" : "",
    dataMb: mb,
  };
}
function tsimSpentUsd() {
  return readJson(ORDERS_FILE, []).filter((o) => o.src === "tsim" && o.status === "done")
    .reduce((s, o) => s + (Number(o.costUsd) || 0), 0);
}
function tsimLeftUsd() { return Math.round((TSIM_CREDIT_USD - tsimSpentUsd()) * 100) / 100; }
// Каталоги поставщиков держим в памяти: цены считаются по каждому пакету, и
// чтение файла на 3000 позиций из каждого вызова растягивало ответ витрины до
// десятков секунд (поймано 16.09.2026). Перечитываем, только если файл изменился.
const _catCache = {};
function loadCatalogCached(file) {
  let mt = 0;
  try { mt = fs.statSync(file).mtimeMs; } catch (_) { return null; }
  const c = _catCache[file];
  if (c && c.mt === mt) return c.data;
  const data = readJson(file, null);
  _catCache[file] = { mt, data };
  return data;
}
function loadTsimCatalog() { return loadCatalogCached(TSIM_CATALOG_FILE); }

const tsim = {
  name: "tsim",
  ready: tsimOn,
  async fetchProducts() {
    const products = [];
    for (let page = 1; page <= 200; page++) {
      const res = await tsimCall("get", "/tsim/v2/dataplanList?pageNo=" + page + "&pageSize=100&all_column=1");
      const data = (res && res.data) || [];
      data.forEach((p) => { const it = tsimItem(p); if (it) products.push(it); });
      if (!data.length || page >= Number((res && res.last_page) || 0)) break;
    }
    return { products, addons: [] };
  },
  // Заказ: esimSubscribe → topup_id, профиль готовится асинхронно, поэтому
  // опрашиваем topupDetail, пока не придёт LPA-строка.
  async createOrder(productId) {
    const planId = String(productId).replace(/^ts_/, "");
    const plan = ((loadTsimCatalog() || {}).products || []).find((x) => x.id === productId) || {};
    let topupId;
    try {
      const r = await tsimCall("post", "/tsim/v1/esimSubscribe", {
        number: 1, channel_dataplan_id: planId, custom_order_no: "VOYO" + Date.now() + crypto.randomBytes(2).toString("hex"),
      });
      topupId = r && r.topup_id;
    } catch (e) { e.noOrder = true; throw e; }
    if (!topupId) { const e = new Error("TSim: заказ не создан"); e.noOrder = true; throw e; }
    let det = null;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, i < 5 ? 2000 : 3000));
      try { det = await tsimCall("post", "/tsim/v1/topupDetail", { topup_id: topupId }); } catch (e) { if (Number(e.tsimCode) !== 1006) throw e; }
      if (det && (det.lpa_str || [])[0]) break;
    }
    if (!det || !(det.lpa_str || [])[0]) throw new Error("TSim: заказ TS-" + topupId + " создан, но QR не пришёл за 90 секунд");
    const view = await this._view(det);
    return Object.assign(view, { orderId: "TS-" + topupId, state: "Completed", costUsd: Number(plan.costUsd) || null });
  },
  async createTopup() { throw new Error("TSim: продление через API пока не подключено"); },
  async _view(det) {
    const lpa = (det.lpa_str || [])[0] || null;
    const parts = lpaParts(lpa);
    return {
      title: det.channel_dataplan_name || "", operator: "TSimTech",
      iccid: (det.operator_iccids || [])[0] || (det.device_ids || [])[0] || null,
      deviceId: (det.device_ids || [])[0] || null,
      lpa, activationCode: parts.code, smdp: parts.smdp, apn: det.apn || null,
      qrDataUrl: lpa ? await qrFromLpa(lpa, (det.qrcode || [])[0]) : null,
      planId: det.channel_dataplan_id || "",
    };
  },
  async getOrderView(orderId) {
    const det = await tsimCall("post", "/tsim/v1/topupDetail", { topup_id: String(orderId).replace(/^TS-/, "") });
    return this._view(det || {});
  },
  // Остаток: deviceDetail по ICCID. У суточных пакетов показываем сегодняшний день.
  async getUsage(orderId) {
    const topupId = String(orderId).replace(/^TS-/, "");
    const det = await tsimCall("post", "/tsim/v1/topupDetail", { topup_id: topupId });
    const deviceId = (det && (det.device_ids || [])[0]) || null;
    const plan = ((loadTsimCatalog() || {}).products || []).find((x) => x.id === "ts_" + (det && det.channel_dataplan_id)) || {};
    const totalMb = Number(plan.dataMb) || 0;
    let d = null;
    if (deviceId) { try { d = await tsimCall("post", "/tsim/v1/deviceDetail", { device_id: deviceId, topup_id: topupId }); } catch (_) {} }
    const events = (d && d.esim_event) || [];
    const daily = d ? (d.is_daily === true || String(d.is_daily) === "1") : !!plan.daily;
    let usedMb = d ? Number(d.data_usage) || 0 : 0;
    if (daily && d) {
      const today = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
      const day = (d.data_usage_daily || []).find((x) => x.date === today);
      usedMb = day ? Number(day.total_usage) || 0 : 0;
    }
    return {
      installed: events.some((e) => /INSTALL|ENABLE|DOWNLOAD/i.test(e.notify_type || "")),
      status: (d && d.status) || null, iccid: (det && ((det.operator_iccids || [])[0] || deviceId)) || null,
      suspended: !!(d && d.terminate_time), daily,
      packages: totalMb ? [{
        name: (det && det.channel_dataplan_name) || "", totalMb, usedMb,
        remainingMb: Math.max(0, totalMb - usedMb),
        // до активации expire_time — крайний срок установки, а не конец пакета
        activatedAt: d ? tsimTime(d.active_time) : null,
        expiresAt: d && tsimTime(d.active_time) ? tsimTime(d.expire_time) : null,
      }] : [],
    };
  },
  getBalance() { return { spentUsd: Math.round(tsimSpentUsd() * 100) / 100, leftUsd: tsimLeftUsd(), creditUsd: TSIM_CREDIT_USD }; },
};
// ═══════════════ ПОСТАВЩИК №3: eSIM Access (Redtea) 16.09.2026 ═══════════════
// Нужен там, где у TSim пусто: Грузия, Армения, Казахстан, Узбекистан,
// Шри-Ланка, плюс дешёвые суточные и Таиланд. Устроен так же, как TSim:
// id пакета «ea_…», номер заказа «EA-…», в заказе src:"esimaccess".
// Режимы ESIM_EA: 0 — выключен совсем (по умолчанию), adm — видно только по
// админ-коду, 1 — в бою. Ключ ESIMACCESS_ACCESS_CODE только в прод .env.
// API сверен 16.09.2026: один заголовок RT-AccessCode, ответ {success,obj},
// цены в 1/10000 USD, объём в байтах, баланс есть отдельной ручкой.
const EA_BASE = "https://api.esimaccess.com";
const EA_CATALOG_FILE = path.join(DIR, "catalog-ea.json");
const EA_RESERVE_USD = Number(process.env.ESIM_EA_RESERVE_USD || 5);
// Сторож баланса поставщиков: ниже «низкого» порога уходит письмо один раз,
// ниже «критического» — каждые сутки, пока не пополним. Файл состояния общий.
const BAL_WATCH_FILE = path.join(DIR, "balancewatch.json");
const EA_LOW_USD = Number(process.env.ESIM_EA_LOW_USD || 20);
const MM_LOW_USD = Number(process.env.ESIM_MM_LOW_USD || 20);
const MM_CRIT_USD = Number(process.env.ESIM_MM_CRIT_USD || 10);
const EA_DAYS = String(process.env.ESIM_EA_DAYS || "1,3,5,7,10,15,30").split(",").map(Number);
// Порог в мегабайтах: у них «500MB» — это 0,49 ГБ, и порог «от 0,5 ГБ» резал
// все самые дешёвые пакеты. Пакеты по 100 МБ не берём: стоят столько же,
// сколько 500 МБ, клиенту от них только вред.
const EA_MIN_MB = Number(process.env.ESIM_EA_MIN_MB || 400);
// Суточные тарифы (dataType 2, «/Day»): объём и цена указаны за сутки, а число
// дней задаётся при заказе (periodNum). Из каждого делаем варианты на несколько
// дней — до 14 (просьба Андрея 18.09.2026). id варианта: ea_КОД~N, 1 день — как было.
const EA_DAILY_DAYS = String(process.env.ESIM_EA_DAILY_DAYS || "1,3,5,7,10,14").split(",").map(Number).filter((n) => n > 0);
// Скорость после суточного лимита: «384 Kbps», «1Mbps» → в килобитах
function eaFupKbps(p) {
  const m = String((p && (p.fupPolicy || p.name)) || "").match(/(\d+(?:\.\d+)?)\s*(k|m)bps/i);
  return m ? Math.round(Number(m[1]) * (m[2].toLowerCase() === "m" ? 1024 : 1)) : 0;
}
function eaDailyVariants(it) {
  if (!it || !it.daily || it.days !== 1) return [it];
  return EA_DAILY_DAYS.map((n) => (n === 1 ? it : Object.assign({}, it, {
    id: it.id + "~" + n, days: n, periodNum: n,
    costUsd: Math.round(it.costUsd * n * 10000) / 10000,
    retailUsd: it.retailUsd ? Math.round(it.retailUsd * n * 10000) / 10000 : null,
  })));
}
function eaMode() { return String(process.env.ESIM_EA || "0"); }
function eaOn() { return Boolean(process.env.ESIMACCESS_ACCESS_CODE) && eaMode() !== "0"; }
function eaAdmOnly() { return eaMode() === "adm"; }
function isEaId(id) { return /^(ea_|EA-)/.test(String(id || "")); }
// Список пакетов у них большой (восемь тысяч позиций), и соединение иногда рвётся
// на полпути: «stream has been aborted». Это сетевой сбой, а не отказ сервиса, и
// повтор его снимает. Повторяем ТОЛЬКО сетевые обрывы и таймауты; отказ с их
// кодом ошибки (нет денег, неверный пакет) возвращаем сразу — его повтор не лечит.
const EA_NET_RETRY = 3;
function eaIsNetworkFail(e) {
  if (!e) return false;
  if (e.response) return e.response.status >= 500;            // их сервер прилёг
  const m = String(e.message || "").toLowerCase();
  return /aborted|timeout|socket|econnreset|econnrefused|enotfound|network|stream/.test(m);
}
async function eaCall(p, body) {
  let last;
  for (let attempt = 1; attempt <= EA_NET_RETRY; attempt++) {
    try {
      const r = await axios.post(EA_BASE + p, body || {}, {
        headers: { "RT-AccessCode": process.env.ESIMACCESS_ACCESS_CODE, "Content-Type": "application/json" },
        timeout: 120000,
      });
      const d = r.data || {};
      if (!d.success) {
        const e = new Error("eSIM Access " + p.split("/").pop() + ": " + (d.errorMsg || d.errorCode || "ошибка"));
        e.eaCode = d.errorCode;
        throw e;
      }
      if (attempt > 1) console.log("eSIM Access " + p.split("/").pop() + ": получилось с " + attempt + "-й попытки");
      return d.obj;
    } catch (e) {
      last = e;
      if (!eaIsNetworkFail(e) || attempt === EA_NET_RETRY) break;
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  throw last;
}
function eaItemRaw(p) {
  const loc = String(p.location || "").split(",").map((x) => x.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
  const gb = Number(p.volume) / 1073741824;
  const days = Number(p.duration) || 0;
  const cost = Number(p.price) / 10000;
  if (!gb || !days || !cost || !p.packageCode) return null;
  const name = String(p.name || "");
  return {
    id: "ea_" + p.packageCode, src: "esimaccess", familyId: "", title: name, operator: "eSIM Access",
    countries: loc, dataGb: Math.round(gb * 10) / 10, unlimited: false, daily: /\/\s*day/i.test(name),
    days, costUsd: cost, retailUsd: Number(p.retailPrice || 0) / 10000 || null,
    fiveG: /5G/i.test(String(p.speed || "")), hotspot: true, topup: Number(p.supportTopUpType) === 2, // 1 нет, 2 да, 3 у суточных почти всегда пусто
    ipBreakout: String(p.ipExport || "").trim(), dataMb: Math.round(gb * 1024),
  };
}
function eaItem(p) {
  const loc = String(p.location || "").split(",").map((x) => x.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
  const gb = Number(p.volume) / 1073741824;
  const days = Number(p.duration) || 0;
  const cost = Number(p.price) / 10000;
  if (!loc.length || !gb || !days || !cost || !p.packageCode) return null;
  if (Math.round(gb * 1024) < EA_MIN_MB || EA_DAYS.indexOf(days) < 0) return null;
  const name = String(p.name || "");
  // «/Day» (dataType 2) у них значит суточный пакет: объём в сутки, цена тоже за сутки
  const daily = Number(p.dataType) === 2 || /\/\s*day/i.test(name);
  return {
    id: "ea_" + p.packageCode, src: "esimaccess", familyId: "",
    title: name, operator: "eSIM Access", countries: loc,
    dataGb: Math.round(gb * 10) / 10, unlimited: false, daily, days,
    costUsd: cost, retailUsd: Number(p.retailPrice || 0) / 10000 || null,
    fiveG: /5G/i.test(String(p.speed || "")), hotspot: true,
    topup: Number(p.supportTopUpType) === 2,
    ipBreakout: String(p.ipExport || "").trim(),
    dataMb: Math.round(gb * 1024),
  };
}
function loadEaCatalog() { return loadCatalogCached(EA_CATALOG_FILE); }
let _eaBalance = { ts: 0, usd: 0 };
const esimaccess = {
  name: "esimaccess",
  ready: eaOn,
  async fetchProducts() {
    const obj = await eaCall("/api/v1/open/package/list", {});
    const list = (obj && (obj.packageList || obj.list)) || [];
    const products = [];
    list.forEach((p) => {
      const it = eaItem(p);
      if (!it) return;
      it.fupKbps = eaFupKbps(p);
      eaDailyVariants(it).forEach((v) => products.push(v));
    });
    // Одинаковые суточные (страны, ГБ в сутки, дни) у них бывают в двух видах:
    // обычный и «FUP 1Mbps» (быстрее после лимита). На витрине они неотличимы —
    // оставляем самый дешёвый, при равной цене — тот, где скорость после лимита выше.
    const best = new Map(), keep = [];
    products.forEach((p) => {
      if (!p.daily) { keep.push(p); return; }
      const k = p.countries.slice().sort().join(",") + "|" + p.dataGb + "|" + p.days;
      const b = best.get(k);
      if (!b || p.costUsd < b.costUsd || (p.costUsd === b.costUsd && (p.fupKbps || 0) > (b.fupKbps || 0))) best.set(k, p);
    });
    best.forEach((p) => keep.push(p));
    return { products: keep, addons: [] };
  },
  async createOrder(productId) {
    const raw = String(productId).replace(/^ea_/, "");
    const code = raw.split("~")[0];
    const periodNum = Number(raw.split("~")[1]) || 1;        // суточный на несколько дней
    const plan = ((loadEaCatalog() || {}).products || []).find((x) => x.id === productId) || {};
    const total = Math.round(Number(plan.costUsd || 0) * 10000);
    const price = Math.round(total / periodNum);               // у суточных price — за сутки
    const item = { packageCode: code, count: 1, price };
    if (periodNum > 1) item.periodNum = periodNum;
    let orderNo;
    try {
      const res = await eaCall("/api/v1/open/esim/order", {
        transactionId: "VOYO" + Date.now() + crypto.randomBytes(2).toString("hex"),
        amount: price * periodNum,
        packageInfoList: [item],
      });
      orderNo = res && (res.orderNo || res.orderNumber);
    } catch (e) { e.noOrder = true; throw e; }
    if (!orderNo) { const e = new Error("eSIM Access: заказ не создан"); e.noOrder = true; throw e; }
    let esim = null;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, i < 5 ? 2000 : 3000));
      try { esim = await this._esim(orderNo); } catch (e) { if (Number(e.eaCode) !== 310272) throw e; }
      if (esim && (esim.ac || esim.qrCodeUrl)) break;
    }
    if (!esim || !(esim.ac || esim.qrCodeUrl)) throw new Error("eSIM Access: заказ EA-" + orderNo + " создан, но QR не пришёл за 90 секунд");
    const view = await this._view(esim);
    return Object.assign(view, { orderId: "EA-" + orderNo, state: "Completed", costUsd: Number(plan.costUsd) || null });
  },
  // Докупка гигабайт на ту же eSIM (16.09.2026, подтвердил Rain Wang).
  // Список пополнений берётся по коду исходного пакета: package/list
  // {packageCode, type:"TOPUP"} → пакеты TOPUP_*. Пополнять можно, пока eSIM
  // новая, активная или пустая, но не после окончания срока.
  async listTopups(orderId, rate) {
    const e = await this._esim(orderId);
    const base = this._pack(e).packageCode;
    if (!e || !base) return [];
    const obj = await eaCall("/api/v1/open/package/list", { packageCode: base, type: "TOPUP" });
    const list = (obj && (obj.packageList || obj.list)) || [];
    return list.map((p) => {
      const it = eaItemRaw(p);
      if (!it) return null;
      const price = Math.max(up9(tsimCostRub(it.costUsd, rate) * tsimMul(totalGb(it))), tsimCostRub(it.costUsd, rate) + 1);
      return { id: it.id, title: it.title, dataGb: it.dataGb, unlimited: false, daily: it.daily, days: it.days, priceRub: price, costUsd: it.costUsd };
    }).filter(Boolean).sort((a, b) => a.priceRub - b.priceRub);
  },
  async createTopup(productId, parentOrderId) {
    const e = await this._esim(parentOrderId);
    if (!e) { const err = new Error("eSIM Access: eSIM не найдена"); err.noOrder = true; throw err; }
    const code = String(productId).replace(/^ea_/, "");
    const tops = await this.listTopups(parentOrderId, 1).catch(() => []);
    const plan = tops.find((x) => x.id === productId);
    const price = Math.round(Number((plan && plan.costUsd) || 0) * 10000);
    const res = await eaCall("/api/v1/open/esim/topup", {
      transactionId: "VOYO" + Date.now() + crypto.randomBytes(2).toString("hex"),
      esimTranNo: e.esimTranNo, packageCode: code, amount: price, price,
    });
    const view = await this._view(e);
    return Object.assign(view, {
      orderId: parentOrderId, state: "Completed",
      costUsd: (plan && plan.costUsd) || null, topupOrderNo: (res && (res.orderNo || res.topUpOrderNo)) || null,
    });
  },
  async _esim(orderNo) {
    const obj = await eaCall("/api/v1/open/esim/query", {
      orderNo: String(orderNo).replace(/^EA-/, ""), pager: { pageNum: 1, pageSize: 20 },
    });
    return ((obj && (obj.esimList || obj.list)) || [])[0] || null;
  },
  _pack(e) { return ((e && e.packageList) || [])[0] || {}; },
  async _view(e) {
    const lpa = e.ac || e.activationCode || null;
    const parts = lpaParts(lpa);
    const pk = this._pack(e);
    return {
      title: pk.packageName || e.packageName || "", operator: "eSIM Access",
      iccid: e.iccid || null, lpa,
      activationCode: parts.code || e.acCode || null, smdp: parts.smdp || e.smdpAddress || null,
      apn: e.apn || null,
      qrDataUrl: lpa ? await qrFromLpa(lpa, e.qrCodeUrl) : null,
    };
  },
  async getOrderView(orderId) {
    const e = await this._esim(orderId);
    if (!e) { const err = new Error("eSIM Access: заказ не найден"); err.eaCode = 310272; throw err; }
    return this._view(e);
  },
  async getUsage(orderId) {
    const e = await this._esim(orderId);
    if (!e) return { installed: false, status: null, iccid: null, suspended: false, packages: [] };
    const pk = this._pack(e);
    const totalMb = Math.round(Number(e.totalVolume || 0) / 1048576);
    const usedMb = Math.round(Number(e.orderUsage || e.usage || 0) / 1048576);
    // RELEASED значит «профиль выпущен, но ещё не установлен» — в статусах их API
    // установка видна по installationTime и по ENABLED/INSTALLED
    const st = String(e.smdpStatus || "").toUpperCase();
    return {
      installed: Boolean(e.installationTime) || /INSTALL|ENABLE|DOWNLOAD/.test(st),
      eid: e.eid || null,   // чип eSIM телефона: разные EID — разные устройства (08.10.2026)
      status: e.esimStatus || e.smdpStatus || null, iccid: e.iccid || null,
      suspended: String(e.esimStatus || "").toUpperCase() === "SUSPENDED",
      canceled: /^(CANCEL|REVOKED)$/.test(String(e.esimStatus || "").toUpperCase()),
      // 09.12.2026: весь трафик израсходован (USED_UP) — в кабинете «Трафик закончился», серым и без флага
      usedUp: String(e.esimStatus || "").toUpperCase() === "USED_UP",
      // профиль стёрт с телефона; по справке eSIM Access его можно поставить заново
      // по тому же QR на том же телефоне (на другой — нельзя). 19.10.2026
      deleted: st === "DELETED" && String(e.esimStatus || "").toUpperCase() !== "CANCEL",
      daily: /\/\s*day/i.test(String(pk.packageName || "")),
      // страны пакета по данным поставщика: робот сверяет с тем, где человек (21.10.2026: «Europe (35 areas)»
      // без Франции, клиентка во Франции без сети, а робот выдал замену такого же пакета)
      countries: String(pk.locationCode || "").split(",").map((x) => x.trim()).filter((x) => /^[A-Z]{2}$/.test(x)),
      packages: totalMb ? [{
        name: pk.packageName || "", totalMb, usedMb, remainingMb: Math.max(0, totalMb - usedMb),
        // до активации expiredTime — крайний срок установки, а не конец пакета
        activatedAt: e.activateTime || null,
        expiresAt: e.activateTime ? e.expiredTime : null,
      }] : [],
    };
  },
  // Отзыв профиля. Нужен для замены: QR у них одноразовый, и если человек скачал
  // профиль не на тот телефон, единственный путь — погасить старый и выпустить
  // новый (24.09.2026). Метод сверен пробой: revoke/cancel/suspend у них есть,
  // reissue нет. Деньги за нетронутый пакет они возвращают на баланс сами.
  // Нескачанный профиль отменяется с возвратом денег на баланс сразу
  // (проверено 02.10.2026: Singapore 10GB, +$4,70 за пять секунд).
  async cancel(orderId) {
    const e = await this._esim(orderId);
    if (!e) { const err = new Error("eSIM Access: заказ не найден"); err.eaCode = 310272; throw err; }
    if (e.installationTime) { const err = new Error("eSIM Access: профиль уже скачан, отмена невозможна"); err.installed = true; throw err; }
    await eaCall("/api/v1/open/esim/cancel", { esimTranNo: e.esimTranNo });
    return true;
  },
  async revoke(orderId) {
    const e = await this._esim(orderId);
    if (!e) { const err = new Error("eSIM Access: заказ не найден"); err.eaCode = 310272; throw err; }
    await eaCall("/api/v1/open/esim/revoke", { esimTranNo: e.esimTranNo });
    return true;
  },
  // У них баланс есть в API, в отличие от TSim: держим значение пять минут
  async getBalance() {
    const obj = await eaCall("/api/v1/open/balance/query");
    const usd = Number((obj && obj.balance) || 0) / 10000;
    _eaBalance = { ts: Date.now(), usd };
    return { balanceUsd: usd };
  },
  balanceUsd() { return _eaBalance.usd; },
};

// По номеру заказа или id пакета понимаем, у кого он куплен
function providerFor(id) { return isEaId(id) ? esimaccess : (isTsimId(id) ? tsim : provider); }

// ═══════════════ ДЕМО-КАТАЛОГ (закупки с partner.mobimatter.com, 02.09.2026) ═══════════════
const EU33 = ["AT","BE","BG","HR","CY","CZ","DK","EE","FI","FR","DE","GR","HU","IS","IE","IT","LV","LI","LT","LU","MT","NL","NO","PL","PT","RO","SK","SI","ES","SE","CH","GB","UA"];
const ASIA14 = ["TH","VN","MY","SG","ID","PH","KH","LA","MM","TW","HK","MO","KR","JP"];
const DEMO_PRODUCTS = [
  { id: "demo-es-7", operator: "NextLink", countries: ["ES"], dataGb: 7, days: 30, costUsd: 6.5, fiveG: true },
  { id: "demo-es-15", operator: "NextLink", countries: ["ES"], dataGb: 15, days: 30, costUsd: 11.0, fiveG: true },
  { id: "demo-es-30", operator: "NextLink", countries: ["ES"], dataGb: 30, days: 30, costUsd: 19.5, fiveG: true },
  { id: "demo-eu-3", operator: "Sparks", countries: EU33, dataGb: 3, days: 30, costUsd: 3.9, fiveG: true },
  { id: "demo-eu-10", operator: "Sparks", countries: EU33, dataGb: 10, days: 30, costUsd: 8.9, fiveG: true },
  { id: "demo-eu-20", operator: "Sparks", countries: EU33, dataGb: 20, days: 30, costUsd: 14.5, fiveG: true },
  { id: "demo-tr-12", operator: "NextLink", countries: ["TR"], dataGb: 12, days: 30, costUsd: 7.2, fiveG: true },
  { id: "demo-us-15", operator: "NextLink", countries: ["US"], dataGb: 15, days: 30, costUsd: 10.5, fiveG: true },
  { id: "demo-jp-20", operator: "RoamVault", countries: ["JP"], dataGb: 20, days: 30, costUsd: 10.8, fiveG: true },
  { id: "demo-th-50", operator: "True", countries: ["TH"], dataGb: 50, days: 10, costUsd: 8.0, fiveG: true },
  { id: "demo-ae-10", operator: "Etisalat", countries: ["AE"], dataGb: 10, days: 30, costUsd: 12.0, fiveG: true },
  { id: "demo-cn-20", operator: "TSimTech", countries: ["CN"], dataGb: 20, days: 30, costUsd: 11.0, fiveG: true },
  { id: "demo-eg-12", operator: "NextLink", countries: ["EG"], dataGb: 12, days: 30, costUsd: 11.0, fiveG: true },
  { id: "demo-id-30", operator: "TSimTech", countries: ["ID"], dataGb: 30, days: 30, costUsd: 14.4, fiveG: true },
  { id: "demo-gb-999", operator: "eSIMGo", countries: ["GB"], dataGb: 999, days: 30, costUsd: 19.99, fiveG: true },
  { id: "demo-asia-20", operator: "Airalo", countries: ASIA14, dataGb: 20, days: 30, costUsd: 16.0 },
  { id: "demo-glob-13", operator: "3", countries: EU33.concat(["US","TR","AE","TH","JP"]), dataGb: 13, days: 365, costUsd: 35.5 },
];

// ═══════════════ каталог с кэшем ═══════════════
let _catalog = null; // { ts, source, products, addons }
function loadCatalogFile() { if (!_catalog) _catalog = readJson(CATALOG_FILE, null); return _catalog; }
// Общий каталог витрины: MobiMatter + пакеты TSim (если включены и хватает кредита)
async function getCatalog(force) {
  const mm = await getMmCatalog(force);
  const [ts, ea] = await Promise.all([getTsimProducts(force), getEaProducts(force)]);
  const extra = ts.concat(ea);
  return extra.length ? Object.assign({}, mm, { products: mm.products.concat(extra) }) : mm;
}
let _eaFetching = null;
async function getEaProducts(force) {
  if (!esimaccess.ready()) return [];
  const cached = loadEaCatalog();
  const ttl = cached && cached.products && cached.products.length ? CATALOG_TTL_MS : 20 * 60 * 1000;
  let cat = cached;
  if (force || !cached || Date.now() - cached.ts > ttl) {
    if (!_eaFetching) {
      _eaFetching = esimaccess.fetchProducts()
        .then(({ products }) => { const c = { ts: Date.now(), products }; writeJson(EA_CATALOG_FILE, c); return c; })
        .catch((e) => { console.error("esim ea catalog:", e.message); return cached; })
        .finally(() => { _eaFetching = null; });
    }
    if (!cached || force) cat = await _eaFetching;
  }
  if (!cat || !cat.products || !cat.products.length) return [];
  // баланс у них живой: пакеты прячем, когда денег почти не осталось
  if (Date.now() - _eaBalance.ts > 5 * 60 * 1000) esimaccess.getBalance().catch(() => {});
  // в боевом режиме прячем пакеты, когда денег почти нет; в режиме adm смотрим и с нулём
  if (eaMode() === "1" && _eaBalance.ts && _eaBalance.usd < EA_RESERVE_USD) return [];
  return cat.products;
}
let _tsimFetching = null;
async function getTsimProducts(force) {
  if (!tsim.ready()) return [];
  const cached = loadTsimCatalog();
  // пустой список (пакеты ещё не открыли) перепроверяем чаще
  const ttl = cached && cached.products && cached.products.length ? CATALOG_TTL_MS : 20 * 60 * 1000;
  let cat = cached;
  if (force || !cached || Date.now() - cached.ts > ttl) {
    if (!_tsimFetching) {
      _tsimFetching = tsim.fetchProducts()
        .then(({ products }) => { const c = { ts: Date.now(), products }; writeJson(TSIM_CATALOG_FILE, c); return c; })
        .catch((e) => { console.error("esim tsim catalog:", e.message); return cached; })
        .finally(() => { _tsimFetching = null; });
    }
    // без кэша ждём ответа; с кэшем отдаём старое, свежее подтянется фоном
    if (!cached || force) cat = await _tsimFetching;
  }
  if (!cat || !cat.products || !cat.products.length) return [];
  if (tsimLeftUsd() < TSIM_RESERVE_USD) return [];
  return cat.products;
}
// ── АКЦИЯ ПОСТАВЩИКА: СКИДКУ ЗАБИРАЕМ СЕБЕ (18.10.2026, решение Андрея) ──
// eSIM Access с 17.10 по 20.11 снизил закупку региональных и глобальных пакетов
// на 10–30%. Клиентские цены оставляем прежними: розница считается от закупки
// до акции, а в учёт (себестоимость, прибыль, полы скидок) идёт настоящая.
// .esim/ea-promo-ref.json: { until: "ГГГГ-ММ-ДД", factors: { "ea_КОД": старая/новая } },
// коэффициент действует и на суточные варианты пакета (id с «~»). После until
// файл не действует сам. Удалить файл — вернуть цены по текущей закупке.
const EA_PROMO_FILE = path.join(DIR, "ea-promo-ref.json");
let _eaPromo = { at: 0, d: null };
function eaPromo() {
  if (Date.now() - _eaPromo.at > 60000) _eaPromo = { at: Date.now(), d: readJson(EA_PROMO_FILE, null) };
  const d = _eaPromo.d;
  return d && d.until && Date.now() < new Date(d.until + "T23:59:59+03:00").getTime() && d.factors ? d : null;
}
function eaPromoFactor(id) {
  const d = eaPromo();
  if (!d || !isEaId(id)) return 1;
  const f = Number(d.factors[id] || d.factors[String(id).replace(/~.*$/, "")] || 1);
  return f > 1 && f < 2 ? f : 1;
}
// Товар с закупкой «как до акции» — только для расчёта розницы
function pricingItem(item) {
  const f = item ? eaPromoFactor(item.id) : 1;
  return f > 1 ? Object.assign({}, item, { costUsd: Number(item.costUsd) * f }) : item;
}
let _eaPriced = { key: "", list: [] };
function eaPricedProducts(cat) {
  const d = eaPromo();
  const key = ((cat && cat.ts) || 0) + ":" + (d ? d.until + ":" + Object.keys(d.factors).length : "-");
  if (_eaPriced.key !== key) _eaPriced = { key, list: ((cat && cat.products) || []).map(pricingItem) };
  return _eaPriced;
}
// Розница: у MobiMatter общая ступенчатая наценка, у TSim своя лестница
function baseRetailFor(item, rate) {
  item = pricingItem(item);
  if (isEaId(item.id) && TSIM_PRICING === "ladder") {
    const pr = eaPricedProducts(loadEaCatalog());
    const p = ladderMap("ea", pr.list, rate, pr.key).get(item.id);
    if (p) return p;
  }
  if (isTsimId(item.id) && TSIM_PRICING === "ladder") {
    const p = tsimPriceMap(rate).get(item.id);
    if (p) return p;
  }
  return toRetailRub(item.costUsd, rate, isTsimId(item.id) ? TSIM_MIN_RUB : MIN_RUB);
}

// ── ПОДЪЁМ ЦЕН (17.09.2026, решение Андрея) ─────────────────────────────
// Входные пакеты дешевле 200 ₽ не трогаем: на эти цифры («от 59 ₽») идут
// объявления в Директе и первый экран витрины. Выше — шаг вверх ступенями,
// округление вверх до …9. Ступени задаются строкой «порог:процент»,
// ESIM_UPLIFT=0 выключает подъём целиком и возвращает прежние цены.
const UPLIFT_RAW = String(process.env.ESIM_UPLIFT || "200:5,500:8,1000:10");
const UPLIFT_STEPS = (UPLIFT_RAW === "0" ? [] : UPLIFT_RAW.split(","))
  .map((x) => ({ from: Number(x.split(":")[0]), k: 1 + Number(x.split(":")[1]) / 100 }))
  .filter((x) => x.from > 0 && x.k > 1)
  .sort((a, b) => b.from - a.from);
function upliftOf(price) {
  const st = UPLIFT_STEPS.find((x) => price >= x.from);
  return st ? up9(price * st.k) : price;
}
// Гигабайт в большом пакете обязан остаться дешевле, чем в меньшем. Если
// подъём это правило ломает — такой пакет оставляем в прежней цене (просьба
// Андрея: «если на объёме выйдет дороже, чем поштучно, не поднимай»).
let _upliftSkip = { key: "", set: new Set() };
function upliftSkipSet(rate) {
  const cats = [loadCatalogFile(), loadTsimCatalog(), loadEaCatalog()];
  const key = cats.map((c) => (c && c.ts) || 0).join("|") + "|" + rate + "|" + UPLIFT_RAW;
  if (_upliftSkip.key === key) return _upliftSkip.set;
  const skip = new Set();
  const groups = new Map();
  cats.forEach((c) => ((c && c.products) || []).forEach((p) => {
    if (!p || !p.id || p.unlimited || !p.dataGb) return;
    // сравниваем внутри одного набора стран; суточные линейки считаем отдельно
    const g = (p.countries || []).slice().sort().join(",") + (p.daily ? "|сут" + p.dataGb : "|пакет");
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(p);
  }));
  groups.forEach((list) => {
    const vol = (p) => p.dataGb * (p.daily ? (p.days || 1) : 1);
    list.sort((a, b) => vol(a) - vol(b));
    let best = Infinity;                      // лучшая (наименьшая) цена за ГБ среди меньших пакетов
    list.forEach((p) => {
      const gb = vol(p) || 1;
      const base = baseRetailFor(p, rate);
      const up = upliftOf(base);
      if (up > base && up / gb > best) skip.add(p.id);
      best = Math.min(best, (skip.has(p.id) ? base : up) / gb);
    });
  });
  _upliftSkip = { key, set: skip };
  return skip;
}
function retailFor(item, rate) {
  item = pricingItem(item);   // акция поставщика: розница от закупки до акции
  return cnTrPrice(item, rate, retailBeforeCnTr(item, rate));
}
function retailBeforeCnTr(item, rate) {
  const base = baseRetailFor(item, rate);
  if (!UPLIFT_STEPS.length) return base;
  if (item.unlimited || !item.dataGb) return upliftOf(base);   // безлимит сравнивать по ГБ не с чем
  return upliftSkipSet(rate).has(item.id) ? base : upliftOf(base);
}
// ── КИТАЙ И ТУРЦИЯ БЕЗ TSim (07.10.2026, решение Андрея) ─────────────────
// TSim поставлен на паузу, и средние и большие пакеты по Китаю и Турции
// подорожали примерно на треть. Чтобы клиенты не ушли, цена таких пакетов —
// посередине между обычной и закупкой ×2, но не ниже закупки ×2 (наценка
// не меньше +100%). Входные пакеты дешевле 200 ₽ не трогаем: на них реклама.
// ESIM_CNTR_MID=0 возвращает обычные цены.
const CNTR_MID = String(process.env.ESIM_CNTR_MID || "1") !== "0";
const CNTR_MIN_MUL = Number(process.env.ESIM_CNTR_MIN_MUL || 2);
const CNTR_FROM = Number(process.env.ESIM_CNTR_FROM || 200);
function isCnTr(item) {
  const c = (item && item.countries) || [];
  if (c.length === 1 && c[0] === "TR") return true;
  return c.indexOf("CN") >= 0 && c.every((x) => x === "CN" || x === "HK" || x === "MO");
}
function cnTrPrice(item, rate, price) {
  if (!CNTR_MID || isTsimId(item.id) || !isCnTr(item) || !item.costUsd || price < CNTR_FROM) return price;
  const floor = up9(Number(item.costUsd) * rate * CNTR_MIN_MUL);
  if (floor >= price) return price;
  let target = Math.max(floor, up9((price + floor) / 2));
  // Дешевле, чем такой же тариф стоил у TSim, не опускаем (Андрей: «если
  // можешь сделать цену TSim — делай её, ниже не надо»)
  const ref = tsimRefPrice(item, rate);
  if (ref) target = Math.max(target, ref);
  return Math.min(price, target);
}
// Цена тарифа TSim с той же страной, тем же объёмом и тем же видом (суточный
// или на весь срок) — самый близкий срок не длиннее нашего, а если таких нет,
// самый короткий из более длинных. Каталог TSim лежит в кэше и при паузе.
let _tsimRef = { key: "", map: null };
function tsimRefPrice(item, rate) {
  const cat = loadTsimCatalog();
  const key = ((cat && cat.ts) || 0) + "|" + rate;
  if (_tsimRef.key !== key) {
    const map = new Map();
    ((cat && cat.products) || []).forEach((p) => {
      if (!isCnTr(p) || !p.dataGb || p.unlimited) return;
      const k = (p.countries.indexOf("TR") >= 0 ? "TR" : "CN") + "|" + (p.daily ? "d" : "") + "|" + p.dataGb;
      if (!map.has(k)) map.set(k, []);
      map.get(k).push({ days: p.days, price: retailFor(p, rate) });
    });
    _tsimRef = { key, map };
  }
  if (!item.dataGb || item.unlimited) return 0;
  const list = _tsimRef.map.get((item.countries.indexOf("TR") >= 0 ? "TR" : "CN") + "|" + (item.daily ? "d" : "") + "|" + item.dataGb);
  if (!list || !list.length) return 0;
  const days = item.days || 0;
  const le = list.filter((x) => x.days <= days).sort((a, b) => b.days - a.days || a.price - b.price);
  if (le.length) return Math.min(...list.filter((x) => x.days === le[0].days).map((x) => x.price));
  const ge = list.slice().sort((a, b) => a.days - b.days || a.price - b.price);
  return ge[0].price;
}
// СЕБЕСТОИМОСТЬ (одинаково для всех поставщиков, 16.09.2026):
// закупка × курс ЦБ + 5% на конвертацию + 11% налога. Ниже неё цена не падает
// ни при каких скидках. Раньше у MobiMatter считалось без налога, и промокод
// мог увести продажу в ноль по факту.
function costFor(item, rate) { return tsimCostRub(item.costUsd, rate); }
let _mmRefreshing = null;
async function getMmCatalog(force) {
  const cached = loadCatalogFile();
  if (!provider.ready()) return { ts: Date.now(), source: "demo", products: DEMO_PRODUCTS, addons: [] };
  // кэш старого формата (без addons) не годится — обновляем
  // кэш без ipBreakout (до 15.09.2026) тоже старый формат
  const fresh = cached && cached.products && cached.products[0] && ("ipBreakout" in cached.products[0]);
  if (!force && cached && fresh && cached.source === provider.name && Array.isArray(cached.addons) && Date.now() - cached.ts < CATALOG_TTL_MS) return cached;
  // 29.11.2026: устаревший (до суток) каталог отдаём сразу, а обновляем в фоне — страница eSIM ждала живой
  // запрос к поставщику и раз в 6 часов у кого-то грузилась 30 с
  if (!force && cached && fresh && cached.source === provider.name && Array.isArray(cached.addons) && Date.now() - cached.ts < 4 * CATALOG_TTL_MS) {
    if (!_mmRefreshing) _mmRefreshing = getMmCatalog(true).catch(() => null).finally(() => { _mmRefreshing = null; });
    return cached;
  }
  try {
    const { products, addons } = await provider.fetchProducts();
    if (products.length) { _catalog = { ts: Date.now(), source: provider.name, products, addons }; writeJson(CATALOG_FILE, _catalog); return _catalog; }
  } catch (e) { console.error("esim catalog:", e.message); }
  // API упал — отдаём последний кэш, если есть, иначе демо
  if (cached && cached.products && cached.products.length) { if (!Array.isArray(cached.addons)) cached.addons = []; return cached; }
  return { ts: Date.now(), source: "demo", products: DEMO_PRODUCTS, addons: [] };
}

// ═══════════════ подписанные ссылки «Моя eSIM» ═══════════════
// Клиент открывает /esim/my?o=<orderId>&t=<подпись> — без входа в ЛК (пока
// продажи ручные). Подпись отсекает перебор номеров заказов AKGR-… .
const LINK_SECRET = process.env.ESIM_LINK_SECRET || (ADMIN_CODE + ":voyo-esim-my");
function signOrder(orderId) { return crypto.createHmac("sha256", LINK_SECRET).update(String(orderId)).digest("hex").slice(0, 12); }
function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }
function normEmail(e) { return String(e || "").trim().toLowerCase(); }
function signEmail(email) { return crypto.createHmac("sha256", LINK_SECRET).update("acc:" + normEmail(email)).digest("hex").slice(0, 16); }
function checkEmailSig(email, t) {
  const a = Buffer.from(signEmail(email)), b = Buffer.from(String(t || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function validEmail(e) { return /^[^@\s]+@[^@\s.]+\.[^@\s]{2,}$/.test(normEmail(e)); }

// ═══ Клиенты: баланс в рублях и реферальный код ═══
// Отдельный файл, чтобы заказы оставались журналом покупок, а деньги клиента —
// самостоятельной сущностью с историей начислений и списаний.
function loadCustomers() { return readJson(CUSTOMERS_FILE, {}); }
function saveCustomers(d) { writeJson(CUSTOMERS_FILE, d); }
// Код без похожих символов (0/O, 1/I) — его диктуют голосом и пишут от руки
const REF_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function makeRefCode(email, all) {
  const h = crypto.createHmac("sha256", LINK_SECRET).update("ref:" + email).digest();
  for (let attempt = 0; attempt < 40; attempt++) {
    let code = "";
    for (let i = 0; i < 6; i++) code += REF_ALPHABET[h[(i + attempt * 6) % h.length] % REF_ALPHABET.length];
    if (!Object.values(all).some((c) => c.refCode === code)) return code;
  }
  return crypto.randomBytes(4).toString("hex").toUpperCase();
}
// Кто перед нами. На сайте это почта, в телеграм-боте почты может не быть —
// тогда личностью служит сам чат: «tg:12345». Ключ один и тот же и для
// промокодов (чтобы одноразовый не сработал дважды), и для бонусов рефералки.
function tgKey(chatId) { return chatId ? "tg:" + String(chatId).replace(/[^\d]/g, "") : ""; }
function custKey(email, tgChatId) {
  const e = normEmail(email);
  if (validEmail(e)) return e;
  return tgKey(tgChatId);
}
function validKey(k) { return validEmail(k) || /^tg:\d+$/.test(String(k || "")); }

// Один человек — один счёт. Блогер приходит из бота (ключ «tg:чат»), а на сайте
// покупает по почте: после первой покупки его записи связываем, и дальше обе
// ведут к одной карточке — та же реферальная ссылка и общий баланс (21.09.2026).
function resolveKey(all, key) {
  let k = normEmail(key);
  for (let i = 0; i < 3; i++) {
    const rec = all[k];
    if (rec && rec.aliasOf && all[rec.aliasOf]) k = rec.aliasOf; else break;
  }
  return k;
}
// Слить карточку телеграма с почтовой: реферальный код оставляем прежний (его уже
// раздали в сторис), баланс и приглашения переносим, у старой записи ставим alias.
function mergeCustomers(fromKey, toKey) {
  fromKey = normEmail(fromKey); toKey = normEmail(toKey);
  if (!validKey(fromKey) || !validKey(toKey) || fromKey === toKey) return null;
  const all = loadCustomers();
  const from = all[fromKey];
  if (!from || from.aliasOf) return null;
  if (!all[toKey]) all[toKey] = { email: toKey, refCode: from.refCode, balanceRub: 0, invitedBy: null, ts: Date.now(), ledger: [] };
  const to = all[toKey];
  if (hasOrders(toKey) && to.refCode && to.refCode !== from.refCode) return null;   // у почты своя история — не трогаем
  to.refCode = from.refCode;
  to.balanceRub = Math.max(0, Math.round((to.balanceRub || 0) + (from.balanceRub || 0)));
  to.ledger = (from.ledger || []).concat(to.ledger || []).slice(0, 100);
  to.invitedBy = to.invitedBy || from.invitedBy || null;
  to.usedPromos = (to.usedPromos || []).concat(from.usedPromos || []).slice(-50);
  all[fromKey] = { email: fromKey, aliasOf: toKey, ts: from.ts || Date.now() };
  saveCustomers(all);
  console.log("esim: карточки объединены", fromKey, "→", toKey, "код", to.refCode);
  return to;
}
function getCustomer(email, create) {
  email = normEmail(email);
  if (!validKey(email)) return null;
  const all = loadCustomers();
  email = resolveKey(all, email);
  if (!all[email]) {
    if (!create) return null;
    all[email] = { email, refCode: makeRefCode(email, all), balanceRub: 0, invitedBy: null, ts: Date.now(), ledger: [] };
    saveCustomers(all);
  }
  return all[email];
}
function updateCustomer(email, fn) {
  email = normEmail(email);
  const all = loadCustomers();
  email = resolveKey(all, email);
  if (!all[email]) all[email] = { email, refCode: makeRefCode(email, all), balanceRub: 0, invitedBy: null, ts: Date.now(), ledger: [] };
  fn(all[email]);
  saveCustomers(all);
  return all[email];
}
function addBalance(email, rub, note) {
  return updateCustomer(email, (c) => {
    c.balanceRub = Math.max(0, Math.round((c.balanceRub || 0) + rub));
    c.ledger = [{ ts: Date.now(), rub: Math.round(rub), note: String(note || "").slice(0, 80) }].concat(c.ledger || []).slice(0, 100);
  });
}
function customerByRef(code) {
  code = String(code || "").trim().toUpperCase();
  if (!code) return null;
  return Object.values(loadCustomers()).find((c) => c.refCode === code && !c.aliasOf) || null;
}
function hasOrders(key) {
  key = normEmail(key);
  return readJson(ORDERS_FILE, []).some((o) => (o.custKey || o.email) === key && (o.status === "done" || o.status === "fulfilling"));
}

// ═══ Промокоды ═══
// { "КОД": { rub: 100, active: true, maxUses: null, uses: 0, note: "" } }
function loadPromos() { return readJson(PROMOS_FILE, {}); }
// Только для чтения (17.11.2026): промокодов станет ~1 900 из-за партнёров-агентств, а
// проверка цены читала файл 3–5 раз за запрос. Разбор кэшируется до изменения файла
// (время и размер). Возвращаемый объект НЕ менять — для правок есть loadPromos().
let _promoRO = { key: "", data: {} };
function promosRO() {
  let st = null; try { st = fs.statSync(PROMOS_FILE); } catch (_) { return {}; }
  const key = st.mtimeMs + ":" + st.size;
  if (_promoRO.key !== key) _promoRO = { key, data: readJson(PROMOS_FILE, {}) };
  return _promoRO.data;
}
// Возвращает скидку либо причину отказа — клиенту важно понимать, почему код не сработал
let _promoReason = null;
function checkPromo(code, listPrice, email, channel) {
  _promoReason = null;
  code = String(code || "").trim().toUpperCase();
  if (!code) return null;
  const p = promosRO()[code];
  if (!p) { _promoReason = "not_found"; return null; }
  if (p.active === false) { _promoReason = "inactive"; return null; }
  // Срок акции по московскому времени: from — с начала дня, to — до конца дня
  // включительно. Появилось 15.09.2026 под SEXTRIP (15–27 октября).
  const now = Date.now();
  if (p.from && now < new Date(p.from + "T00:00:00+03:00").getTime()) { _promoReason = "not_started"; return null; }
  if (p.to && now > new Date(p.to + "T23:59:59.999+03:00").getTime()) { _promoReason = "expired"; return null; }
  if (p.maxUses && (p.uses || 0) >= p.maxUses) { _promoReason = "limit"; return null; }
  // тестовый код: работает testWindowMin минут с первого ввода, у сайта и у бота своё окно
  const tStart = p[TEST_CH[channel === "tg" ? "tg" : "site"].at];
  if (p.testWindowMin && tStart && now > tStart + p.testWindowMin * 60000) { _promoReason = "expired"; return null; }
  // «Только на первую eSIM» — у клиента ещё не должно быть выданных заказов
  if (p.firstOnly && email && hasOrders(email)) { _promoReason = "first_only"; return null; }
  // Личный код (ownerLock): закрепляется за первым, кто по нему оплатил, и дальше
  // работает только у него — на все его заказы (ALEX, 14.10.2026)
  if (p.ownerLock && p.lockTo && email && normEmail(p.lockTo) !== normEmail(email)) { _promoReason = "used"; return null; }
  // «Один раз на клиента» — код уже засчитан этой почте
  if (p.oncePerUser !== false && email) {
    const c = getCustomer(email, false);
    if (c && (c.usedPromos || []).indexOf(code) >= 0) { _promoReason = "used"; return null; }
  }
  const rub = p.pct
    ? Math.round((Number(listPrice) || 0) * Number(p.pct) / 100)
    : Math.max(0, Number(p.rub) || 0);
  return { code, rub, pct: Number(p.pct) || 0, firstOnly: !!p.firstOnly, cost: !!p.cost, testPct: Number(p.testPct) || 0,
    partner: p.partner || null, noFloor: !!p.noFloor };   // noFloor: подарок без пола по себестоимости (16.12.2026)
}
function usePromo(code) {
  code = String(code || "").trim().toUpperCase();
  const all = loadPromos();
  if (all[code]) { all[code].uses = (all[code].uses || 0) + 1; writeJson(PROMOS_FILE, all); }
}

// Единая калькуляция цены: список → промокод/реферал ЛИБО списание баланса.
// Два правила, введены 12.09.2026:
//  1. ПОЛ ПО СЕБЕСТОИМОСТИ. Ни скидка, ни баллы не опускают цену ниже закупки
//     с учётом конвертации и эквайринга. Раньше единственным ограничителем были
//     100 ₽ минимального платежа, и связка «промокод + баллы» уводила в минус.
//  2. ЛИБО ПРОМОКОД, ЛИБО БАЛЛЫ. Не складываются. Промокод (и реферальная
//     скидка) в приоритете: его вводят осознанно, а баллы — это переключатель.
//     Неизрасходованные баллы остаются на балансе до следующей покупки.
// Код-подарок: промокод с полем gift — сумма падает на баланс человеку, который
// первым оплачивает по ссылке ?ref=КОД / ?promo=КОД (или ввёл код в боте). Один раз
// на весь код (giftTo — кому достался). Бонусы списываются как обычно: до половины цены.
// Тестовый код: окно действия начинается с первого успешного ввода. У сайта и у
// телеграм-бота окна отдельные: ввели в боте — бот считает своё время, сайт своё.
const TEST_CH = { site: { at: "activatedAt", done: "processedAt", name: "сайт" }, tg: { at: "activatedAtTg", done: "processedAtTg", name: "телеграм-бот" } };
function activateTestCode(code, channel) {
  code = String(code || "").toUpperCase();
  const all = loadPromos(), p = all[code], f = TEST_CH[channel === "tg" ? "tg" : "site"];
  if (p && p.testWindowMin && !p[f.at]) { p[f.at] = Date.now(); writeJson(PROMOS_FILE, all); console.log("esim: тестовый код " + code + " включён (" + f.name + ") на " + p.testWindowMin + " мин"); }
}
function testCodeUntil(code, channel) {
  const p = promosRO()[String(code || "").toUpperCase()] || {};
  const t = p[TEST_CH[channel === "tg" ? "tg" : "site"].at];
  return t && p.testWindowMin ? t + p.testWindowMin * 60000 : null;
}
function isTestCode(code) { const p = promosRO()[String(code || "").toUpperCase()]; return !!(p && p.testPct); }
function giftOffer(code, who) {
  code = String(code || "").trim().toUpperCase();
  const p = code && promosRO()[code];
  if (!p || !(Number(p.gift) > 0) || p.active === false || !who) return null;
  if (p.giftTo && p.giftTo !== who) return null;
  return { code, rub: Number(p.gift), claimed: p.giftTo === who };
}
function giftClaim(code, who) {
  const g = giftOffer(code, who);
  if (!g || g.claimed) return g;
  const all = loadPromos();
  all[g.code].giftTo = who; all[g.code].giftAt = Date.now(); all[g.code].uses = (all[g.code].uses || 0) + 1;
  writeJson(PROMOS_FILE, all);
  addBalance(who, g.rub, "Подарок по ссылке " + g.code);
  return Object.assign(g, { claimed: true });
}
function priceWithDiscounts({ listPrice, costRub, email, promoCode, refCode, useBalance, extraBalance, channel, ownBalance }) {
  // Личный код клиента работает и в поле промокода: человеку всё равно, как
  // называется код друга, а объяснять разницу в письме незачем.
  if (promoCode && !refCode) {
    const byRef = customerByRef(String(promoCode).trim().toUpperCase());
    if (byRef) { refCode = String(promoCode).trim().toUpperCase(); promoCode = null; }
  }
  // И наоборот: «реферальная» ссылка с кодом, которого нет у клиентов, но есть такой
  // промокод (?ref=ALEX, t.me/…?start=ref_ALEX), — работает как промокод (14.10.2026)
  if (refCode && !promoCode) {
    const rc = String(refCode).trim().toUpperCase();
    if (!customerByRef(rc) && promosRO()[rc]) { promoCode = rc; refCode = null; }
  }
  const out = { listPrice, discountRub: 0, discountKind: null, promoCode: null, promoReason: null, refBy: null,
                balanceRub: 0, balanceCanUse: 0, balanceUsed: 0, balanceBlockedBy: null, total: listPrice };
  // Ниже этой суммы цена не опускается ни при каких скидках. Себестоимость ещё и
  // с запасом: продавать ровно по закупке смысла нет, работа и поддержка стоят
  // денег. Запас меняется в .env (ESIM_DISCOUNT_FLOOR=1 убирает его совсем).
  const floorRub = Math.min(listPrice, Math.max(MIN_PAY_RUB, Math.ceil((Number(costRub) || 0) * DISCOUNT_FLOOR_K)));
  // Код блогера: eSIM бесплатно, без пола по себестоимости. Проверяем срок поездки,
  // привязку к человеку и паузу между выдачами (esimblog.js, 21.09.2026).
  if (promoCode && blog.find(promoCode)) {
    const chk = blog.checkUse(promoCode, email);
    out.promoReason = chk.ok ? null : "blog_" + chk.why;
    out.blogWaitMin = chk.waitMin || 0;
    out.blogTo = chk.rec && chk.rec.to;
    if (chk.ok) {
      out.discountRub = listPrice; out.discountKind = "blogger"; out.promoCode = chk.rec.code;
      out.total = 0; out.free = true;
      out.balanceRub = ((getCustomer(email, false) || {}).balanceRub) || 0;
      out.balanceBlockedBy = "blogger";
      return out;
    }
    return out;
  }
  const promo = checkPromo(promoCode, listPrice, email, channel);
  out.promoReason = _promoReason;
  if (promo && promo.testPct && costRub != null) {
    // тестовый код: доля себестоимости, округление вверх до …9, минимум 9 ₽; пол не действует
    const target = Math.max(9, up9(Math.ceil((Number(costRub) || 0) * promo.testPct)) );
    out.discountRub = Math.max(0, listPrice - Math.min(listPrice, target));
    out.discountKind = "test"; out.promoCode = promo.code;
  } else if (promo && promo.cost && costRub != null) {
    // Промокод «по себестоимости»: цена не скидывается на сумму, а становится равной закупке
    out.discountRub = Math.max(0, listPrice - floorRub);
    out.discountKind = "cost"; out.promoCode = promo.code;
  } else if (promo && promo.rub > 0) {
    out.discountRub = promo.rub; out.discountKind = "promo"; out.promoCode = promo.code; out.promoPct = promo.pct || 0;
  } else if (promo && promo.partner) {
    // Партнёрский код (турагентство): партнёру — процент с покупки. Клиенту — либо скидка сразу
    // (partner.discountRub, с 05.11.2026: туристы VisaZen видели «0 ₽» и не понимали, где их 100 ₽),
    // либо бонусы на баланс после оплаты (partner.bonusRub). Пол по себестоимости действует как обычно.
    out.promoCode = promo.code; out.discountKind = "partner"; out.partner = promo.partner;
    const pd = Number(promo.partner.discountRub || 0);
    if (pd > 0) out.discountRub = pd;
    out.partnerBonusRub = Number(promo.partner.bonusRub || 0);
  } else if (refCode) {
    const inviter = customerByRef(refCode);
    // Реферальная скидка — только новому клиенту и не по своей же ссылке
    if (inviter && normEmail(inviter.email) !== normEmail(email) && !hasOrders(email)) {
      out.discountRub = REF_BONUS_RUB; out.discountKind = "ref"; out.refBy = inviter.email;
    } else if (inviter && normEmail(inviter.email) === normEmail(email)) {
      out.promoReason = "ref_own";
    } else if (inviter) {
      out.promoReason = "ref_not_new";
    }
  }
  const floorEff = (out.discountKind === "promo" && promo && promo.noFloor) ? Math.min(listPrice, MIN_PAY_RUB) : floorRub;
  let afterDiscount = out.discountKind === "test" ? listPrice - out.discountRub : Math.max(floorEff, listPrice - out.discountRub);
  out.discountRub = listPrice - afterDiscount;          // если упёрлись в пол — показываем честную скидку
  // Скидка упёрлась в пол и вышла нулевой (пакеты дешевле 100 ₽, например вход
  // за 59 ₽) — промокод не засчитываем: иначе одноразовый код сгорит на такой
  // покупке впустую, а бонусы заблокируются зря. Код останется на следующий раз.
  if (out.discountRub <= 0 && (out.discountKind === "promo" || out.discountKind === "cost")) {
    out.discountKind = null; out.promoCode = null; out.promoReason = "floor";
  }
  const cust = getCustomer(email, false);
  // ownBalance === false: почта не подтверждена (вписали руками) — её бонусы не видны и не тратятся (16.12.2026)
  out.balanceRub = (ownBalance === false ? 0 : ((cust && cust.balanceRub) || 0)) + (Number(extraBalance) || 0);   // + подарок по ссылке, ещё не начисленный
  // Баллы идут в дело, только если скидки не было: не больше половины пакета,
  // не больше самого баланса и так, чтобы цена не пробила пол по себестоимости.
  if (out.discountKind && out.discountKind !== "partner") out.balanceBlockedBy = out.discountKind;
  out.balanceCanUse = out.balanceBlockedBy ? 0 : Math.max(0, Math.min(
    out.balanceRub,
    Math.floor(listPrice * MAX_BONUS_SHARE),
    afterDiscount - floorRub
  ));
  if (useBalance && out.balanceCanUse > 0) {
    out.balanceUsed = out.balanceCanUse;
    afterDiscount -= out.balanceUsed;
  }
  out.total = afterDiscount;
  return out;
}

// ── Сессия клиента: подписанная кука, чтобы email спрашивался один раз ──
// Ставится, когда человек открывает свою ПОДПИСАННУЮ ссылку (из письма или
// после оплаты). Отдельного пароля нет и не нужно: владение ссылкой и есть
// доступ, а кука просто избавляет от повторного ввода почты.
const SESS_COOKIE = "voyo_esim";
const SESS_DAYS = 180;
function sessValue(email) { return Buffer.from(normEmail(email)).toString("base64url") + "." + signEmail(email); }
function setSession(res, email) {
  if (!validEmail(email)) return;
  try {
    res.cookie(SESS_COOKIE, sessValue(email), {
      maxAge: SESS_DAYS * 24 * 3600 * 1000, httpOnly: true, sameSite: "lax",
      secure: BASE_URL.indexOf("https://") === 0, path: "/esim",
    });
  } catch (_) {}
}
function clearSession(res) { try { res.clearCookie(SESS_COOKIE, { path: "/esim" }); } catch (_) {} }
function readSession(req) {
  const raw = String((req.headers && req.headers.cookie) || "");
  const m = new RegExp("(?:^|;\\s*)" + SESS_COOKIE + "=([^;]+)").exec(raw);
  if (!m) return null;
  const parts = decodeURIComponent(m[1]).split(".");
  if (parts.length !== 2) return null;
  let email;
  try { email = Buffer.from(parts[0], "base64url").toString("utf8"); } catch (_) { return null; }
  return validEmail(email) && checkEmailSig(email, parts[1]) ? normEmail(email) : null;
}
// Покупка засчитывается один раз на заказ, где бы её ни поймали: на странице
// «оплачено» или позже на странице с QR. Клиент после СБП часто не возвращается
// на сайт, поэтому одной точки мало — заказ 739 ₽ от 16.09 так и потерялся.
function osOfUa(ua) {
  ua = String(ua || "");
  if (/iPhone|iPad|iPod/.test(ua)) return "ios";
  if (/Android/i.test(ua)) return "android";
  return "";
}
function seatOf(mmOrderId) {
  const all = readJson(ORDERS_FILE, []);
  const x = all.find((y) => y.mmOrderId === mmOrderId && y.status === "done" && !y.parentOrderId);
  if (!x) return null;
  if (x.groupOf) {
    const p = all.find((y) => y.id === x.groupOf) || {};
    const n = Number(String(x.id).split("-").pop()) || 0;
    const total = Math.max(Number(p.qty) || 0, n);
    return n > 1 ? { n, total } : null;
  }
  const q = Number(x.qty) || 1;
  return q > 1 ? { n: 1, total: q } : null;
}
function orderByProviderId(mmOrderId) {
  return readJson(ORDERS_FILE, []).find(
    (x) => x.status === "done" && (x.mmOrderId === mmOrderId || x.parentOrderId === mmOrderId)) || null;
}
function convPayload(order) {
  if (!order || !order.priceRub || order.convSent) return null;
  return { id: order.id, t: signOrder(order.id), price: Number(order.payTotalRub || order.priceRub),
           title: order.label || order.title || "eSIM", aw: process.env.ESIM_AW_PURCHASE || "" };
}
function emailOfProviderOrder(mmOrderId) {
  const o = readJson(ORDERS_FILE, []).find((x) => x.status === "done" && (x.mmOrderId === mmOrderId || x.parentOrderId === mmOrderId));
  return o && o.email ? o.email : null;
}
// Купленное в боте живёт на телефоне, а не на почте: клиентский ЛК как раз
// опознаёт человека по номеру, поэтому такие eSIM находятся по нему.
function samePhone(a, b) {
  const d = (x) => String(x || "").replace(/\D/g, "").slice(-10);
  return d(a).length === 10 && d(a) === d(b);
}
function esimsOfPhone(phone) {
  if (!phone) return [];
  return readJson(ORDERS_FILE, [])
    // куплено в боте на этот номер ИЛИ оплачено из клиентского ЛК с этим телефоном
    // (сам заказ, а не вся почта, которую в нём вписали: она не подтверждена)
    .filter((o) => o.status === "done" && o.mmOrderId &&
      ((!o.email && samePhone(o.phone, phone)) || (o.lkPhone && samePhone(o.lkPhone, phone))))
    .map((o) => ({
      label: o.label, ts: o.ts, priceRub: o.priceRub, topup: !!o.parentOrderId,
      // относительная ссылка (аудит 17.11.2026): клиент остаётся на том сайте, где открыл кабинет
      // (voyomobile.ru, .com, visa-sc.ru), а не уходит на voyotravel.ru
      url: "/esim/my?o=" + encodeURIComponent(o.parentOrderId || o.mmOrderId) +
           "&t=" + signOrder(o.parentOrderId || o.mmOrderId),
    }));
}
// ── Пакет по-русски для кабинета и страницы eSIM (28.11.2026, Андрей: «Japan Unlimited 15 Days»
// людям не нужно — «Япония · безлимит · 15 дней» и флаг страны) ──
const RU_ISO = { US: "США", GB: "Великобритания", AE: "ОАЭ", KR: "Южная Корея", CZ: "Чехия", "US-HI": "Гавайи", KT: "Северный Кипр",
  HK: "Гонконг", MO: "Макао", ZA: "ЮАР", TW: "Тайвань" };
// английские названия стран из заголовков поставщиков → ISO (для снятых с витрины пакетов и мультистрановых заголовков)
const EN_ALIAS = { usa: "US", "united states": "US", uk: "GB", "united kingdom": "GB", uae: "AE", turkey: "TR", "south korea": "KR", korea: "KR",
  "czech republic": "CZ", czechia: "CZ", russia: "RU", vietnam: "VN", "hong kong": "HK", macau: "MO", macao: "MO", taiwan: "TW" };
let _enIso = null;
function enIsoMap() {
  if (_enIso) return _enIso;
  _enIso = Object.assign({}, EN_ALIAS);
  try {
    const en = new Intl.DisplayNames(["en"], { type: "region" });
    for (let i = 65; i <= 90; i++) for (let j = 65; j <= 90; j++) {
      const c = String.fromCharCode(i, j); let n = ""; try { n = en.of(c); } catch (_) {}
      if (n && n !== c && !/unknown/i.test(n)) _enIso[n.toLowerCase()] = _enIso[n.toLowerCase()] || c;
    }
  } catch (_) {}
  return _enIso;
}
// все страны, названные в заголовке, по порядку: «China Korea Japan» → CN, KR, JP
function isoFromTitle(t) {
  const m = enIsoMap(), low = " " + String(t || "").toLowerCase().replace(/[^a-z ]+/g, " ") + " ", hits = [];
  Object.keys(m).sort((a, b) => b.length - a.length).forEach((n) => {
    const i = low.indexOf(" " + n + " ");
    if (i >= 0 && !hits.some((h) => i >= h.i && i < h.i + h.n.length + 1)) hits.push({ i, n, c: m[n] });
  });
  return hits.sort((a, b) => a.i - b.i).map((h) => h.c).filter((c, k, a) => a.indexOf(c) === k);
}
let _ruDn = null; try { _ruDn = new Intl.DisplayNames(["ru"], { type: "region" }); } catch (_) {}
function ruCountry(iso) { iso = String(iso || "").toUpperCase(); if (RU_ISO[iso]) return RU_ISO[iso]; try { return (_ruDn && _ruDn.of(iso)) || iso; } catch (_) { return iso; } }
// 29.11.2026, Андрей: несколько стран — «Китай (+3 страны)», а не перечисление через запятую
const RU_REGIONS = [[/greater china|china.*(hong|taiwan|macau)/i, "Китай (+3 страны)", "CN"], [/europe|\bEU\b/i, "Европа"], [/balkan/i, "Балканы"],
  [/middle east|gulf|gcc/i, "Ближний Восток"], [/north america/i, "Северная Америка"], [/latin|south america/i, "Латинская Америка"],
  [/caribbean/i, "Карибы"], [/africa/i, "Африка"], [/oceania|australia.*new zealand/i, "Австралия и Океания"], [/asia/i, "Азия"], [/global|world/i, "Весь мир"]];
function ruPlural(n, f) { n = Math.abs(n) % 100; const m = n % 10; return n > 10 && n < 20 ? f[2] : m > 1 && m < 5 ? f[1] : m === 1 ? f[0] : f[2]; }
// p — пакет каталога (может не найтись: старый или снятый) → { cc, name, text }
function planRu(p, label) {
  p = p || {};
  const title = String(p.title || label || "");
  const cc0 = (p.countries || []).filter(Boolean);
  const cc = cc0.filter((c) => !(c.indexOf("-") > 0 && cc0.indexOf(c.split("-")[0]) >= 0));   // США + Гавайи = США
  let name = "", flagCc = null;
  const reg = RU_REGIONS.find((x) => x[0].test(title)), named = isoFromTitle(title.replace(/^eSIM\s+/i, ""));
  if (/\btest\b/i.test(title)) name = "Тестовая eSIM";
  else if (cc.length === 1) { name = ruCountry(cc[0]); flagCc = cc[0]; }
  else if (reg) { name = reg[1]; flagCc = reg[2] || null; }
  else if (named.length) { name = ruCountry(named[0]) + (named.length > 1 ? " (+" + (named.length - 1) + " " + ruPlural(named.length - 1, ["страна", "страны", "стран"]) + ")" : ""); flagCc = named[0]; }
  else if (cc.length > 1) name = cc.length + " " + ruPlural(cc.length, ["страна", "страны", "стран"]);
  if (!name) { const m = title.match(/^(?:eSIM\s+)?([A-Za-z][A-Za-z .&'-]*?)\s+(?:\d|Unlimited)/); name = m ? m[1] : title.split(" · ")[0].replace(/^eSIM\s*/, ""); }
  const gb = Number(p.dataGb) || 0, days = Number(p.days) || 0;
  const data = p.unlimited ? "безлимит" : gb ? (String(Math.round(gb * 10) / 10).replace(".", ",") + " ГБ" + (p.daily ? " в день" : "")) : "";
  const tail = String(label || "").split(" · ").slice(1)   // в старых заказах объём и срок уже по-русски в label
    .filter((x) => !/^замена$/i.test(x)).map((x) => x.replace(/^(\d+)\s*дн\.?$/, (m0, n) => n + " " + ruPlural(+n, ["день", "дня", "дней"])));
  const parts = [name].concat(data || days ? [data, days ? days + " " + ruPlural(days, ["день", "дня", "дней"]) : ""] : tail).filter(Boolean);
  return { cc: flagCc, name, text: parts.join(" · ") };
}
// Срок действия, замеченный при открытии страницы eSIM: по нему список в кабинете пишет «истекла»
const EXPIRY_FILE = path.join(DIR, "esim-expiry.json");
function noteExpiry(orderId, usage, cancelled) {
  if (orderId && cancelled) {   // аннулирована у поставщика (возврат) — 29.11.2026
    const all0 = readJson(EXPIRY_FILE, {});
    if (!(all0[orderId] && all0[orderId].cancelled)) { all0[orderId] = { expired: true, cancelled: true, ends: null, ts: Date.now() }; writeJson(EXPIRY_FILE, all0); }
    return;
  }
  if (!orderId || !usage || !Array.isArray(usage.packages)) return;
  const all = readJson(EXPIRY_FILE, {});
  const ex = usage.expired ? (usage.expiredAt || new Date().toISOString()) : null;
  const ends = usage.packages.map((x) => x.expiresAt && (x.activatedAt || Number(x.usedMb) > 0) ? x.expiresAt : null).filter(Boolean).sort().slice(-1)[0] || null;
  const prev = all[orderId] || {};
  // 09.12.2026: известную дату окончания не затираем пустой (поставщик после конца пакета её больше не отдаёт)
  const ends2 = ends || prev.ends || null;
  const uu = !!usage.usedUp;
  if (prev.expired === !!ex && prev.ends === ends2 && !!prev.usedUp === uu) { if (Date.now() - (prev.ts || 0) > 6 * 3600e3) { prev.ts = Date.now(); writeJson(EXPIRY_FILE, all); } return; }
  all[orderId] = Object.assign({ expired: !!ex, ends: ends2, ts: Date.now() }, uu ? { usedUp: true } : {});
  writeJson(EXPIRY_FILE, all);
}
function expiredOf(orderId, exp) {
  const x = (exp || {})[orderId];
  return !!(x && (x.expired || (x.ends && new Date(x.ends).getTime() <= Date.now())));
}
// Пункты списка кабинета (esimsOf/esimsOfPhone) дополняем: пакет по-русски, флаг, «истекла»
function catalogNow() {   // сохранённые каталоги всех поставщиков, мгновенно (для названий — свежесть не важна)
  return { products: [].concat(((loadCatalogFile() || {}).products) || [], ((loadEaCatalog() || {}).products) || [], ((loadTsimCatalog() || {}).products) || []) };
}
function enrichList(list, cat) {
  const orders = readJson(ORDERS_FILE, []), exp = readJson(EXPIRY_FILE, {});
  const list2 = list.map((it) => {
    const id = decodeURIComponent(((String(it.url || "").match(/[?&]o=([^&]+)/) || [])[1]) || "");
    const o = orders.find((x) => x.mmOrderId === id && !x.parentOrderId) || {};
    const r = planRu(((cat && cat.products) || []).find((x) => x.id === o.productId), o.label || it.label);
    // 09.12.2026: аннулированная у нас (annulledAt: возврат, замена) — тоже «Аннулирована», не ждём опроса поставщика
    const cancelled = !!(exp[id] && exp[id].cancelled) || !!o.annulledAt;
    return Object.assign({}, it, { plan: r.text, cc: r.cc, expired: cancelled || expiredOf(id, exp), cancelled,
      usedUp: !cancelled && !!(exp[id] && exp[id].usedUp), oid: id });
  });
  // 09.12.2026: одна eSIM — одна карточка. Продления раньше шли отдельными карточками с тем же названием
  // (у s.tutakov три «Китая» и два «Казахстана»): теперь они сворачиваются в карточку самой eSIM,
  // а в ней счётчик «продлевали N раз». Место в списке — по последнему действию (покупке или продлению).
  const out = [], byOid = {};
  for (const it of list2) {
    const k = it.oid || it.url;
    const c = k && byOid[k];
    if (!c) { const n = Object.assign({}, it, { topups: it.topup ? 1 : 0 }); if (k) byOid[k] = n; out.push(n); continue; }
    if (it.topup) c.topups++;
    if (!it.topup && c.topup) Object.assign(c, { plan: it.plan, cc: it.cc, label: it.label, topup: false });
    c.ts = Math.max(Number(c.ts) || 0, Number(it.ts) || 0) || c.ts;
  }
  return out;
}
// Продления eSIM Access: список запоминаем на 10 минут, при сбое поставщика берём последний удачный (до суток).
// Страница, расчёт цены и оплата видят один и тот же список: 05.12.2026 первый запрос цены после
// открытия страницы ловил таймаут eSIM Access и отвечал «Пакет не найден» — промокод не применялся.
const _eaTops = new Map();
async function eaTopups(parent, rate) {
  const c = _eaTops.get(parent);
  if (c && Date.now() - c.ts < 10 * 60e3 && c.list.length) return c.list;
  let list = null;
  for (let i = 0; i < 2 && !(list && list.length); i++) {
    try { list = await esimaccess.listTopups(parent, rate); } catch (e) { list = null; if (i === 0) await new Promise((r) => setTimeout(r, 800)); }
  }
  if (list && list.length) { _eaTops.set(parent, { ts: Date.now(), list }); return list; }
  return c && Date.now() - c.ts < 864e5 ? c.list : (list || []);
}
// Срок узнаём, только когда клиент открывает страницу eSIM. Чтобы список в кабинете сам замечал «Срок истёк»
// и «Аннулирована» у давно не открытых, после показа кабинета тихо опрашиваем такие eSIM через ту же ручку
// /esim/api/my (не чаще раза в 6 ч на eSIM, по одной в 1,5 с, до 8 за раз) — 29.11.2026
const _freshAt = new Map();
function freshenExpiry(items) {
  const exp = readJson(EXPIRY_FILE, {}), now = Date.now();
  const ids = items.filter((it) => it.oid && !it.topup && !it.cancelled && !it.expired && now - (it.ts || 0) > 864e5)
    .map((it) => it.oid).filter((id, k, a) => a.indexOf(id) === k)
    .filter((id) => !(exp[id] && now - (exp[id].ts || 0) < 6 * 3600e3) && now - (_freshAt.get(id) || 0) > 6 * 3600e3).slice(0, 8);
  if (!ids.length) return;
  ids.forEach((id) => _freshAt.set(id, now));
  const http = require("http");
  (function next(k) {
    if (k >= ids.length) return;
    const id = ids[k];
    const rq = http.get({ host: "127.0.0.1", port: Number(process.env.PORT) || 3000, timeout: 30000,
      path: "/esim/api/my?o=" + encodeURIComponent(id) + "&t=" + signOrder(id), headers: { Host: "voyomobile.ru", "x-voyo-internal": "freshen" } },
    (r) => { r.resume(); r.on("end", () => setTimeout(() => next(k + 1), 1500)); });
    rq.on("timeout", () => rq.destroy()); rq.on("error", () => setTimeout(() => next(k + 1), 1500));
  })(0);
}
function esimsOf(email) {
  return readJson(ORDERS_FILE, [])
    .filter((o) => o.email === email && o.status === "done" && o.mmOrderId)
    .map((o) => ({
      label: o.label, ts: o.ts, priceRub: o.priceRub, topup: !!o.parentOrderId,
      // относительная ссылка (аудит 17.11.2026): клиент остаётся на том сайте, где открыл кабинет
      // (voyomobile.ru, .com, visa-sc.ru), а не уходит на voyotravel.ru
      url: "/esim/my?o=" + encodeURIComponent(o.parentOrderId || o.mmOrderId) +
           "&t=" + signOrder(o.parentOrderId || o.mmOrderId),
    }));
}
function checkSig(orderId, t) {
  const a = Buffer.from(signOrder(orderId)), b = Buffer.from(String(t || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ═══════════════ mount ═══════════════
// opts.fetchCbrRates — общий с калькулятором источник курса ЦБ из server.js
// Письмо клиенту VSC mobile (карточка с brand: "vsc"): знак VSC вместо VOYO, ссылки
// на страницы eSIM с ?b=vsc, витрина — voyomobile.ru/vsc. Письма директору не трогаем.
const OUR_URL_RE = /https?:\/\/(?:[a-z0-9-]+\.)?(?:voyotravel\.ru|voyomobile\.ru|voyomobile\.com|voyovoyo\.ru)(\/[^\s"'<>]*)?/g;
// Название поставщика клиенту не показываем (21.10.2026, Андрей: «на карточках видно название нашего
// поставщика eSIM Access — убери с витрины отовсюду»). В поле operator у пакетов поставщики пишут себя
// или перепродавца (eSIM Access, Airalo, Sparks, eSIMGo, NextLink, TSimTech…), а не сеть. Клиенту
// уходит только настоящая сотовая сеть из белого списка, остальное — пусто (витрина, «Моя eSIM» и бот
// пустое поле просто не выводят). Внутри сервера и в админке operator прежний.
const REAL_NETWORKS = { "3": "Three", "Three": "Three", "Vinaphone": "Vinaphone", "Yettel": "Yettel", "Bouygues": "Bouygues",
  "U Mobile": "U Mobile", "IIJ": "IIJ", "True": "True", "Etisalat": "Etisalat" };
function publicOperator(op) { return REAL_NETWORKS[String(op || "").trim()] || ""; }
// Пакеты «Europe» покрывают не всю Европу: в «Europe (35 areas)» нет Франции, в части — Швейцарии или
// Великобритании. 21.10.2026 клиентка с таким пакетом осталась во Франции без сети. Теперь витрина и бот
// подписывают пакет «без Франции» и т. п. — по крупным странам, которых в нём нет (родительный падеж).
const EU_MAJOR = { FR: "Франции", DE: "Германии", IT: "Италии", ES: "Испании", GB: "Великобритании", NL: "Нидерландов",
  PT: "Португалии", GR: "Греции", CH: "Швейцарии", AT: "Австрии", CZ: "Чехии", PL: "Польши", BE: "Бельгии",
  // 21.10.2026, Андрей: «если в каких-то европейских пакетах нет другой страны — тоже подписывай»
  HU: "Венгрии", HR: "Хорватии", SE: "Швеции", NO: "Норвегии", DK: "Дании", FI: "Финляндии", IE: "Ирландии",
  RO: "Румынии", BG: "Болгарии", CY: "Кипра", MT: "Мальты", SI: "Словении", SK: "Словакии", LT: "Литвы",
  LV: "Латвии", EE: "Эстонии", LU: "Люксембурга", IS: "Исландии" };
function europeGaps(p) {
  const cc = (p && p.countries) || [];
  if (!/europe|европ/i.test(String((p && p.title) || "")) || cc.length < 10) return [];
  return Object.keys(EU_MAJOR).filter((c) => cc.indexOf(c) < 0).map((c) => EU_MAJOR[c]);
}
// остальные страницы стран (≈150) — общим списком с витриной, см. public/esim-lands.json
// список правит Андрей Петров (esimdeploy) — читаем на лету
const esimContent = require("./esim-content");
const esimPage = esimContent.pageFile;   // на доменах eSIM — версия Петрова (esim-site/), на voyotravel.ru — public/
const esimLands = esimContent.jsonWatch(esimContent.landsFile(), {});
const ESIM_EXTRA_LANDS = { has: (k) => Object.prototype.hasOwnProperty.call(esimLands(), k) };
function vscUrl(u) {
  const m = /^(https?:\/\/[^/]+)(\/[^?#]*)?(\?[^#]*)?/.exec(u);
  if (!m) return u;
  const p = m[2] || "/", q = m[3] || "";
  if (/^\/(esim\/?)?$/.test(p) || ESIM_EXTRA_LANDS.has(p.replace(/\/+$/, "")) || /^\/(turkey|china|vietnam|thailand|egypt|georgia|japan|dubai|usa|italy|france|spain|uk|indonesia|europe|germany|czech|greece|cyprus|montenegro|serbia|hungary|portugal|netherlands|maldives|srilanka|india|philippines|singapore|dominicana|southafrica|tanzania|korea|saudi|morocco|jordan|nepal|cambodia|malaysia|australia|newzealand|brazil|argentina|peru|canada)\/?$/.test(p)) return "https://voyomobile.ru/vsc" + q;
  if (/^\/esim\//.test(p) && !/[?&]b=vsc/.test(q)) return m[1] + p + (q ? q + "&" : "?") + "b=vsc";
  return u;
}
// знак VSC для писем: «V | S | C» вместо картинки VOYO (22.11.2026)
const VSC_MARK = '<span style="display:inline-block;vertical-align:middle;font-family:ui-rounded,-apple-system,Arial,sans-serif;font-size:17px;font-weight:800;letter-spacing:.04em;color:#0f1b2c">V<span style="color:#9aa3b2;font-weight:300"> | </span>S<span style="color:#9aa3b2;font-weight:300"> | </span>C</span>';
function vscText(s) {
  return String(s == null ? "" : s).replace(/<img[^>]*voyo-logo\.png[^>]*>/g, VSC_MARK).replace(/VOYO mobile/g, "VSC mobile").replace(/VOYO/g, "VSC").replace(OUR_URL_RE, vscUrl);
}
function isVscEmail(to) {
  const em = normEmail(String(to || ""));
  if (!em || /@visa-sc\.ru$/.test(em)) return false;
  const c = getCustomer(em, false);
  return !!(c && c.brand === "vsc");
}
function brandMail(m) {
  if (!m || !isVscEmail(m.to)) return m;
  return Object.assign({}, m, { subject: vscText(m.subject), html: m.html ? vscText(m.html) : m.html,
    text: m.text ? vscText(m.text) : m.text, fromName: "VSC mobile" });
}

function mount(app, opts) {
  if (opts && opts.sendMail) { const rawSend = opts.sendMail; opts.sendMail = (m) => rawSend(brandMail(m)); }
  const fetchCbr = (opts && opts.fetchCbrRates) || null;
  async function usdRate() {
    try { if (fetchCbr) { const c = await fetchCbr(); if (c && c.rates && c.rates.USD) return c.rates.USD; } } catch (_) {}
    return USD_FALLBACK;
  }

  app.get("/esim", (req, res) => {
    res.set("Cache-Control", "no-cache");   // eSIM: каждый раз сверяется с сервером (ETag), но «назад» и повторный заход мгновенные (16.12.2026)
    esimContent.sendPage(req, res, "esim.html");   // canonical — из esim-site/esim-seo.json (Петров), 14.12
  });

  // Ценовые страницы: voyomobile.ru/67 — те же пакеты, но вместо 69 ₽ стоят 67 ₽.
  // Цена меняется только для запросов с этой страницы (tier=67): основной сайт и
  // бот не затронуты. Правило в одном месте — каталог, расчёт и оплата берут его.
  const PRICE_TIERS = { "67": { 69: 67 } };
  function tierRub(rub, tier) {
    const t = PRICE_TIERS[String(tier || "")];
    return (t && t[rub] != null) ? t[rub] : rub;
  }

  // Каталог для витрины: цены уже в ₽, закупка отдаётся только с админ-кодом
  app.get("/esim/api/catalog", async (req, res) => {
    try {
      const [cat, rate] = await Promise.all([getCatalog(false), usdRate()]);
      const adm = String(req.query.adm || "") === ADMIN_CODE;
      // ?land=1 — запрос со страницы страны: там показываем и короткие сроки
      const land = String(req.query.land || "") === "1";
      // можно ли докупить трафик на эту же eSIM: у MobiMatter — есть продления того же
      // семейства на все страны пакета, у eSIM Access — флаг из каталога, у TSim продлений нет
      const fam = new Map();
      (cat.addons || []).forEach((a) => { if (!fam.has(a.familyId)) fam.set(a.familyId, []); fam.get(a.familyId).push(a.countries || []); });
      const canTop = (p) => !!p.topup || (!!p.familyId &&
        (fam.get(p.familyId) || []).some((cs) => (p.countries || []).every((c) => cs.indexOf(c) >= 0)));
      let products = cat.products
        .filter((p) => adm || (!isTestProduct(p) && !(tsimAdmOnly() && isTsimId(p.id)) && !(eaAdmOnly() && isEaId(p.id))))
        .filter((p) => land || adm || !p.landOnly)
        .map((p) => {
        const o = {
          id: p.id, title: p.title || "", operator: adm ? (p.operator || "") : publicOperator(p.operator), countries: p.countries || [],
          dataGb: p.dataGb, unlimited: !!p.unlimited, daily: !!p.daily, days: p.days,
          fiveG: !!p.fiveG, hotspot: p.hotspot !== false, priceRub: tierRub(retailFor(p, rate), req.query.tier),
          note: packNote(p), ruPick: isRuServicesPick(p), topup: canTop(p), without: europeGaps(p),
        };
        if (adm) { o.src = p.src || "mobimatter"; o.costUsd = p.costUsd; o.costRub = costFor(p, rate); o.marginRub = o.priceRub - o.costRub; }
        return o;
      });
      products = hideSupplierDups(products);
      res.json({ success: true, demo: cat.source === "demo", live: provider.ready(), pay: tbank.ready(), updatedAt: cat.ts, usdRate: Math.round(rate * 100) / 100, markup: adm ? markupLabel() : undefined, perGb: SHOW_PER_GB, products });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });

  // Покупка. Пока эквайринг не подключён — принимаем ЗАЯВКУ с телефоном:
  // менеджер выставляет счёт, покупает пакет в портале и шлёт клиенту QR.
  // Когда подключим оплату ЛК, сюда встанет: оплата → provider.createOrder →
  // QR клиенту автоматически (в ЛК + письмо/чат под VOYO).
  app.post("/esim/api/order", (req, res) => {
    const b = req.body || {};
    const phone = String(b.phone || "").trim().slice(0, 30);
    if (phone.replace(/\D/g, "").length < 10) return res.status(400).json({ success: false, message: "Нужен телефон." });
    const order = {
      id: crypto.randomBytes(6).toString("hex"), ts: Date.now(), status: "lead",
      productId: String(b.productId || "").slice(0, 64), label: String(b.label || "").slice(0, 120),
      priceRub: Number(b.priceRub) || null, phone,
      ads: adsource.readAds(req, b),
      lang: adsource.readLang(req, b),
    };
    const orders = readJson(ORDERS_FILE, []);
    orders.unshift(order);
    writeJson(ORDERS_FILE, orders.slice(0, 5000));
    // уведомление менеджеру — тем же каналом, что заявки с visa-sc.com
    if (opts && opts.sendMail) {
      opts.sendMail({
        to: "director@visa-sc.ru",
        subject: "VOYO eSIM: заявка " + (order.label || order.productId),
        text: "Новая заявка на eSIM с voyotravel.ru/esim\n\nПакет: " + (order.label || "—") +
          "\nЦена для клиента: " + (order.priceRub ? order.priceRub + " ₽" : "—") +
          "\nТелефон клиента: " + phone +
          "\nИсточник: " + adsource.describeAds(order.ads) +
          "\nЯзык телефона: " + (order.lang || "—") +
          "\nID продукта MobiMatter: " + (order.productId || "—") +
          "\n\nКупить пакет: partner.mobimatter.com → Buy eSIMs (найти по ID) → QR-код отправить клиенту." +
          "\nПосле покупки возьмите номер заказа (AKGR-…) и откройте voyotravel.ru/esim/mylink?adm=КОД&o=НОМЕР — " +
          "получится персональная ссылка «Моя eSIM» для клиента (остаток трафика, QR, продление). Отправьте её вместе с QR.",
      }).then((r) => { if (r && !r.ok) console.error("esim mail:", r.error); }).catch((e) => console.error("esim mail:", e.message));
    }
    res.json({ success: true, pending: true });
  });

  // Пакет кончился. Поставщики считают трафик по суткам и на новые сутки
  // обнуляют счётчик — у суточного тарифа после окончания срока остаток снова
  // выглядит «полным» (клиент 17.09.2026: «вчера симка закончилась, а сегодня
  // показывает полный пакет»). Поэтому окончание определяем по сроку сами и
  // отдаём отдельным полем, а не доверяем цифре остатка.
  // boughtTs/days (29.11.2026): у MobiMatter закончившийся пакет просто пропадает из списка — установленная eSIM
  // с пустыми пакетами, купленная раньше срока пакета (и не меньше 3 дней назад), закончилась. Раньше такие
  // висели в кабинете «действующими» (две китайские Андрея с сентября).
  function markExpiry(usage, boughtTs, days) {
    if (!usage || !Array.isArray(usage.packages)) return usage;
    const now = Date.now();
    // 09.12.2026: MobiMatter после конца пакета отдаёт пустой список И «не установлена» (status Available) —
    // японская eSIM Андрея показалась «Ждёт установки» с развёрнутым QR. Поэтому пустой список через срок
    // пакета — «закончилась» без оглядки на installed, а для показа считаем её установленной (QR свёрнут).
    if (!usage.packages.length && boughtTs && now - Number(boughtTs) > Math.max(3, Number(days) || 0) * 864e5) {
      usage.expired = true; usage.expiredAt = null; usage.gone = true; usage.installed = true; return usage;
    }
    usage.packages.forEach((p) => {
      // только для начатых пакетов: у неактивированной eSIM в этом поле у части
      // поставщиков лежит срок установки, а не конец интернета
      const started = Boolean(p.activatedAt) || Number(p.usedMb) > 0;
      p.expired = Boolean(started && p.expiresAt && new Date(p.expiresAt).getTime() <= now);
    });
    const dated = usage.packages.filter((p) => p.expiresAt);
    usage.expired = dated.length > 0 && dated.length === usage.packages.length && dated.every((p) => p.expired);
    usage.expiredAt = usage.expired
      ? usage.packages.map((p) => p.expiresAt).sort().slice(-1)[0] : null;
    return usage;
  }

  // Манифест «приложения» VOYO mobile: Android предлагает «Установить», иконка на экране
  // открывает кабинет или страницу eSIM сразу с входом (подписанная ссылка в start_url).
  // На iPhone иконка открывается отдельно от Safari, без его cookies, поэтому вход в ссылке.
  app.get("/esim/app.webmanifest", (req, res) => {
    const start = String(req.query.start || "");
    const ok = /^\/esim\/(account|my)(\?[A-Za-z0-9=&%._-]{0,300})?$/.test(start);
    res.set("Content-Type", "application/manifest+json; charset=utf-8");
    res.set("Cache-Control", "no-store");
    res.send(JSON.stringify({
      id: req.query.b === "vsc" ? "/esim/app-vsc" : "/esim/app",
      name: req.query.b === "vsc" ? "VSC mobile" : "VOYO mobile", short_name: req.query.b === "vsc" ? "VSC mobile" : "VOYO mobile",
      description: "eSIM для поездок: QR-коды, остаток трафика и продление",
      start_url: ok ? start : "/esim/account", scope: "/esim", display: "standalone",
      background_color: "#f5f7fb", theme_color: "#f5f7fb", lang: "ru",
      icons: req.query.b === "vsc" ? [
        { src: "/vsc-icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/vsc-icon.png", sizes: "512x512", type: "image/png", purpose: "any" },
      ] : [
        { src: "/favicon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/favicon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      ],
    }));
  });

  // ═══ «Моя eSIM» — страница клиента: остаток, срок, QR, продление ═══
  app.get("/esim/my", (req, res) => {
    res.set("Cache-Control", "no-cache");   // eSIM: каждый раз сверяется с сервером (ETag), но «назад» и повторный заход мгновенные (16.12.2026)
    res.sendFile(esimPage(req, "esim-my.html"));
  });

  // Данные eSIM клиента: заказ (QR/LPA) + живой остаток + совместимые топапы в ₽
  // «Путешествуете не одни?» на странице eSIM: свой промокод покупателя и ссылка (22.11.2026)
  const refOf = (owner, req) => {
    const c = owner ? getCustomer(owner, false) : null;
    if (!c || !c.refCode) return null;
    const link = REF_SITE + "/?ref=" + c.refCode;
    return { code: c.refCode, bonus: REF_BONUS_RUB, link: req.query.b === "vsc" ? vscUrl(link) : link };
  };
  app.get("/esim/api/my", async (req, res) => {
    const o = String(req.query.o || "").slice(0, 40);
    if (!o || !checkSig(o, req.query.t)) return res.status(403).json({ success: false, message: "Ссылка недействительна." });
    // eSIM от TSim и eSIM Access: те же поля страницы, продлений пока нет
    if (isTsimId(o) || isEaId(o)) {
      const who = isEaId(o) ? esimaccess : tsim;
      try {
        const rate = await usdRate();
        const [view, usage, topups, cat] = await Promise.all([
          who.getOrderView(o), who.getUsage(o).catch(() => null),
          isEaId(o) ? eaTopups(o, rate) : [],
          catalogNow(),
        ]);
        const owner = emailOfProviderOrder(o);
        const first0 = readJson(ORDERS_FILE, []).find((x) => x.mmOrderId === o && !x.parentOrderId) || {};
        const prod0 = ((cat && cat.products) || []).find((x) => x.id === first0.productId);
        const cancelled0 = !!(usage && usage.canceled) || !!first0.annulledAt;   // 09.12.2026
        markExpiry(usage, first0.ts, prod0 && prod0.days); noteExpiry(o, usage, cancelled0);
        const plan0 = planRu(prod0, first0.label || view.title);
        const mine = !!owner && readSession(req) === owner;   // ссылка на одну eSIM не открывает весь кабинет (16.12.2026)
        return res.json({
          success: true, pay: tbank.ready(), you: owner || readSession(req),
          conv: convPayload(orderByProviderId(o)), seat: seatOf(o), acc: mine ? { e: owner, t: signEmail(owner) } : null, ref: refOf(owner, req),
          order: { id: o, state: "Completed", title: view.title, operator: publicOperator(view.operator), qrDataUrl: view.qrDataUrl,
            lpa: view.lpa, activationCode: view.activationCode, smdp: view.smdp, apn: view.apn, iccid: view.iccid,
            plan: plan0.text, cc: plan0.cc, cancelled: cancelled0 },
          usage, topups: (cancelled0 || (usage && usage.expired)) ? [] : topups,
        });
      } catch (e) {
        const nf = Number(e.tsimCode) === 1006 || Number(e.eaCode) === 310272;
        return res.status(nf ? 404 : 500).json({ success: false, message: nf ? "Заказ не найден." : e.message });
      }
    }
    try {
      const [order, usage, cat, rate] = await Promise.all([
        provider.getOrder(o),
        provider.getUsage(o).catch(() => null), // остаток может быть недоступен у отдельных операторов — страница переживёт
        getCatalog(false), usdRate(),
      ]);
      const li = (order && order.orderLineItem) || {};
      const det = {};
      (li.lineItemDetails || []).forEach((x) => { det[String(x.name || "").trim()] = x.value; });
      const familyId = String(li.productFamilyId || "");
      // Список продлений у поставщика бывает диким: у одного пакета 258 вариантов
      // с дублями («+1 ГБ на 14 дней» 14 раз) и немонотонными ценами. Причёсываем:
      //  1) одинаковые «объём+срок» схлопываем в самый дешёвый;
      //  2) выкидываем заведомо невыгодные — те, где за те же деньги есть больше ГБ;
      //  3) сортируем от меньшего объёма к большему и показываем не больше 8.
      const byKey = new Map();
      // У одного «семейства» поставщика продления на десяток направлений сразу:
      // Турция, Китай, США… Клиенту показываем только те, что покрывают все
      // страны его eSIM (02.10.2026 сингапурцу продали «Turkey 3 GB»).
      // исходный пакет, а не продление: продления лежат в заказах с тем же номером
      const first = readJson(ORDERS_FILE, []).find((x) => x.mmOrderId === o && !x.parentOrderId) || {};
      const base = ((cat.products || []).find((x) => x.id === first.productId) || {});
      const need = (base.countries || []).filter(Boolean);
      const fits = (a) => !need.length || need.every((c) => (a.countries || []).indexOf(c) >= 0);
      (cat.addons || []).filter((a) => a.familyId === familyId && fits(a)).forEach((a) => {
        const price = toRetailRub(a.costUsd, rate);
        const key = (a.unlimited ? "inf" : a.dataGb) + "/" + a.days;
        const prev = byKey.get(key);
        if (!prev || price < prev.priceRub) {
          byKey.set(key, { id: a.id, title: a.title, dataGb: a.dataGb, unlimited: !!a.unlimited, days: a.days, priceRub: price });
        }
      });
      const vol = (t) => (t.unlimited ? 1e6 : Number(t.dataGb) || 0);
      const uniq = Array.from(byKey.values());
      const topups = uniq
        .filter((t) => !uniq.some((o) => o !== t && o.priceRub <= t.priceRub && vol(o) >= vol(t) && (o.days || 0) >= (t.days || 0)
                                          && (o.priceRub < t.priceRub || vol(o) > vol(t) || (o.days || 0) > (t.days || 0))))
        .sort((x, y) => vol(x) - vol(y) || x.priceRub - y.priceRub)
        .slice(0, 8);
      const owner = emailOfProviderOrder(o);
      const mine = !!owner && readSession(req) === owner;   // ссылка на одну eSIM не открывает весь кабинет (16.12.2026)
      const cancelled = /refund|cancel/i.test(String((order && order.orderState) || ""));
      markExpiry(usage, first.ts, base.days); noteExpiry(o, usage, cancelled);
      const plan1 = planRu(base.id ? base : null, first.label || li.title);
      res.json({
        success: true, pay: tbank.ready(), you: owner || readSession(req), seat: seatOf(o),
        acc: mine ? { e: owner, t: signEmail(owner) } : null, ref: refOf(owner, req),
        order: {
          id: o, state: (order && order.orderState) || null, title: li.title || "", operator: publicOperator(li.providerName),
          qrDataUrl: det.QR_CODE || null, lpa: det.LOCAL_PROFILE_ASSISTANT || null,
          activationCode: det.ACTIVATION_CODE || null, smdp: det.SMDP_ADDRESS || null,
          apn: det.ACCESS_POINT_NAME || null, iccid: det.ICCID || null,
          plan: plan1.text, cc: plan1.cc, cancelled,
        },
        usage, topups: (usage && usage.expired) || cancelled ? [] : topups,
      });
    } catch (e) {
      const code = e.response && e.response.status;
      res.status(code === 404 ? 404 : 500).json({ success: false, message: code === 404 ? "Заказ не найден." : e.message });
    }
  });

  // Заявка на продление (топап). Пока без эквайринга — письмо менеджеру;
  // с оплатой здесь встанет: оплата → provider.createTopup → трафик добавлен.
  app.post("/esim/api/my/topup", (req, res) => {
    const b = req.body || {};
    const o = String(b.o || "").slice(0, 40);
    if (!o || !checkSig(o, b.t)) return res.status(403).json({ success: false });
    const phone = String(b.phone || "").trim().slice(0, 30);
    if (phone.replace(/\D/g, "").length < 10) return res.status(400).json({ success: false, message: "Нужен телефон." });
    const lead = {
      id: crypto.randomBytes(6).toString("hex"), ts: Date.now(), status: "topup-lead",
      parentOrderId: o, productId: String(b.productId || "").slice(0, 64),
      label: String(b.label || "").slice(0, 120), priceRub: Number(b.priceRub) || null, phone,
    };
    const orders = readJson(ORDERS_FILE, []);
    orders.unshift(lead);
    writeJson(ORDERS_FILE, orders.slice(0, 5000));
    if (opts && opts.sendMail) {
      opts.sendMail({
        to: "director@visa-sc.ru",
        subject: "VOYO eSIM: ПРОДЛЕНИЕ " + (lead.label || lead.productId),
        text: "Клиент просит продлить интернет (топап) со страницы «Моя eSIM»\n\nИсходный заказ MobiMatter: " + o +
          "\nТопап: " + (lead.label || "—") + "\nЦена для клиента: " + (lead.priceRub ? lead.priceRub + " ₽" : "—") +
          "\nТелефон клиента: " + phone + "\nID топап-продукта: " + (lead.productId || "—") +
          "\n\nВыполнить: partner.mobimatter.com → Order History & Topup → найти заказ " + o + " → Topup.",
      }).then((r) => { if (r && !r.ok) console.error("esim topup mail:", r.error); }).catch((e) => console.error("esim topup mail:", e.message));
    }
    res.json({ success: true, pending: true });
  });

  // Генератор клиентской ссылки для менеджера (после ручной покупки в портале)
  app.get("/esim/mylink", (req, res) => {
    if (String(req.query.adm || "") !== ADMIN_CODE) return res.status(403).send("Нет доступа.");
    const o = String(req.query.o || "").trim().slice(0, 40);
    if (!o) return res.send("Добавьте &o=НОМЕР_ЗАКАЗА (AKGR-…) к адресу.");
    const url = "https://voyotravel.ru/esim/my?o=" + encodeURIComponent(o) + "&t=" + signOrder(o);
    res.set("Content-Type", "text/html; charset=utf-8");
    res.send('<meta name="viewport" content="width=device-width,initial-scale=1"/><body style="font-family:-apple-system,sans-serif;padding:24px;line-height:1.6">' +
      "<b>Ссылка «Моя eSIM» для клиента:</b><br/><a href=\"" + url + "\">" + url + "</a><br/><br/>Отправьте её клиенту вместе с QR-кодом — там остаток трафика, QR и продление.</body>");
  });

  // ═══════════════ ОНЛАЙН-ОПЛАТА (Т-Касса) ═══════════════
  // Цикл: /pay/start → ссылка Т-Банка → клиент платит → вебхук /pay/notify →
  // покупаем eSIM у поставщика → клиент попадает на «Мою eSIM» с QR.
  // Заводить номенклатуру в банке не нужно: сумма и позиция чека уходят в Init.

  // Служебные пакеты MobiMatter ($0.01, «Test 1 GB»/«Test 2 GB») нужны только нам
  // для сквозной проверки оплаты — интернета они не дают. Клиенту их не показываем
  // и не продаём; нам самим они видны по adm-коду.
  function isTestProduct(p) {
    return Number(p.costUsd) <= 0.05 || /(^|\s)test\b/i.test(String(p.title || ""));
  }

  // Один и тот же пакет (страны, объём, срок) у разных поставщиков показываем
  // один раз — по меньшей цене, кто бы её ни давал. Если цена совпала, оставляем
  // MobiMatter: там самый большой депозит (решение Андрея 16.09.2026), затем
  // TSim, затем eSIM Access. Дубли внутри одного поставщика не трогаем.
  function supplierRank(p) { return isEaId(p.id) ? 2 : (isTsimId(p.id) ? 1 : 0); }
  function hideSupplierDups(list) {
    const key = (p) => p.countries.slice().sort().join(",") + "|" + (p.unlimited ? "u" : p.dataGb) + "|" + (p.daily ? "d" : "") + "|" + p.days;
    const best = new Map(); // ключ → { price: минимальная цена, rank: лучший поставщик по этой цене }
    list.forEach((p) => {
      const k = key(p), r = supplierRank(p), b = best.get(k);
      const t = p.topup ? 0 : 1;
      if (!b || p.priceRub < b.price || (p.priceRub === b.price && (t < b.t || (t === b.t && r < b.rank)))) best.set(k, { price: p.priceRub, rank: r, t });
    });
    return list.filter((p) => {
      const b = best.get(key(p));
      return p.priceRub === b.price && supplierRank(p) === b.rank && (p.topup ? 0 : 1) === b.t;
    });
  }

  function findProduct(cat, id) {
    const inMain = (cat.products || []).find((x) => x.id === id);
    if (inMain) return { item: inMain, addon: false };
    const inAdd = (cat.addons || []).find((x) => x.id === id);
    return inAdd ? { item: inAdd, addon: true } : null;
  }
  function labelFor(p) {
    const gb = String(p.dataGb).replace(".", ",");
    const vol = p.unlimited ? "безлимит" : (gb + (p.daily ? " ГБ в день" : " ГБ"));
    return "eSIM " + (p.title || "") + " · " + vol + (p.days ? (" · " + p.days + " дн.") : "");
  }
  function findLocal(id) {
    const orders = readJson(ORDERS_FILE, []);
    const i = orders.findIndex((o) => o.id === id);
    return i < 0 ? null : { orders, i, order: orders[i] };
  }
  function saveLocal(orders) { writeJson(ORDERS_FILE, orders.slice(0, 5000)); }

  // Такой же пакет у MobiMatter (страны, объём, срок) с закупкой не дороже оплаченного
  async function mmTwin(tsimProductId, paidRub) {
    const [cat, rate] = await Promise.all([getMmCatalog(false), usdRate()]);
    const t = ((loadTsimCatalog() || {}).products || []).find((x) => x.id === tsimProductId);
    if (!t || t.daily) return null;
    const cs = t.countries.slice().sort().join(",");
    return (cat.products || [])
      .filter((p) => !p.unlimited && !isTestProduct(p) && p.dataGb === t.dataGb && (p.days || 0) >= (t.days || 0) &&
        (p.countries || []).slice().sort().join(",") === cs && toCostRub(p.costUsd, rate) <= Number(paidRub || 0))
      .sort((a, b) => a.costUsd - b.costUsd)[0] || null;
  }

  // Кредит TSim на исходе: одно письмо на каждое пересечение резерва
  function checkTsimCredit() {
    const left = tsimLeftUsd(), w = readJson(TSIM_WATCH_FILE, {});
    if (left >= TSIM_RESERVE_USD) { if (w.lowSent) { w.lowSent = 0; writeJson(TSIM_WATCH_FILE, w); } return; }
    if (w.lowSent || !(opts && opts.sendMail)) return;
    w.lowSent = Date.now(); writeJson(TSIM_WATCH_FILE, w);
    opts.sendMail({
      to: "director@visa-sc.ru",
      subject: "VOYO eSIM: кредит TSim заканчивается, их пакеты скрыты с витрины",
      text: "По нашему учёту у TSim осталось $" + left + " из внесённых $" + TSIM_CREDIT_USD +
        ". Пакеты TSim спрятаны с витрины, продажи идут через MobiMatter.\n\n" +
        "Пополнили депозит — впишите новую общую сумму в .env: ESIM_TSIM_CREDIT_USD=<всего внесено> и перезапустите voyo.",
    }).catch(() => {});
  }

  // Деньги у поставщиков на исходе. У TSim кредит считаем сами (выше), у
  // eSIM Access и MobiMatter баланс живой в их API. Письмо уходит один раз на
  // пересечение порога; если остаток упал ниже критического — раз в сутки,
  // пока не пополним. Порог обратно перешли — счётчик сбрасывается.
  const BALANCE_WATCH = [
    {
      key: "ea", name: "eSIM Access", low: EA_LOW_USD, crit: EA_RESERVE_USD,
      on: () => eaMode() !== "0",
      read: async () => Number((await esimaccess.getBalance()).balanceUsd),
      risk: "Ниже $" + EA_RESERVE_USD + " их пакеты прячутся с витрины — а это весь дешёвый вход " +
        "(самые дешёвые тарифы Турции, Китая и других стран) и вся реклама, которая на эти цены ведёт.",
      how: "Пополнить: console.esimaccess.com → Balance → Recharge (от $50).",
    },
    {
      key: "mm", name: "MobiMatter", low: MM_LOW_USD, crit: MM_CRIT_USD,
      on: () => provider.ready(),
      read: async () => Number((await provider.getBalance()).balance),
      risk: "Когда депозит кончится, заказы у MobiMatter перестанут выдаваться, " +
        "а клиент уже оплатил — деньги придётся возвращать руками.",
      how: "Пополнить: partner.mobimatter.com → Billing.",
    },
  ];

  async function checkSupplierBalances() {
    const w = readJson(BAL_WATCH_FILE, {});
    let changed = false;
    for (const s of BALANCE_WATCH) {
      if (!s.on()) continue;
      let usd = null;
      try { usd = await s.read(); } catch (e) { continue; }   // API молчит — посмотрим на следующем круге
      if (!Number.isFinite(usd)) continue;
      const st = w[s.key] || (w[s.key] = {});
      st.usd = Math.round(usd * 100) / 100; st.ts = Date.now(); changed = true;
      if (usd >= s.low) { if (st.sentAt) { st.sentAt = 0; } continue; }
      const crit = usd < s.crit;
      if (st.sentAt && (!crit || Date.now() - st.sentAt < 24 * 3600 * 1000)) continue;
      if (!(opts && opts.sendMail)) continue;
      st.sentAt = Date.now();
      opts.sendMail({
        to: "director@visa-sc.ru",
        subject: "VOYO eSIM: у " + s.name + " осталось $" + st.usd + (crit ? " — пополнить срочно" : " — пора пополнить"),
        text: "Баланс " + s.name + ": $" + st.usd + " (порог предупреждения $" + s.low + ").\n\n" +
          s.risk + "\n\n" + s.how +
          (crit ? "\n\nОстаток ниже критического $" + s.crit + " — письмо будет приходить каждые сутки, пока не пополните." : ""),
      }).catch(() => {});
      console.log("esim: письмо о балансе " + s.name + " $" + st.usd);
    }
    if (changed) writeJson(BAL_WATCH_FILE, w);
    return w;
  }

  // Одна eSIM у поставщика по заказу o. TSim не принял заказ (заказа у них нет) —
  // выдаём такой же пакет MobiMatter, если закупка укладывается в оплаченное.
  async function issueOne(o, paidRub) {
    let res, src = isEaId(o.productId) ? "esimaccess" : (isTsimId(o.productId) ? "tsim" : "mobimatter"), fallbackFrom = null;
    if (o.parentOrderId) {
      src = isEaId(o.parentOrderId) ? "esimaccess" : (isTsimId(o.parentOrderId) ? "tsim" : "mobimatter");
      res = await providerFor(o.parentOrderId).createTopup(o.productId, o.parentOrderId);
    } else if (src === "tsim" || src === "esimaccess") {
      const who = src === "tsim" ? tsim : esimaccess;
      try { res = await who.createOrder(o.productId); }
      catch (e) {
        const alt = e.noOrder ? await mmTwin(o.productId, paidRub) : null;
        if (!alt) throw e;
        console.error("esim tsim → mobimatter:", e.message);
        res = await provider.createOrder(alt.id);
        fallbackFrom = o.productId; src = "mobimatter";
      }
    } else res = await provider.createOrder(o.productId);
    return { res, src, fallbackFrom };
  }
  function myUrlFor(order, providerOrderId) {
    const key = order.parentOrderId || providerOrderId;
    return (order.base || BASE_URL) + "/esim/my?o=" + encodeURIComponent(key) + "&t=" + signOrder(key) + (order.brand === "vsc" ? "&b=vsc" : "");
  }

  // Письмо «eSIM готова»: одна или несколько (купили сразу на всю компанию), плюс
  // личный промокод покупателя — «путешествуете не один?» (18.09.2026).
  function readyLetter(order, items, refCode) {
    const acc = BASE_URL + "/esim/account?e=" + encodeURIComponent(order.email) + "&t=" + signEmail(order.email);
    const many = items.length > 1;
    const tipsCN = isChinaLabel(order.label);
    // 22.10.2026: кнопку в письме клиентка не заметила — теперь крупная, во всю ширину, со стрелкой
    const btn = (href, text) => '<a href="' + href + '" style="display:block;text-align:center;background:#17628c;background-image:linear-gradient(135deg,#134d75 0%,#1d7aa0 60%,#38a9c4 125%);color:#ffffff;' +
      'text-decoration:none;font-weight:800;font-size:18px;line-height:1.3;padding:18px 22px;border-radius:14px;' +
      'box-shadow:0 10px 24px -12px rgba(19,77,117,.75)">' + text + ' &rarr;</a>';
    // несколько eSIM: сразу видно, какую ставить себе, а какие переслать спутникам
    const seatName = (i) => (i ? "для спутника" : "для вас");
    const list = many
      // 22.11.2026: таблицей кнопки вылезали за экран телефона — теперь подпись над кнопкой на всю ширину
      ? '<div style="margin:0 0 16px">' + items.map((it, i) =>
          '<p style="font-size:14px;color:#3a4356;margin:' + (i ? "14px" : "0") + ' 0 6px"><b>eSIM ' + (i + 1) + '</b> · ' + seatName(i) + '</p>' +
          btn(it.myUrl, "Установить eSIM " + (i + 1))).join("") + '</div>'
      : '<div style="margin:0 0 8px">' + btn(items[0].myUrl, "Установить eSIM") + '</div>' +
        '<p style="font-size:13px;line-height:1.5;color:#8b93a5;text-align:center;margin:0 0 18px">На странице: установка в один тап на iPhone и QR-код</p>';
    // 22.11.2026 (Андрей): меньше текста, главное одной плашкой, «на экран телефона» — заметным блоком
    // пункты плашки — с точками, чтобы не сливались (22.11.2026, Андрей)
    const P = (s, css) => '<table role="presentation" style="border-collapse:collapse;' + (css || "") + '"><tr>' +
      '<td style="vertical-align:top;padding:0 8px 0 0;font-size:13.5px;line-height:1.55;color:#b98a2c">•</td>' +
      '<td style="font-size:13.5px;line-height:1.55;padding:0;color:#644d1d">' + s + "</td></tr></table>";
    const noteHtml = '<div style="margin:0 0 14px;padding:12px 16px;background:#fbf6ec;border:1px solid #ecdfc3;border-radius:16px;color:#644d1d">' +
      (many ? P("<b style=\"color:#3d2e0c\">Каждая eSIM ставится на свой телефон:</b> eSIM 1 себе, остальные ссылки перешлите спутникам.", "margin:0 0 6px") : "") +
      P("<b style=\"color:#3d2e0c\">QR срабатывает один раз:</b> ставьте eSIM сразу на телефон, с которым поедете, лучше дома по Wi-Fi.", "margin:0 0 6px") +
      P("В поездке включите «Роуминг данных» для линии eSIM.") + "</div>";
    // VOYO mobile на экране телефона: одна строка под устройство, с которого купили (обе, если не знаем)
    const homeIos = "iPhone, Safari: «Поделиться» внизу (не видно? ≡ или ••• у адреса) → «На экран „Домой“» → «Добавить»";
    const homeAnd = "Android, Chrome: ⋮ справа вверху → «Добавить на главный экран» → «Установить»";
    const homeLines = order.os === "ios" ? [homeIos] : order.os === "android" ? [homeAnd] : [homeIos, homeAnd];
    const homeHtml = '<div style="margin:0 0 14px;padding:14px 16px;background:#eef7f2;border:1px solid #cfe6d8;border-radius:16px">' +
      '<p style="font-size:15px;font-weight:800;margin:0 0 4px;color:#14532d">Добавьте VOYO mobile на экран телефона</p>' +
      '<p style="font-size:13.5px;line-height:1.55;color:#24412f;margin:0 0 10px">Все eSIM, остаток трафика и продление в одно касание, как приложение.</p>' +
      '<p style="margin:0 0 10px"><a href="' + acc + '" style="display:inline-block;background:#1e8a57;color:#ffffff;text-decoration:none;' +
      'font-weight:700;font-size:14.5px;padding:11px 18px;border-radius:12px">Открыть кабинет на телефоне &rarr;</a></p>' +
      homeLines.map((l) => '<p style="font-size:12.5px;line-height:1.5;color:#3d6b4f;margin:0 0 3px">' + esc(l) + "</p>").join("") + "</div>";
    const refLink = refCode ? REF_SITE + "/?ref=" + refCode : "";
    const refHtml = refCode
      ? '<div style="margin:0 0 18px;padding:14px 16px;background:#f3f8fb;border:1px solid #dfeaf2;border-radius:16px">' +
        '<p style="font-size:15px;font-weight:700;margin:0 0 4px">Путешествуете не одни?</p>' +
        '<p style="font-size:13.5px;line-height:1.55;color:#3a4356;margin:0 0 10px">Другу −' + REF_BONUS_RUB + ' ₽ на первую eSIM, вам +' + REF_BONUS_RUB + ' ₽ на баланс после его оплаты.</p>' +
        '<p style="margin:0 0 6px"><span style="display:inline-block;font-family:SFMono-Regular,Consolas,monospace;font-size:18px;' +
        'font-weight:700;letter-spacing:.12em;background:#fff;border:1px solid #e0e9f2;border-radius:10px;padding:7px 14px">' + refCode + '</span></p>' +
        '<p style="font-size:12.5px;margin:0;color:#6b7385;word-break:break-all">или ссылка: <a href="' + refLink + '" style="color:#1a7398">' + refLink + '</a></p></div>'
      : "";
    return {
      subject: many ? "VOYO mobile: ваши eSIM готовы (" + items.length + " шт.)" : "VOYO mobile: ваша eSIM готова",
      html: '<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:520px;margin:0 auto;color:#0f1b2c">' +
        // 22.11.2026: заголовок слева, логотип как на сайте справа в той же строке (у VSC mobile знак заменяется в vscText)
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 4px"><tr>' +
        '<td style="vertical-align:middle;padding:0"><p style="font-size:20px;font-weight:800;letter-spacing:-.02em;margin:0;color:#0f1b2c">' + (many ? "Ваши eSIM готовы" : "Ваша eSIM готова") + '</p></td>' +
        '<td align="right" style="vertical-align:middle;padding:0 0 0 10px;white-space:nowrap;line-height:1"><img src="' + REF_SITE + '/voyo-logo.png" alt="VOYO" width="74" height="16" style="display:inline-block;vertical-align:middle;border:0;height:16px;width:74px"/>' +
        '<span style="display:inline-block;vertical-align:middle;margin-left:6px;font-size:17px;font-weight:300;letter-spacing:.01em;color:#1d7aa0">mobile</span></td></tr></table>' +
        '<p style="color:#8b93a5;font-size:14px;line-height:1.5;margin:0 0 16px">' + esc(order.label || "") + (many ? " · " + items.length + " шт." : "") + '</p>' +
        list +
        noteHtml +
        (tipsCN ? chinaTipsHtml() : "") +
        homeHtml +
        refHtml +
        '<p style="font-size:12.5px;line-height:1.6;color:#8b93a5;margin:0">Все ваши eSIM: <a href="' + acc + '" style="color:#1a7398">личный кабинет</a>. Ссылка постоянная, сохраните письмо.</p>' +
        '<p style="font-size:12px;color:#a6adbd;margin:14px 0 0">VOYO mobile · выгодный интернет в 209 странах мира</p></div>',
      text: (many ? "Ваши eSIM готовы (" + items.length + " шт.): " : "Ваша eSIM готова: ") + (order.label || "") + "\n\n" +
        items.map((it, i) => (many ? "eSIM " + (i + 1) + " (" + (i ? "для спутника, перешлите ему" : "для вас") + "): " : "Установить eSIM: ") + it.myUrl).join("\n") +
        (many ? "\n\nКаждая eSIM ставится на свой телефон: eSIM 1 себе, остальные ссылки перешлите спутникам." : "") +
        "\n\n• QR срабатывает один раз: ставьте eSIM сразу на телефон, с которым поедете, лучше дома по Wi-Fi.\n• В поездке включите «Роуминг данных» для линии eSIM." +
        (tipsCN ? "\n\n" + CHINA_TIPS_TEXT : "") +
        "\n\nДобавьте VOYO mobile на экран телефона: откройте кабинет на телефоне, " + acc + "\n" + homeLines.join("\n") +
        (refCode ? "\n\nПутешествуете не одни? Ваш промокод для друзей: " + refCode + " (другу −" + REF_BONUS_RUB + " ₽ на первую eSIM, вам +" +
          REF_BONUS_RUB + " ₽ на баланс). Ссылка: " + refLink : ""),
    };
  }

  // Выдача товара после подтверждённой оплаты. Идемпотентна: повторный вебхук
  // не купит вторую eSIM (банк может слать уведомление несколько раз).
  // Несколько eSIM в одном платеже (qty): первая — этот заказ, остальные —
  // отдельные заказы «id-2», «id-3»… со своей ссылкой и QR, чтобы кабинет,
  // напоминания и статистика работали с ними как с обычными.
  async function fulfil(id) {
    const f = findLocal(id);
    if (!f) return { ok: false, message: "заказ не найден" };
    const o = f.order;
    if (o.status === "done") return { ok: true, already: true, order: o };
    if (o.status === "fulfilling") return { ok: true, pending: true };
    o.status = "fulfilling"; saveLocal(f.orders);
    try {
      const { res, src, fallbackFrom } = await issueOne(o, o.priceRub);
      const g = findLocal(id);
      Object.assign(g.order, {
        status: "done", paidAt: Date.now(), src, fallbackFrom,
        mmOrderId: res.orderId, iccid: res.iccid || null, costUsd: res.costUsd || null,
        myUrl: myUrlFor(g.order, res.orderId),
      });
      saveLocal(g.orders);
      // остальные eSIM из того же платежа
      const items = [{ myUrl: g.order.myUrl, orderId: res.orderId, src }];
      const extraFailed = [];
      const qty = Math.max(1, Math.min(MAX_QTY, Number(g.order.qty) || 1));
      // Несколько eSIM в заказе покупаем у поставщика ОДНОВРЕМЕННО: по очереди
      // выходило до полутора минут на каждую, и человек на странице оплаты ждал
      // несколько минут (18.09.2026 клиентка просила отменить покупку).
      const kids = [];
      if (qty > 1) {
        const all = readJson(ORDERS_FILE, []);
        for (let i = 2; i <= qty; i++) {
          const child = {
            id: id + "-" + i, ts: Date.now(), status: "fulfilling", productId: g.order.productId, parentOrderId: null,
            label: g.order.label, priceRub: g.order.extraUnitRub, listPriceRub: g.order.listPriceRub,
            phone: g.order.phone, email: g.order.email, tgChatId: g.order.tgChatId, custKey: g.order.custKey,
            discountRub: Math.max(0, (g.order.listPriceRub || 0) - (g.order.extraUnitRub || 0)), discountKind: "extra",
            groupOf: id, paymentId: g.order.paymentId, ads: g.order.ads, lang: g.order.lang, vid: g.order.vid,
            fromLk: g.order.fromLk, lkPhone: g.order.lkPhone, base: g.order.base, brand: g.order.brand,
          };
          kids.push(child); all.unshift(child);
        }
        saveLocal(all);
      }
      // записи на диск пишем по очереди, чтобы параллельные выдачи не затёрли друг друга
      let saveChain = Promise.resolve();
      const queueSave = (fn) => (saveChain = saveChain.then(fn).catch((e) => console.error("esim save:", e.message)));
      const done = await Promise.all(kids.map(async (child) => {
        try {
          const r2 = await issueOne(child, child.priceRub);
          await queueSave(() => {
            const c = findLocal(child.id);
            if (!c) return;
            Object.assign(c.order, { status: "done", paidAt: Date.now(), src: r2.src, fallbackFrom: r2.fallbackFrom,
              mmOrderId: r2.res.orderId, iccid: r2.res.iccid || null, costUsd: r2.res.costUsd || null,
              myUrl: myUrlFor(c.order, r2.res.orderId) });
            saveLocal(c.orders);
          });
          const c = findLocal(child.id);
          return { ok: true, myUrl: c && c.order.myUrl, orderId: r2.res.orderId, src: r2.src };
        } catch (e) {
          await queueSave(() => {
            const c = findLocal(child.id);
            if (c) { c.order.status = "paid_failed"; c.order.error = String(e.message).slice(0, 300); saveLocal(c.orders); }
          });
          console.error("esim fulfil extra:", e.message);
          return { ok: false, id: child.id, message: e.message };
        }
      }));
      done.forEach((r) => { if (r.ok) items.push({ myUrl: r.myUrl, orderId: r.orderId, src: r.src }); else extraFailed.push(r.id + ": " + r.message); });
      if (items.some((x) => x.src === "tsim")) checkTsimCredit();
      checkSupplierBalances().catch(() => {});
      // Деньги и бонусы проводим только после подтверждённой оплаты
      try {
        const who = g.order.custKey || g.order.email;
        if (g.order.balanceUsed > 0) addBalance(who, -g.order.balanceUsed, "Оплата: " + (g.order.label || ""));
        if (g.order.promoCode) {
          usePromo(g.order.promoCode);
          if (isTestCode(g.order.promoCode) && opts && opts.sendMail) {
            const tEnd = testCodeUntil(g.order.promoCode, g.order.tgChatId ? "tg" : "site");
            const until = tEnd ? new Date(tEnd + 3 * 3600e3).toISOString().slice(11, 16) + " (" + (g.order.tgChatId ? "в боте" : "на сайте") + ")" : "—";
            opts.sendMail({ to: "director@visa-sc.ru", subject: "VOYO eSIM: покупка по тестовому коду " + g.order.promoCode + " — потом вернуть " + (g.order.payTotalRub || g.order.priceRub) + " ₽",
              text: "По тестовому промокоду " + g.order.promoCode + " оплатили eSIM.\n\n" +
                "Пакет: " + (g.order.label || "") + "\nОплачено: " + (g.order.payTotalRub || g.order.priceRub) + " ₽" + (g.order.qty > 1 ? " (" + g.order.qty + " eSIM)" : "") +
                "\nПлатёж Т-Банка: " + (g.order.paymentId || "—") + "\nПокупатель: " + (g.order.email || g.order.phone || (g.order.tgChatId ? "телеграм " + g.order.tgChatId : "—")) +
                "\n\nКод действует до " + until + " МСК. После этого сервер сам отменит все eSIM, купленные по коду, у поставщика и пришлёт письмо со списком оплат, которые нужно вернуть в Т-Банке." }).catch(() => {});
          }
          // личный код: первый оплативший становится его владельцем
          (() => { const all = loadPromos(), pc = String(g.order.promoCode).toUpperCase();
            if (all[pc] && all[pc].ownerLock && !all[pc].lockTo && who) { all[pc].lockTo = who; all[pc].lockAt = Date.now(); writeJson(PROMOS_FILE, all); } })();
          updateCustomer(who, (c) => {
            c.usedPromos = (c.usedPromos || []).concat([g.order.promoCode]).slice(-50);
          });
        }
        if (g.order.refBy) {
          updateCustomer(who, (c) => { if (!c.invitedBy) c.invitedBy = g.order.refBy; });
          addBalance(g.order.refBy, REF_BONUS_RUB, "Бонус за друга");
          // Пригласивший может жить в боте — тогда обрадуем его прямо в чате
          if (String(g.order.refBy).indexOf("tg:") === 0 && opts && opts.notifyTelegram) {
            opts.notifyTelegram({ chatId: String(g.order.refBy).slice(3), kind: "refBonus",
              bonusRub: REF_BONUS_RUB }).catch(() => {});
          }
          if (validEmail(g.order.refBy) && opts && opts.sendMail) {
            const accInv = BASE_URL + "/esim/account?e=" + encodeURIComponent(g.order.refBy) + "&t=" + signEmail(g.order.refBy);
            opts.sendMail({
              to: g.order.refBy,
              subject: "VOYO mobile: вам начислено " + REF_BONUS_RUB + " ₽ за друга",
              html: '<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:520px;margin:0 auto;color:#16202e">' +
                '<p style="font-size:19px;font-weight:700;margin:0 0 6px">+' + REF_BONUS_RUB + ' ₽ на ваш баланс</p>' +
                '<p style="color:#8b93a5;font-size:14px;line-height:1.6;margin:0 0 18px">Друг купил eSIM по вашей ссылке. Бонус спишется автоматически со следующей покупки.</p>' +
                '<p style="margin:0"><a href="' + accInv + '" style="display:inline-block;background:#3589bd;color:#fff;text-decoration:none;' +
                'font-weight:700;font-size:15px;padding:13px 22px;border-radius:12px">Открыть кабинет</a></p></div>',
              text: "+" + REF_BONUS_RUB + " ₽ на ваш баланс — друг купил eSIM по вашей ссылке.\nКабинет: " + accInv,
            }).catch(() => {});
          }
        }
        // Партнёрский код: клиенту бонус на баланс (один раз), партнёру процент
        // с каждой его покупки — даже когда код он больше не вводит.
        try {
          const paidRub = Number(g.order.payTotalRub || g.order.priceRub || 0);
          // настройки партнёра — из текущего промокода: правка в promos.json (05.11.2026: VisaZen
          // перевели с бонуса на скидку) иначе дошла бы до начисления только после перезапуска
          const pcfg = g.order.promoCode ? loadPromos()[String(g.order.promoCode).toUpperCase()] : null;
          if (pcfg && pcfg.partner) partner.ensure(g.order.promoCode, pcfg.partner);
          const res = partner.onPaid({ code: g.order.promoCode, custKey: who,
            orderId: g.order.id, label: g.order.label, amountRub: paidRub });
          if (res) {
            if (res.bonusRub > 0) {
              addBalance(who, res.bonusRub, "Бонус по коду " + res.code);
              console.log("esim партнёр: клиенту " + res.bonusRub + " ₽ по коду " + res.code);
            }
            if (res.earnedRub > 0) console.log("esim партнёр: " + res.name + " заработал " + res.earnedRub + " ₽ с заказа " + g.order.id);
          }
        } catch (e) { console.error("esim партнёр:", e.message); }
        getCustomer(who, true); // заводим карточку с реф-кодом покупателю
      } catch (e) { console.error("esim bonuses:", e.message); }
      if (opts && opts.sendSms && g.order.phone) {
        opts.sendSms(g.order.phone, "VOYO mobile: ваша eSIM готова. QR и остаток трафика — " + g.order.myUrl)
          .catch((e) => console.error("esim sms:", e.message));
      }
      // Письмо клиенту: ссылки на все eSIM, кабинет и личный промокод для друзей
      if (opts && opts.sendMail && g.order.email) {
        const cust = getCustomer(g.order.custKey || g.order.email, false);
        const L = readyLetter(g.order, items, cust && cust.refCode);
        // 08.12.2026: sendMail не бросает ошибку, а возвращает {ok:false}, поэтому сбой письма с QR раньше
        // нигде не виден. Теперь результат пишется в заказ (qrMailAt / qrMailErr), при сбое три повтора
        // (2, 10, 30 мин), а если не ушло совсем, поддержке письмо: отправить QR вручную (/sup/resend).
        const oid = g.order.id, to = g.order.email;
        const mark = (patch) => { try { const all = readJson(ORDERS_FILE, []), x = all.find((y) => y.id === oid); if (x) { Object.assign(x, patch); writeJson(ORDERS_FILE, all); } } catch (_) {} };
        const tryQr = (n) => opts.sendMail({ to, subject: L.subject, html: L.html, text: L.text })
          .catch((e) => ({ ok: false, error: e.message }))
          .then((r) => {
            if (r && r.ok !== false) { mark({ qrMailAt: Date.now(), qrMailErr: null }); if (n) console.log("esim client mail: ушло с попытки", n + 1, oid); return; }
            const err = String((r && r.error) || "ошибка почты").slice(0, 200);
            console.error("esim client mail: НЕ ушло", oid, to, "попытка", n + 1, err);
            mark({ qrMailErr: err });
            const wait = [2, 10, 30][n];
            if (wait) return void setTimeout(() => tryQr(n + 1), wait * 60e3);
            const kate = support.kateMode && support.kateMode();
            opts.sendMail({ to: kate ? support.supportTo() : "director@visa-sc.ru", subject: "VOYO eSIM: письмо с QR не дошло до клиента",
              text: "Заказ " + oid + " (" + (g.order.label || "") + "), почта " + to + ".\nОшибка: " + err +
                "\n\nСтраница eSIM клиента: " + (g.order.myUrl || "") + "\nОтправить заново: POST /esim/api/sup/resend {\"order\":\"" + oid + "\"}, или пришлите клиенту ссылку выше." })
              .catch(() => {});
          });
        tryQr(0);
      }
      // Письмо директору об оплате больше не шлём: покупки и попытки видны в панели
      // dev.voyomobile.ru, раздел «Клиенты» (просьба Андрея 20.09.2026).
      if (false) {
        const payTotal = g.order.payTotalRub || g.order.priceRub;
        opts.sendMail({
          to: "director@visa-sc.ru",
          subject: "VOYO eSIM: ✅ ОПЛАЧЕНО " + (g.order.label || "") + (qty > 1 ? " × " + qty + " шт." : "") + (g.order.tgChatId ? " (телеграм-бот)" : ""),
          text: "Клиент оплатил и получил eSIM автоматически.\n\nОткуда: " +
            (g.order.tgChatId ? "телеграм-бот, чат " + g.order.tgChatId : "сайт") +
            (g.order.tgChatId ? "" : "\nИсточник: " + adsource.describeAds(g.order.ads)) +
            (g.order.tgChatId ? "" : "\nЯзык телефона: " + (g.order.lang || "—")) +
            "\nПакет: " + (g.order.label || "—") +
            (qty > 1 ? "\nКоличество: " + qty + " eSIM (первая " + g.order.priceRub + " ₽, остальные по " + g.order.extraUnitRub + " ₽" + (g.order.extraMode === "promo" ? " — по тому же промокоду" : "") + ")" : "") +
            (g.order.parentOrderId ? "\nЭто ПРОДЛЕНИЕ заказа " + g.order.parentOrderId : "") +
            "\nСумма: " + (payTotal || "—") + " ₽" +
            (g.order.discountRub ? " (скидка на первую " + g.order.discountRub + " ₽" +
              (g.order.promoCode ? ", промокод " + g.order.promoCode : "") + ")" : "") +
            (g.order.balanceUsed ? "\nСписано бонусами: " + g.order.balanceUsed + " ₽" : "") +
            "\nТелефон: " + (g.order.phone || "—") +
            "\nEmail: " + (g.order.email || "—") +
            "\nЗаказ " + (src === "tsim" ? "TSim" : src === "esimaccess" ? "eSIM Access" : "MobiMatter") + ": " +
              items.map((x) => x.orderId).join(", ") +
            (fallbackFrom ? "\nTSim не принял заказ, выдан такой же пакет MobiMatter." : "") +
            (src === "tsim" ? "\nКредит TSim по учёту: $" + tsimLeftUsd() : "") +
            (extraFailed.length ? "\n\n⚠️ НЕ ВЫДАНЫ " + extraFailed.length + " из " + qty + " eSIM — докупить руками и отправить клиенту:\n" + extraFailed.join("\n") : "") +
            "\nСсылки клиента: " + items.map((x) => x.myUrl).join("\n"),
        }).catch(() => {});
      }
      // Продали через бота — пусть он сам отдаст клиенту QR в чат
      // Несколько eSIM в заказе — отдаём в чат каждую по очереди, со своим QR
      if (opts && opts.onIssued) {
        const kids = qty > 1 ? readJson(ORDERS_FILE, []).filter((x) => x.groupOf === id && x.status === "done")
          .sort((a, b) => (a.id < b.id ? -1 : 1)) : [];
        const all = [g.order].concat(kids);
        (async () => {
          for (let i = 0; i < all.length; i++) {
            try { await opts.onIssued(all[i], i + 1, all.length); } catch (e) { console.error("esim onIssued:", e.message); }
          }
        })();
      }
      return { ok: true, order: g.order };
    } catch (e) {
      const g = findLocal(id);
      if (g) { g.order.status = "paid_failed"; g.order.error = String(e.message).slice(0, 300); saveLocal(g.orders); }
      console.error("esim fulfil:", e.message);
      // Деньги списаны, а выдача не прошла: клиент помечен красным в панели,
      // письмо директору не шлём (просьба Андрея 20.09.2026).
      if (false) {
        opts.sendMail({
          to: "director@visa-sc.ru",
          subject: "VOYO eSIM: ОПЛАЧЕНО, но выдача НЕ прошла — нужен ручной заказ",
          text: "Клиент заплатил, но купить пакет у поставщика не удалось.\n\nВнутренний заказ: " + id +
            "\nПакет: " + (o.label || "—") + "\nID продукта: " + o.productId +
            (Number(o.qty) > 1 ? "\nКоличество: " + o.qty + " eSIM, оплачено " + (o.payTotalRub || "—") + " ₽" : "") +
            "\nСумма: " + (o.payTotalRub || o.priceRub || "—") + " ₽\nТелефон: " + (o.phone || "—") +
            "\nОшибка: " + e.message +
            (isTsimId(o.productId)
              ? "\n\nПакет TSim. Если в ошибке есть номер TS-…, заказ у TSim создан, но QR не пришёл: откройте ссылку " +
                BASE_URL + "/esim/mylink?adm=КОД&o=TS-… чуть позже. Иначе купите похожий пакет в portal.mobimatter.com и отправьте клиенту QR."
              : "\n\nКупите пакет в portal.mobimatter.com и отправьте клиенту QR."),
        }).catch(() => {});
      }
      return { ok: false, message: e.message };
    }
  }

  // Начало оплаты: создаём внутренний заказ и получаем ссылку Т-Банка
  // ── Журнал неудачных оплат (02.10.2026, перед сменой кассы ИП → ООО) ──
  // Кто пытался заплатить и не смог: банк не принял платёж, отклонил его или
  // человек вернулся со страницы банка ни с чем. Только запись, без писем
  // клиентам: кому и что отправить, решает Андрей. Файл .esim/payfails.json.
  const PAYFAILS_FILE = path.join(DIR, "payfails.json");
  // Храним бессрочно (Андрей, 15.11.2026: «для аналитики, пока бессрочно»): запись ~0,4 КБ.
  function logPayFail(kind, order, why, extra) {
    try {
      const all = readJson(PAYFAILS_FILE, []);
      const o = order || {};
      all.unshift(Object.assign({ ts: Date.now(), kind, why: String(why || "").slice(0, 300),
        orderId: o.id || null, label: o.label || null, rub: o.payTotalRub || o.priceRub || null,
        email: o.email || null, phone: o.phone || null, tgChatId: o.tgChatId || null,
        terminal: String(o.terminal || process.env.TBANK_TERMINAL_KEY || "").slice(0, 13) || null,
        orderTs: o.ts || null, brand: o.brand || null, lang: o.lang || null }, extra || {}));
      writeJson(PAYFAILS_FILE, all);
      console.error("esim: неудачная оплата (" + kind + ") " + (o.id || "") + " " + (o.email || o.phone || o.tgChatId || "") + " — " + why);
    } catch (e) { console.error("esim payfails:", e.message); }
  }
  // посмотреть журнал: /esim/api/adm/payfails?adm=КОД[&from=2026-10-02]
  app.get("/esim/api/adm/payfails", (req, res) => {
    if (!isAdm(req)) return res.status(403).json({ success: false });
    const from = req.query.from ? new Date(String(req.query.from) + "T00:00:00+03:00").getTime() : 0;
    const list = readJson(PAYFAILS_FILE, []).filter((x) => x.ts >= from);
    res.json({ success: true, count: list.length, list });
  });

  app.post("/esim/api/pay/start", async (req, res) => {
    if (!tbank.ready()) return res.status(503).json({ success: false, message: "Оплата ещё не подключена." });
    const b = req.body || {};
    // Спрашиваем ТОЛЬКО email: на него уйдёт чек от онлайн-кассы (банк требует
    // контакт покупателя в чеке) и ссылка на личный кабинет с QR и остатком.
    const email = normEmail(b.email) || readSession(req);
    const phone = String(b.phone || "").trim().slice(0, 30) || null;
    const tgChatId = b.tgChatId ? String(b.tgChatId).slice(0, 20) : null;   // покупка из телеграм-бота
    // Банк требует контакт для чека: обычно это почта, но из бота человек
    // отдаёт номер одним касанием — тогда чек уходит смской, а QR в чат.
    if (!validEmail(email) && !(tgChatId && phone)) {
      return res.status(400).json({ success: false, message: "Нужен корректный email." });
    }
    const parentOrderId = b.parent ? String(b.parent).slice(0, 40) : null;
    if (parentOrderId && !checkSig(parentOrderId, b.t)) return res.status(403).json({ success: false });
    // Купил из клиентского ЛК — запоминаем телефон кабинета В ЗАКАЗЕ. Связку
    // телефон → почта здесь НЕ пишем: почту вводят руками, она ничем не
    // подтверждена, и до 16.12.2026 так можно было вписать чужую почту, нажать
    // «Оплатить» (не платя) и увидеть в «Моих eSIM» чужие eSIM с QR. Теперь почта
    // заказа попадает в кабинет, только когда заказ ОПЛАЧЕН и выдан (lkEmails).
    let fromLk = !!b.embed;                    // витрина открыта внутри визового ЛК (?embed=1)
    let lkPhone = null;
    try { const lk = await lkClientOnly(req); if (lk) { lkPhone = lk.phone; fromLk = true; } } catch (_) {}
    try {
      const [cat, rate] = await Promise.all([getCatalog(false), usdRate()]);
      let found = findProduct(cat, String(b.productId || ""));
      // Пакеты докупки живут не в каталоге, а в списке пополнений конкретной eSIM
      if (!found && parentOrderId && isEaId(parentOrderId) && isEaId(b.productId)) {
        const tops = await eaTopups(parentOrderId, rate);
        const t = tops.find((x) => x.id === String(b.productId));
        if (t) found = { item: Object.assign({ countries: [], id: t.id }, t), addon: true };
      }
      if (!found) return res.status(400).json({ success: false, message: "Пакет не найден." });
      // Предохранитель на время обкатки: пока терминал тестовый, деньги с карт не
      // списываются, а закупка у поставщика РЕАЛЬНАЯ — за пару кликов можно сжечь
      // депозит. С ESIM_TEST_ONLY=1 покупаются только служебные пакеты ($0.01).
      if (String(process.env.ESIM_TEST_ONLY || "") === "1" && Number(found.item.costUsd) > 0.01) {
        return res.status(403).json({ success: false, message: "Идёт тестирование: доступны только служебные пакеты «Test 1 GB» и «Test 2 GB» (Германия и Италия)." });
      }
      // Служебный пакет можно купить только с adm-кодом — клиент его и не увидит
      if ((isTestProduct(found.item) || (tsimAdmOnly() && isTsimId(found.item.id)) || (eaAdmOnly() && isEaId(found.item.id))) && String(b.adm || "") !== ADMIN_CODE) {
        return res.status(400).json({ success: false, message: "Пакет не найден." });
      }
      if (found.addon && !parentOrderId) return res.status(400).json({ success: false, message: "Топап без исходной eSIM." });
      const listPrice = tierRub(found.item.priceRub || retailFor(found.item, rate), b.tier);
      const who = custKey(email, tgChatId);
      // Бонусы почты тратит только её владелец: открыт его кабинет, почта в ЛК визы или покупка из бота (16.12.2026)
      const own = await ownsKey(req, who, tgChatId);
      // подарок по ссылке: начисляем на баланс (один раз) и сразу списываем в этой покупке
      let giftRub = 0;
      if (!parentOrderId) { const g0 = giftOffer(b.promo || b.ref, who), was = g0 && g0.claimed;
        if (giftClaim(b.promo || b.ref, who)) { b.promo = ""; b.ref = ""; b.useBalance = true; if (g0 && !was) giftRub = g0.rub; } }
      const calc = priceWithDiscounts({ listPrice, costRub: costFor(found.item, rate),
        email: who, promoCode: b.promo, refCode: b.ref, useBalance: !!b.useBalance, channel: tgChatId ? "tg" : "site",
        ownBalance: own, extraBalance: own ? 0 : giftRub });
      const priceRub = calc.total;
      if (calc.discountKind === "test") activateTestCode(calc.promoCode, tgChatId ? "tg" : "site");
      // дополнительные eSIM — только у обычной покупки (не у продления)
      const qty = (found.addon || parentOrderId || calc.free) ? 1 : qtyOf(b);
      const ex = extrasFor(calc, listPrice, costFor(found.item, rate));
      const extraUnitRub = qty > 1 ? ex.unit : null;
      const payTotalRub = priceRub + (qty - 1) * (extraUnitRub || 0);
      const id = crypto.randomBytes(6).toString("hex");
      const label = labelFor(found.item);
      const orders = readJson(ORDERS_FILE, []);
      orders.unshift({
        id, ts: Date.now(), status: "pending", productId: found.item.id, parentOrderId,
        label, priceRub, listPriceRub: listPrice, phone, email, tgChatId, custKey: who,
        qty: qty > 1 ? qty : undefined, extraUnitRub: extraUnitRub || undefined, extraMode: qty > 1 ? ex.mode : undefined, payTotalRub: qty > 1 ? payTotalRub : undefined,
        discountRub: calc.discountRub, discountKind: calc.discountKind,
        promoCode: calc.promoCode, refBy: calc.refBy, balanceUsed: calc.balanceUsed,
        ads: tgChatId ? null : adsource.readAds(req, b),
        lang: tgChatId ? null : adsource.readLang(req, b),   // язык телефона покупателя
        vid: tgChatId ? null : (String(b.vid || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32) || null),   // для воронки сайта
        fromLk: tgChatId ? undefined : (fromLk || undefined),   // канал «Личный кабинет VOYO» в панели
        lkPhone: tgChatId ? undefined : (lkPhone || undefined),  // телефон кабинета: почта заказа видна в ЛК после оплаты
        // Домен покупки: ссылка с QR должна вести туда же, иначе счётчик Метрики
        // окажется другим и покупка не свяжется с рекламным визитом (17.09.2026)
        base: baseFor(req),
        brand: (!tgChatId && b.brand === "vsc") ? "vsc" : undefined,   // VSC mobile: витрина /vsc
        os: tgChatId ? undefined : (osOfUa(req.headers["user-agent"]) || undefined),   // iPhone или Android — для письма
        priceTier: tierRub(69, b.tier) !== 69 ? String(b.tier) : undefined,   // куплено со страницы /67
      });
      saveLocal(orders);
      // клиент VSC mobile: письма ему уходят под знаком VSC (brandMail)
      if (!tgChatId && who) updateCustomer(who, (c) => { if (b.brand === "vsc") c.brand = "vsc"; else delete c.brand; });
      // Код блогера: платить нечего — сразу выдаём eSIM и ведём на страницу «оплачено»
      if (calc.free && priceRub === 0) {
        // блогер пришёл из бота, а покупает по почте — связываем карточки,
        // чтобы реферальная ссылка и баланс были общими
        const brec = blog.find(calc.promoCode);
        if (brec && brec.chatId && validEmail(email)) { try { mergeCustomers("tg:" + brec.chatId, email); } catch (e) { console.error("esim merge:", e.message); } }
        blog.markUse(calc.promoCode, who, id);
        fulfil(id).catch((e) => console.error("esim blog fulfil:", e.message));
        return res.json({ success: true, free: true,
          url: baseFor(req) + "/esim/pay/ok?o=" + id + "&t=" + signOrder(id) });
      }
      // Тесты банка для нового магазина (ООО): платёж через DEMO-терминал. Только
      // с админ-кодом и только служебным пакетом за цент: клиентам этот путь
      // не виден, а закупка у поставщика реальная, поэтому — самый дешёвый пакет.
      const useTest = !!b.kassaTest && String(b.adm || "") === ADMIN_CODE && isTestProduct(found.item) && tbank.testReady();
      if (b.kassaTest && !useTest) return res.status(403).json({ success: false, message: "Тестовая оплата: нужен админ-код и служебный пакет Test." });
      const pay = await tbank.init({
        useTest,
        orderId: id, amountRub: payTotalRub,
        description: (label + (qty > 1 ? " × " + qty : "")).slice(0, 140), itemName: label + (qty > 1 ? " (" + qty + " шт.)" : ""),
        phone, email: validEmail(email) ? email : null,
        notificationUrl: BASE_URL + "/esim/api/pay/notify",
        // &lk=1 — покупали из клиентского ЛК: со страниц оплаты ведём обратно в кабинет (16.12.2026)
        successUrl: baseFor(req) + "/esim/pay/ok?o=" + id + "&t=" + signOrder(id) + (b.brand === "vsc" ? "&b=vsc" : "") + (fromLk ? "&lk=1" : ""),
        failUrl: baseFor(req) + "/esim/pay/fail?o=" + id + (b.brand === "vsc" ? "&b=vsc" : "") + (fromLk ? "&lk=1" : ""),
      });
      if (!pay.ok) {
        console.error("esim pay init:", pay.message);
        const gf = findLocal(id);
        if (gf) { gf.order.payFail = { at: Date.now(), why: pay.message }; saveLocal(gf.orders); }
        logPayFail("bank_init", gf && gf.order, pay.message);
        return res.status(502).json({ success: false, message: "Банк не принял платёж. Попробуйте ещё раз." });
      }
      const g = findLocal(id);
      // запоминаем терминал: при переезде ИП → ООО статус и возврат надо спрашивать у того, кто принял платёж
      if (g) { g.order.paymentId = pay.paymentId; g.order.terminal = pay.terminalKey || null; if (useTest) g.order.kassaTest = true; saveLocal(g.orders); }
      return res.json({ success: true, url: pay.url, o: id, t: signOrder(id) });
    } catch (e) { return res.status(500).json({ success: false, message: e.message }); }
  });

  // Страница eSIM заметила: человек ушёл на оплату и вернулся, а платёж у банка так и не начат
  // (форма банка закрылась сама — iPhone, кабинет с иконки на экране или из Telegram; s.tutakov 04.12.2026).
  // Пишем в журнал неудачных оплат и один раз за 2 часа на eSIM — письмо поддержке, чтобы человека не бросили.
  const _bounceMailed = new Map(), _bouncePending = new Set();
  app.post("/esim/api/pay/bounce", async (req, res) => {
    const b = req.body || {};
    const id = String(b.o || "").slice(0, 40);
    if (!id || !checkSig(id, b.t)) return res.status(403).json({ success: false });
    const f = findLocal(id);
    if (!f) return res.status(404).json({ success: false });
    const o = f.order;
    res.json({ success: true });
    if (o.status !== "pending") return;
    const key = o.parentOrderId || o.custKey || id;
    if (_bouncePending.has(id)) return;
    // 09.12.2026: письмо не сразу, а через 10 минут и только если оплаты так и нет. 08.12 s.tutakov ушёл со
    // страницы за кодом 3-D Secure (банк: 3DS_CHECKING), сигнал «вернулся без оплаты» ушёл Кате, а он через
    // минуту оплатил. Повторная проверка смотрит и наш заказ, и статус в банке.
    _bouncePending.add(id);
    await new Promise((r) => setTimeout(r, 10 * 60e3));
    _bouncePending.delete(id);
    const f2 = findLocal(id);
    if (!f2 || f2.order.status !== "pending") return;
    let st = null; try { st = o.paymentId ? await tbank.getState(o.paymentId, o.terminal) : null; } catch (_) {}
    const bank = (st && st.Status) || "?";
    if (tbank.isPaid(bank) || /3DS|AUTHORIZ|CONFIRMING/i.test(bank)) return;
    // оплатил продление этой же eSIM другим заказом — тоже не тревожим
    if (o.parentOrderId && readJson(ORDERS_FILE, []).some((x) => x.parentOrderId === o.parentOrderId && x.status === "done" && x.ts > o.ts - 60e3)) return;
    logPayFail("bounce", o, "форма банка закрылась сама (банк: " + bank + "), человек вернулся на страницу eSIM и 10 мин не оплатил; " + String(b.how || "").slice(0, 60));
    if (Date.now() - (_bounceMailed.get(key) || 0) < 2 * 3600e3 || !(opts && opts.sendMail)) return;
    _bounceMailed.set(key, Date.now());
    const kate = support.kateMode();
    const subject = "VOYO eSIM: клиент вернулся со страницы оплаты без оплаты";
    const text = "Клиент: " + (o.email || o.phone || "—") + "\nПокупка: " + (o.label || "") + (o.parentOrderId ? " (продление)" : "") + ", " + o.priceRub + " ₽\n" +
      "Статус у банка: " + bank + ". Способ открытия: " + (String(b.how || "") || "обычный") + ".\n\n" +
      "Странице уже показана кнопка «Открыть оплату в Safari» и ссылка на оплату. Прошло 10 минут, оплаты нет. Напишите ему, если не оплатит в ближайшие полчаса." +
      (o.parentOrderId ? "\nСтраница eSIM: " + (o.base || BASE_URL) + "/esim/my?o=" + encodeURIComponent(o.parentOrderId) + "&t=" + signOrder(o.parentOrderId) : "");
    opts.sendMail({ to: kate ? support.supportTo() : "director@visa-sc.ru", subject, text })
      .then((r) => { if (kate && r && r.ok !== false) support.tellKate({ subject, text }); })
      .catch((x) => console.error("esim bounce mail:", x.message));
  });

  // Предрасчёт цены для витрины: проверка промокода, реф-скидки и баланса
  app.post("/esim/api/price", async (req, res) => {
    const b = req.body || {};
    try {
      const [cat, rate] = await Promise.all([getCatalog(false), usdRate()]);
      let found = findProduct(cat, String(b.productId || ""));
      // 05.12.2026: продления eSIM Access живут не в каталоге, а в списке пополнений самой eSIM — так же,
      // как в /esim/api/pay/start. Раньше тут был 400 «Пакет не найден», и на странице продления
      // не работали промокоды и бонусы (клиент s.tutakov, 04.12)
      const parent = b.parent ? String(b.parent).slice(0, 40) : "";
      if (!found && parent && checkSig(parent, b.t) && isEaId(parent) && isEaId(b.productId)) {
        const tops = await eaTopups(parent, rate);
        const t = tops.find((x) => x.id === String(b.productId));
        if (t) found = { item: Object.assign({ countries: [], id: t.id }, t), addon: true };
      }
      if (!found) return res.status(400).json({ success: false, message: "Пакет не найден." });
      const email = normEmail(b.email) || readSession(req) || "";
      const who = custKey(email, b.tgChatId);
      const listPrice = tierRub(found.addon ? (found.item.priceRub || retailFor(found.item, rate)) : retailFor(found.item, rate), b.tier);
      const gift = giftOffer(b.promo || b.ref, who);
      if (gift) { b.promo = ""; b.ref = ""; b.useBalance = true; }
      const own = await ownsKey(req, who, b.tgChatId);
      const calc = priceWithDiscounts({ listPrice, costRub: costFor(found.item, rate),
        email: who, promoCode: b.promo, refCode: b.ref, useBalance: !!b.useBalance, extraBalance: gift && !gift.claimed ? gift.rub : 0, channel: b.tgChatId ? "tg" : "site",
        ownBalance: own });
      const promoTried = String(b.promo || "").trim();
      const qty = qtyOf(b);
      const ex = extrasFor(calc, listPrice, costFor(found.item, rate));
      const extraUnit = ex.unit;
      res.json({
        success: true, listPrice, total: calc.total,
        qty, extraPct: ex.pct, extraMode: ex.mode, extraUnit, maxQty: MAX_QTY,
        grandTotal: calc.total + (qty - 1) * extraUnit,
        discountRub: calc.discountRub, discountKind: calc.discountKind,
        balanceRub: calc.balanceRub, balanceCanUse: calc.balanceCanUse, balanceUsed: calc.balanceUsed,
        balanceBlockedBy: calc.balanceBlockedBy, giftRub: gift ? gift.rub : 0,
        testUntil: calc.discountKind === "test" ? (activateTestCode(calc.promoCode, b.tgChatId ? "tg" : "site"), testCodeUntil(calc.promoCode, b.tgChatId ? "tg" : "site")) : undefined,
        // Промокод засчитан, если сервер его принял — хоть скидкой, хоть себестоимостью
        promoOk: promoTried ? !!(calc.promoCode || calc.discountKind === "ref") : null,
        promoReason: calc.promoReason,
        free: !!calc.free, blogWaitMin: calc.blogWaitMin || 0, blogTo: calc.blogTo || null,
        promoMinRub: MIN_PAY_RUB,      // промокоды действуют на пакеты дороже этой суммы
      });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });

  // Сторож зависших выдач (18.09.2026): перезапуск сервера посреди выдачи оставляет
  // заказ в «fulfilling» навсегда, а клиент без eSIM. Висит дольше 6 минут — письмо
  // на director@ один раз, с тем, что проверить у поставщика и как восстановить.
  function stuckCheck() {
    try {
      const all = readJson(ORDERS_FILE, []);
      const stuck = all.filter((o) => o.status === "fulfilling" && !o.stuckAlerted && Date.now() - (o.ts || 0) > 6 * 60000);
      if (!stuck.length) return;
      stuck.forEach((o) => { o.stuckAlerted = Date.now(); });
      saveLocal(all);
      if (!(opts && opts.sendMail)) return;
      opts.sendMail({ to: "director@visa-sc.ru", subject: "VOYO eSIM: ⚠️ выдача зависла (" + stuck.length + ")",
        text: "Заказ оплачен, но выдача eSIM не закончилась больше 6 минут — скорее всего, сервер перезапустился посреди выдачи.\n\n" +
          stuck.map((o) => o.id + " · " + (o.label || "") + " · " + (o.email || o.phone || ("tg " + o.tgChatId)) +
            (o.groupOf ? " · доп. eSIM к заказу " + o.groupOf : "")).join("\n") +
          "\n\nПроверить у поставщика, куплена ли eSIM (по времени заказа). Если куплена — восстановить без повторной покупки:\n" +
          BASE_URL + "/esim/api/adm/recover?adm=КОД&id=ЗАКАЗ&ea=EA-НОМЕР&send=1" }).catch(() => {});
    } catch (e) { console.error("esim stuck:", e.message); }
  }
  setTimeout(stuckCheck, 90000);
  setInterval(stuckCheck, 5 * 60000);

  // Восстановление (18.09.2026): выдача eSIM оборвалась на перезапуске сервера, а
  // у поставщика eSIM уже куплена. Достраиваем запись по номеру заказа поставщика
  // (без повторной покупки) и при send=1 заново шлём клиенту письмо со всеми eSIM.
  // Только eSIM Access. /esim/api/adm/recover?adm=КОД&id=ЗАКАЗ-3&ea=EA-…&send=1
  app.get("/esim/api/adm/recover", async (req, res) => {
    if (String(req.query.adm || "") !== ADMIN_CODE) return res.status(403).json({ success: false });
    try {
      const id = String(req.query.id || ""), eaNo = String(req.query.ea || "");
      const f = findLocal(id);
      if (!f) return res.status(404).json({ success: false, message: "заказ не найден" });
      if (eaNo && f.order.status !== "done") {
        const e = await esimaccess._esim(eaNo);
        if (!e || !(e.ac || e.qrCodeUrl)) return res.status(400).json({ success: false, message: "у поставщика нет готовой eSIM " + eaNo });
        const view = await esimaccess._view(e);
        Object.assign(f.order, { status: "done", paidAt: f.order.paidAt || Date.now(), src: "esimaccess",
          mmOrderId: eaNo, iccid: view.iccid || e.iccid || null, myUrl: myUrlFor(f.order, eaNo), recovered: Date.now() });
        saveLocal(f.orders);
      }
      const parentId = f.order.groupOf || f.order.id;
      const all = readJson(ORDERS_FILE, []);
      const parent = all.find((x) => x.id === parentId);
      const group = [parent].concat(all.filter((x) => x.groupOf === parentId).sort((x, y) => (x.id < y.id ? -1 : 1)))
        .filter((x) => x && x.status === "done" && x.myUrl);
      if (String(req.query.send || "") === "1" && parent && parent.email && opts && opts.sendMail) {
        const cust = getCustomer(parent.custKey || parent.email, false);
        const L = readyLetter(parent, group.map((x) => ({ myUrl: x.myUrl })), cust && cust.refCode);
        await opts.sendMail({ to: parent.email, subject: L.subject, html: L.html, text: L.text });
        await opts.sendMail({ to: "director@visa-sc.ru", subject: "VOYO eSIM: восстановлена выдача " + parentId,
          text: "Выдача оборвалась на перезапуске сервера, eSIM у поставщика уже была куплена.\nДостроено: " + id +
            (eaNo ? " ← " + eaNo : "") + "\nКлиенту отправлено письмо со всеми eSIM (" + group.length + " шт.) на " + parent.email +
            "\nСсылки:\n" + group.map((x) => x.myUrl).join("\n") }).catch(() => {});
      }
      res.json({ success: true, group: group.map((x) => ({ id: x.id, status: x.status, ea: x.mmOrderId })), sent: String(req.query.send || "") === "1" });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });

  // Образцы письма «eSIM готова» (одна и три штуки) — на director@, только с adm-кодом
  app.get("/esim/api/adm/letter-sample", async (req, res) => {
    if (String(req.query.adm || "") !== ADMIN_CODE) return res.status(403).json({ success: false });
    // ?o=ЗАКАЗ — настоящее письмо по этому заказу, один раз на director@ (посмотреть, как его видит клиент)
    if (req.query.o) {
      const ord = readJson(ORDERS_FILE, []).find((x) => x.id === String(req.query.o) && x.status === "done" && x.myUrl);
      if (!ord) return res.status(404).json({ success: false, message: "нет такого выданного заказа" });
      const cu = getCustomer(ord.custKey || ord.email, false);
      const L1 = readyLetter(ord, [{ myUrl: ord.myUrl }], cu && cu.refCode);
      const r1 = await opts.sendMail({ to: "director@visa-sc.ru", subject: (req.query.clean ? "" : "[ОБРАЗЕЦ] ") + L1.subject, html: L1.html, text: L1.text });
      return res.json({ success: !!(r1 && r1.ok !== false), subject: L1.subject });
    }
    const mine = readJson(ORDERS_FILE, []).filter((x) => x.status === "done" && x.myUrl && normEmail(x.email) === OWNER_EMAIL);
    const urls = mine.slice(0, 3).map((x) => x.myUrl);
    while (urls.length < 3) urls.push(urls[0] || REF_SITE);
    const c = getCustomer(OWNER_EMAIL, true);
    const order = { email: OWNER_EMAIL, label: "Вьетнам · 3 ГБ · 30 дней", base: REF_SITE,
      os: ["ios", "android"].indexOf(String(req.query.os || "")) >= 0 ? String(req.query.os) : undefined };
    // ?view=1 — показать письмо в браузере, ничего не отправляя (проверять вёрстку самим)
    if (String(req.query.view || "") === "1") {
      const n = Math.min(3, Math.max(1, parseInt(req.query.n, 10) || 1));
      res.set("Content-Type", "text/html; charset=utf-8");
      return res.send('<meta name="viewport" content="width=device-width,initial-scale=1"/><body style="margin:0;padding:24px 16px;background:#fff">' +
        ((h) => (req.query.b === "vsc" ? vscText(h) : h))(readyLetter(order, urls.slice(0, n).map((u) => ({ myUrl: u })), c.refCode).html) + "</body>");
    }
    const sent = [];
    for (const n of [1, 3]) {
      const L = readyLetter(order, urls.slice(0, n).map((u) => ({ myUrl: u })), c.refCode);
      await opts.sendMail({ to: "director@visa-sc.ru", subject: "[ОБРАЗЕЦ] " + L.subject, html: L.html, text: L.text });
      sent.push(L.subject);
    }
    res.json({ success: true, sent });
  });

  // Все клиентские письма на одной странице, ничего не отправляя: ?adm=КОД[&b=vsc] (аудит вёрстки, 14.10.2026).
  // Каждое письмо — в рамке шириной телефона и компьютера, бренд VSC — тем же brandMail, что при отправке.
  app.get("/esim/api/adm/letters", async (req, res) => {
    if (String(req.query.adm || "") !== ADMIN_CODE) return res.status(403).send("Нет доступа.");
    const vsc = req.query.b === "vsc";
    const mine = readJson(ORDERS_FILE, []).filter((x) => x.status === "done" && x.myUrl && normEmail(x.email) === OWNER_EMAIL);
    const url = (mine[0] && mine[0].myUrl) || REF_SITE;
    const c = getCustomer(OWNER_EMAIL, true);
    const order = { email: OWNER_EMAIL, label: "Турция · 3 ГБ · 30 дней", base: REF_SITE, os: "ios", priceRub: 459, id: "preview" };
    const item = { esimId: "preview", email: OWNER_EMAIL, label: "Турция · 3 ГБ · 30 дней", myUrl: url, productId: "" };
    const list = [
      ["Письмо с QR, одна eSIM", readyLetter(order, [{ myUrl: url }], c.refCode)],
      ["Письмо с QR, три eSIM (Android)", readyLetter(Object.assign({}, order, { os: "android" }), [url, url, url].map((u) => ({ myUrl: u })), c.refCode)],
      ["eSIM в сети, а интернета нет", noNetLetter(item, item.label)],
      ["Интернет работает? 1–5 (через 2–3 дня)", worksLetter(Object.assign({ esimId: "preview" }, item), item.label)],
      ["Интернет почти закончился (можно докупить)", notifyLetter({ kind: "lowData", item, left: "300 МБ", total: "3 ГБ", canTopup: true })],
      ["Интернет почти закончился (без продления)", notifyLetter({ kind: "lowData", item, left: "300 МБ", total: "3 ГБ", canTopup: false })],
      ["Пакет заканчивается через 2 дня", notifyLetter({ kind: "expiry", item, days: 2, canTopup: true })],
      ["Пакет заканчивается сегодня (без продления)", notifyLetter({ kind: "expiry", item, days: 0, canTopup: false })],
      ["Брошенная оплата", abandonLetter(order, "abandoned")],
      ["Банк не пропустил оплату", abandonLetter(order, "declined")],
      ["Приглашение друзей", refInviteLetter(Object.assign({}, c, { email: OWNER_EMAIL }))],
    ];
    const brand = (L) => (vsc ? { subject: vscText(L.subject), html: vscText(L.html) } : L);
    const frame = (html, w) => '<iframe style="width:' + w + 'px;height:760px;border:1px solid #e6eaf2;border-radius:14px;background:#fff;flex:none" srcdoc="' +
      String('<meta name="viewport" content="width=device-width,initial-scale=1"/><body style="margin:0;padding:20px 14px;background:#fff">' + html + "</body>").replace(/&/g, "&amp;").replace(/"/g, "&quot;") + '"></iframe>';
    res.set("Content-Type", "text/html; charset=utf-8");
    res.send('<meta name="viewport" content="width=device-width,initial-scale=1"/><body style="font-family:-apple-system,sans-serif;background:#f5f7fb;margin:0;padding:24px">' +
      "<h2>Письма клиентам — " + (vsc ? "VSC mobile" : "VOYO mobile") + "</h2>" +
      list.map(([name, L0]) => { const L = brand(L0); return '<section data-letter="' + esc(name) + '" style="margin:0 0 34px"><h3 style="margin:0 0 4px">' + esc(name) + '</h3>' +
        '<div style="color:#6b7385;font-size:13px;margin:0 0 10px">Тема: <b>' + esc(L.subject) + "</b></div>" +
        '<div style="display:flex;gap:16px;overflow-x:auto">' + frame(L.html, 375) + frame(L.html, 680) + "</div></section>"; }).join("") + "</body>");
  });

  // Вебхук банка. Отвечаем строкой OK — иначе Т-Банк будет повторять.
  app.post("/esim/api/pay/notify", async (req, res) => {
    const b = req.body || {};
    if (!tbank.verifyNotification(b)) {
      console.error("esim notify: подпись не сошлась");
      // при смене кассы чужая подпись = вебхук от другого терминала: в журнал, чтобы не потерять оплату
      const gx = findLocal(String(b.OrderId || ""));
      logPayFail("notify_sign", gx && gx.order, "подпись вебхука не сошлась, терминал " + String(b.TerminalKey || "?") + ", статус " + String(b.Status || "?"));
      return res.status(403).send("NO");
    }
    res.send("OK"); // отвечаем сразу, выдачу делаем следом
    try {
      if (/REJECTED|AUTH_FAIL|DEADLINE_EXPIRED/.test(String(b.Status || ""))) {
        const gr = findLocal(String(b.OrderId || ""));
        logPayFail("bank_rejected", gr && gr.order, "банк: " + b.Status + (b.ErrorCode && b.ErrorCode !== "0" ? ", код " + b.ErrorCode : "") + (b.Message ? ", " + b.Message : ""));
      }
      if (!tbank.isPaid(b.Status) || b.Success === false) return;
      await fulfil(String(b.OrderId || ""));
    } catch (e) { console.error("esim notify:", e.message); }
  });

  // Статус внутреннего заказа — страница «оплачено» опрашивает его
  app.get("/esim/api/pay/status", async (req, res) => {
    const id = String(req.query.o || "").slice(0, 40);
    if (!id || !checkSig(id, req.query.t)) return res.status(403).json({ success: false });
    const f = findLocal(id);
    if (!f) return res.status(404).json({ success: false });
    // Страховка: вебхук мог не дойти — спросим банк сами
    if (f.order.status === "pending" && f.order.paymentId) {
      const st = await tbank.getState(f.order.paymentId, f.order.terminal);
      if (st && st.Success && tbank.isPaid(st.Status)) { fulfil(id).catch(() => {}); return res.json({ success: true, status: "fulfilling" }); }
    }
    // Несколько eSIM в платеже: ждём, пока выдадутся все (до 5 минут), и отдаём ссылки
    // Кабинет почты заказа после оплаты НЕ открываем: почту вписали руками, и раньше так за цену
    // дешёвого пакета открывался чужой кабинет. Свой кабинет — по ссылке или коду из письма (16.12.2026).
    let extra = [];
    const qty = Number(f.order.qty) || 1;
    if (qty > 1 && f.order.status === "done") {
      const kids = readJson(ORDERS_FILE, []).filter((x) => x.groupOf === id);
      const waiting = kids.filter((x) => x.status === "fulfilling").length + Math.max(0, qty - 1 - kids.length);
      extra = kids.filter((x) => x.status === "done").sort((a, b) => (a.id < b.id ? -1 : 1)).map((x) => x.myUrl);
      // Пока готовы не все — отдаём готовые сразу и показываем прогресс «1 из 3»,
      // чтобы человек не смотрел в пустое ожидание (случай 18.09.2026).
      if (waiting > 0 && Date.now() - (f.order.paidAt || 0) < 300000) {
        return res.json({ success: true, status: "fulfilling", qty, ready: 1 + extra.length,
          myUrl: f.order.myUrl, extra });
      }
    }
    // Сумма и метка конверсии нужны странице «оплачено», чтобы передать покупку
    // в Google Ads. ESIM_AW_PURCHASE — «AW-…/label» из действия-конверсии в Ads.
    return res.json({ success: true, status: f.order.status, myUrl: f.order.myUrl || null, extra,
      priceRub: f.order.payTotalRub || f.order.priceRub || null, aw: process.env.ESIM_AW_PURCHASE || "",
      conv: convPayload(f.order) });
  });

  // Страница сообщает, что цель ушла в Метрику: ставим отметку, иначе при
  // повторном заходе покупка задвоится.
  app.post("/esim/api/conv-ack", (req, res) => {
    const id = String((req.query.o || (req.body && req.body.o) || "")).slice(0, 40);
    const t = String(req.query.t || (req.body && req.body.t) || "");
    if (!id || !checkSig(id, t)) return res.status(403).json({ success: false });
    const f = findLocal(id);
    if (!f) return res.status(404).json({ success: false });
    if (!f.order.convSent) { f.order.convSent = Date.now(); saveLocal(f.orders); }
    return res.json({ success: true });
  });

  app.get("/esim/pay/ok", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.sendFile(esimPage(req, "esim-pay-ok.html"));
  });
  app.get("/esim/pay/fail", (req, res) => {
    try {
      const gfl = findLocal(String(req.query.o || "").slice(0, 40));
      if (gfl && gfl.order && gfl.order.status !== "done") logPayFail("returned_fail", gfl.order, "вернулся со страницы банка без оплаты");
    } catch (_) {}
    res.set("Cache-Control", "no-store");
    res.sendFile(esimPage(req, "esim-pay-fail.html"));
  });

  // ═══ Личный кабинет по email: все eSIM клиента ═══
  // ── Чат поддержки на витрине ──
  // Человек пишет, сразу получает автоответ, письмо уходит на director@ в рабочее
  // окно (пн 08:00 – пт 15:00 МСК). Ответ приходит обычным ответом на письмо.
  // Покупки человека по любому контакту из обращения. Если он оставил телефон, а
  // заказ оформлен на почту, спрашиваем почты по номеру в amoCRM: 24.09.2026 мы
  // из-за этого ответили клиенту «покупок у вас нет», а пакет был куплен у нас.
  const _phoneMails = new Map();                       // номер → почты, на час
  async function mailsByPhone(phone) {
    if (!phone || !(opts && opts.emailsByPhone)) return [];
    const hit = _phoneMails.get(phone);
    if (hit && Date.now() - hit.ts < 3600e3) return hit.list;
    let list = [];
    try { list = (await opts.emailsByPhone(phone)) || []; } catch (_) { list = []; }
    _phoneMails.set(phone, { ts: Date.now(), list });
    return list;
  }
  async function ordersByContact(contact, page, vid) {
    const all = readJson(ORDERS_FILE, []).filter((o) => o.status === "done" && o.mmOrderId);
    const mm = (/[?&]o=([A-Za-z0-9_-]+)/.exec(String(page || "")) || [])[1];
    if (mm) { const hit = all.filter((o) => String(o.mmOrderId) === mm); if (hit.length) return hit; }
    // страница «Мои eSIM» по ссылке из письма: почта подписана, ей можно верить (19.10.2026:
    // клиент писал оттуда «не работает», а робот не нашёл покупок и двое суток ждал человека)
    const pe = /[?&]e=([^&#]+)/.exec(String(page || "")), pt = /[?&]t=([a-f0-9]+)/.exec(String(page || ""));
    if (pe && pt) {
      let em = ""; try { em = normEmail(decodeURIComponent(pe[1])); } catch (_) {}
      if (em && pt[1] === signEmail(em)) {
        const hit = all.filter((o) => normEmail(o.email) === em);
        if (hit.length) return hit.sort((a, b) => (b.paidAt || b.ts || 0) - (a.paidAt || a.ts || 0));
      }
    }
    // чат без контакта: покупки того же браузера (12.10.2026)
    if (!contact && vid) {
      const v = all.filter((o) => o.vid && o.vid === vid);
      if (v.length) return v.sort((a, b) => (b.paidAt || b.ts || 0) - (a.paidAt || a.ts || 0));
    }
    const c = String(contact || "");
    const phone = c.replace(/\D/g, "").slice(-10);
    const mails = [normEmail((c.match(/[^\s]+@[^\s]+/) || [])[0] || "")].filter(Boolean);
    const byOne = () => all.filter((o) =>
      (phone && String(o.phone || "").replace(/\D/g, "").slice(-10) === phone) ||
      mails.indexOf(normEmail(o.email)) >= 0);
    let mine = byOne();
    if (!mine.length && phone) {
      for (const m of await mailsByPhone(phone)) if (mails.indexOf(normEmail(m)) < 0) mails.push(normEmail(m));
      mine = byOne();
    }
    return mine.sort((a, b) => (b.paidAt || b.ts || 0) - (a.paidAt || a.ts || 0));
  }

  // ── Партнёрский кабинет: voyomobile.ru/<слаг>, вход по паролю ──
  // Турагентство видит свой код, клиентов по нему и сколько заработало.
  // Слаг и пароль лежат в самом промокоде (поле partner), там же процент.
  function partnerCodes() {
    const all = loadPromos();
    return Object.keys(all).filter((c) => all[c] && all[c].partner && all[c].partner.slug)
      .map((c) => ({ code: c, cfg: all[c].partner }));
  }
  // при старте заводим партнёров из промокодов, чтобы статистика была сразу
  try { partnerCodes().forEach((x) => partner.ensure(x.code, x.cfg)); } catch (e) { console.error("esim партнёры:", e.message); }

  function partnerBySlug(slug) {
    slug = String(slug || "").toLowerCase().replace(/[^a-z0-9_-]/g, "");
    return partnerCodes().find((x) => String(x.cfg.slug || "").toLowerCase() === slug) || null;
  }
  app.get("/esim/api/partner/:slug", (req, res) => {
    const found = partnerBySlug(req.params.slug);
    if (!found) return res.status(404).json({ success: false });
    partner.ensure(found.code, found.cfg);
    if (!partner.checkPass(found.code, req.query.pass)) return res.status(403).json({ success: false });
    res.set("Cache-Control", "no-store");
    res.json({ success: true, stats: partner.stats(found.code) });
  });
  // выплату партнёру отмечаем с админ-кодом: /esim/api/partner/<слаг>/payout?adm=…&rub=…
  app.get("/esim/api/partner/:slug/payout", (req, res) => {
    if (!isAdm(req)) return res.status(403).json({ success: false });
    const found = partnerBySlug(req.params.slug);
    if (!found) return res.status(404).json({ success: false });
    res.json({ success: true, stats: partner.addPayout(found.code, req.query.rub, req.query.note) });
  });
  // Новые партнёры (рассылка агентствам, 17.11.2026): кабинет voyomobile.ru/p/<слаг>.
  // Ищется по промокодам на каждый запрос, поэтому нового партнёра видно сразу,
  // без перезапуска и без правки server.js. Старый адрес /visazen остаётся.
  app.get("/p/:slug", (req, res, next) => {
    if (!partnerBySlug(req.params.slug)) return next();
    res.set("Cache-Control", "no-store, no-cache, must-revalidate");
    res.set("X-Robots-Tag", "noindex, nofollow");
    res.sendFile(esimPage(req, "esim-partner.html"));
  });
  partnerCodes().forEach((x) => {
    const slug = String(x.cfg.slug || "").toLowerCase().replace(/[^a-z0-9_-]/g, "");
    if (!slug) return;
    app.get("/" + slug, (req, res) => {
      res.set("Cache-Control", "no-store, no-cache, must-revalidate");
      res.sendFile(esimPage(req, "esim-partner.html"));
    });
  });

  // ── Первая линия: чат сам отвечает по делу, не дожидаясь оператора ──
  // 23.09.2026 в 07:35 человек написал «перестала работать eSIM», получил только
  // «ожидайте оператора» и полтора часа разбирался сам (помогло переустановить
  // профиль). Оператор в такое время письмо не читает, поэтому теперь на
  // сообщение о неполадке чат сразу смотрит заказ человека и остаток у
  // поставщика и отвечает по тому, что видит.
  const TROUBLE_RE = /(не\s*работа|перестал|пропал|отвалил|нет\s*(интернет|сет|связ|трафик)|не\s*лов|не\s*подключ|не\s*могу|не\s*устанав|не\s*актив|не\s*вид|ошибк|сбой|медленн|отключ)/i;
  // заказ человека: сначала по адресу страницы (/esim/my?o=…), потом по контакту
  async function chatOrder(chat) {
    return (await ordersByContact(chat.contact, chat.page, chat.vid))[0] || null;
  }
  const GB = (mb) => (Math.round(mb / 102.4) / 10).toString().replace(".", ",");
  // шаги «пакет живой, а интернета нет» — ровно то, чем люди и чинят сами
  function stepsNoNet(o) {
    const steps = [
      "1. Включите режим полёта на 15 секунд и выключите. Чаще всего помогает именно это: телефон заново регистрируется в сети.",
      "2. Проверьте, что линия eSIM включена, выбрана для мобильного интернета и у неё включён роуминг данных. iPhone: Настройки → Сотовая связь. Android: Настройки → Подключения → Диспетчер SIM-карт и Мобильные сети. Без роуминга данных eSIM за границей не работает.",
      "3. Выберите сеть вручную: в настройках линии eSIM выключите автоматический выбор сети и выберите из списка другого оператора.",
      "4. Перезагрузите телефон.",
    ];
    if (String(o.src || "") === "esimaccess") {
      steps.push("5. Если не помогло — удалите профиль eSIM и установите заново по своему QR: " + o.myUrl +
        " Пакет и остаток при этом сохраняются, QR остаётся рабочим. Иногда профиль встаёт со второй попытки.");
    } else {
      steps.push("5. Если не помогло — напишите здесь, проверим профиль у оператора и при необходимости выпустим новый. Удалять профиль сами пока не надо.");
    }
    return steps.join("\n");
  }
  // Свои проверочные чаты письмами не беспокоим: 29.09.2026 тестовая переписка
  // с probe@example.com ушла Андрею как «нужен ответ в чате поддержки».
  // Где идёт разговор — для робота и первой линии (16.12.2026): в чате витрины VSC (visa-sc.ru/esim, voyomobile.ru/vsc)
  // сервис называется VSC mobile и покупку предлагаем там же, а не на voyomobile.ru.
  function chatWhere(chat) {
    if (!chat) return "чат на сайте";
    if (chat.tgChatId) return "телеграм-бот";
    const onVscSite = /(^|\.)visa-(sc|gum)\.ru$/i.test(chat.host || "");
    if (onVscSite || chat.brand === "vsc" || /^\/vsc(\/|$|\?)|[?&]b=vsc/i.test(chat.page || ""))
      return "чат на сайте VSC mobile (" + (onVscSite ? "visa-sc.ru/esim" : "voyomobile.ru/vsc") + ")";
    return "чат на сайте";
  }
  function isTestChat(chat) {
    if (chat && ((chat.tgChatId && MUTE_TG.indexOf(String(chat.tgChatId)) >= 0) ||
      (chat.vid && MUTE_VID.indexOf(String(chat.vid).toLowerCase()) >= 0))) return true;   // спам, см. MUTE_TG
    if (chat && mutedPhone(chat.contact)) return true;   // спам-номера, см. MUTE_PHONE
    const c = String((chat && chat.contact) || "").toLowerCase();
    if (!c) return false;
    const digits = c.replace(/\D/g, "");
    return /@example\.com$|^test-(bot|check)@/.test(c) ||
      TEST_EMAILS.indexOf(normEmail(c)) >= 0 ||
      (digits && (TEST_PHONES.indexOf(digits) >= 0 || digits === "79990000000"));
  }
  // Робот не справился и зовёт человека: клиенту честно говорим, что ждать (12.10.2026).
  // Один раз на эскалацию: пока оператор не ответил, не повторяем.
  const WAIT_TEXT = "Позвал специалиста, он ответит здесь же, в этом чате. Обычно это занимает до часа. Пожалуйста, немного подождите.";
  const WAIT_TEXT_OFF = "Позвал специалиста, он ответит здесь же, в этом чате. Сейчас выходные, поэтому ответ может прийти позже обычного. Пожалуйста, подождите.";
  function tellWaiting(chat) {
    const c = support.findChat(chat.id) || chat;
    const lastOp = (c.messages || []).filter((m) => m.from === "operator").pop();
    if (c.escAt && (!lastOp || lastOp.ts < c.escAt)) return;
    support.botMessage(c.id, support.mailWindowOpen() ? WAIT_TEXT : WAIT_TEXT_OFF, "escAt");
  }
  // Сторож: позвали человека, а через 30 минут ответа всё нет — письмо Андрею (тем же окном, что и остальные)
  function escalationWatch() {
    const list = support.loadChats();
    let dirty = false;
    list.forEach((c) => {
      if (!c.escAt || c.escMailedFor === c.escAt) return;
      const age = Date.now() - c.escAt;
      if (age < 30 * 60 * 1000 || age > 3 * 864e5) return;
      if ((c.messages || []).some((m) => m.from === "operator" && m.ts > c.escAt)) return;
      if (c.resolvedAt && c.resolvedAt > c.escAt) return;   // робот поддержки закрыл без ответа (спам, уже решено)
      c.escMailedFor = c.escAt; dirty = true;
      if (isTestChat(c)) return;
      const said = (c.messages || []).filter((m) => m.from === "client").slice(-5).map((m) => "\u2022 " + m.text).join("\n");
      support.queueMail({
        subject: "VOYO eSIM: 30 минут без ответа, чат #" + c.id,
        text: "Робот позвал человека " + new Date(c.escAt + 3 * 3600e3).toISOString().slice(11, 16) + " МСК, ответа до сих пор нет. " +
          "Клиенту сказано, что ответ будет в течение часа.\n\nЧто пишет:\n" + (said || "—") +
          "\n\nОтветить: " + (process.env.ESIM_PANEL_URL || "https://dev.voyomobile.ru") + ", раздел «Поддержка»." +
          (c.contact ? "\nКонтакт: " + c.contact : "") + "\nЧат: " + c.id,
      });
    });
    if (dirty) support.saveChats(list);
  }
  setInterval(() => { try { escalationWatch(); } catch (err) { console.error("esim сторож эскалаций:", err.message); } }, 5 * 60 * 1000);

  function callOperator(chat, why) {
    // 16.12.2026 (Андрей): вместо письма людям дело решает робот второй линии (esimagent.js). Людей зовём,
    // только если робот выключен, упёрся в суточный лимит, сломался или сам решил, что случай критический.
    // Если в чате в последние 2 часа отвечал живой сотрудник — не встреваем, разговор ведёт он.
    const human = (chat.messages || []).some((m) => m.from === "operator" && m.by !== AGENT_NAME && Date.now() - m.ts < 2 * 3600e3);
    const ownerChat = [chat.contact, chat.owner].some((v) => v && OWNER_EMAIL && normEmail(v) === OWNER_EMAIL);   // 16.12.2026
    if ((!isTestChat(chat) || agentTestOn() || ownerChat) && !human && agentLive()) {
      const c0 = support.findChat(chat.id) || chat;
      // «смотрю» — один раз на заход: робот второй линии в этом чате ещё не отвечал в последние 6 часов
      // «смотрю…» не дублирует «ваше сообщение получено», если оно ушло только что (16.12.2026, «без воды»)
      const ackJust = (c0.messages || []).some((m) => m.from !== "client" && /сообщение получено/i.test(m.text || "") && Date.now() - m.ts < 120000);
      if (!(c0.agentAt && Date.now() - c0.agentAt < 6 * 3600e3)) {
        if (!ackJust) support.botMessage(c0.id, AGENT_HOLD_TEXT, "escAt");
        else { const L = support.loadChats(), x = L.find((q) => q.id === c0.id); if (x) { x.escAt = Date.now(); support.saveChats(L); } }   // метка для сторожа ожидания (30 мин) нужна и без текста
      }
      agentChatSoon(chat.id, why);
      return true;
    }
    // проверочный режим (ESIM_AGENT=shadow): люди отвечают как раньше, робот параллельно только пишет в журнал, что сделал бы
    if (agent.shadow() && agent.on() && !human) setTimeout(() => { const c = support.findChat(chat.id); if (c) agent.handleChat(c, why, null).catch(() => {}); }, 20000);
    tellWaiting(chat);
    if (isTestChat(chat)) { console.log("esim support: тестовый чат", chat.id, "— письмо не шлём (" + why + ")"); return false; }
    return support.attention(chat, why);
  }
  const agentLive = () => agent.on() && !agent.shadow();
  // Сквозная проверка робота на своих проверочных чатах (16.12.2026): файл .esim/agent-test-until с меткой времени,
  // после неё перестаёт действовать сам. Копии ответов на почту для проверочных чатов и так не уходят.
  const agentTestOn = () => { try { return Number(fs.readFileSync(path.join(DIR, "agent-test-until"), "utf8")) > Date.now(); } catch (_) { return false; } };
  const AGENT_NAME = "Робот поддержки";
  const AGENT_HOLD_TEXT = "Смотрю вашу eSIM и переписку, отвечу здесь через пару минут.";
  // «печатает…» как в мессенджерах (16.12.2026, Андрей): пока первая линия или робот готовят ответ.
  // Живёт в памяти: после перезапуска просто пропадёт. Снимается ответом в чат или по сроку.
  // В телеграме то же самое — родное «печатает…» (sendChatAction, держится 5 с, поэтому повторяем).
  const _typing = new Map();   // id чата → до какого времени
  const _tgTyping = new Map(); // id чата → таймер повтора для телеграма
  function isTyping(id) {
    const t = _typing.get(id);
    if (!t) return false;
    if (t < Date.now()) { _typing.delete(id); return false; }
    return true;
  }
  function typingOff(id) {
    _typing.delete(id);
    const tm = _tgTyping.get(id); if (tm) { clearInterval(tm); _tgTyping.delete(id); }
  }
  function typingOn(chat, ms) {
    if (!chat || !chat.id) return;
    _typing.set(chat.id, Math.max(_typing.get(chat.id) || 0, Date.now() + (ms || 90000)));
    if (chat.tgChatId && opts && opts.notifyTelegram && !_tgTyping.has(chat.id)) {
      const ping = () => { if (!isTyping(chat.id)) return typingOff(chat.id); opts.notifyTelegram({ chatId: chat.tgChatId, kind: "typing" }).catch(() => {}); };
      ping();
      _tgTyping.set(chat.id, setInterval(ping, 4500));
    }
  }
  // несколько сообщений подряд — одно дело: ждём 20 секунд тишины, потом отдаём роботу
  const _agentTimers = new Map();
  function agentChatSoon(id, why) {
    clearTimeout(_agentTimers.get(id));
    typingOn(support.findChat(id) || { id }, 5 * 60e3);
    _agentTimers.set(id, setTimeout(() => {
      _agentTimers.delete(id);
      const c = support.findChat(id);
      if (!c) return;
      markChat(id, { agentAt: Date.now() });
      agent.handleChat(c, why, (fail) => {
        console.error("esim агент: чат " + id + " — " + fail);
        tellWaiting(c);
        support.attention(support.findChat(id) || c, why + ". " + fail);
      }).then((took) => {
        if (!took) { tellWaiting(c); support.attention(support.findChat(id) || c, why); }
      }).catch((e) => { console.error("esim агент:", e.message); support.attention(support.findChat(id) || c, why); });
    }, 20000));
  }
  function markChat(id, patch) {
    const list = support.loadChats(), c = list.find((x) => x.id === id);
    if (c) { Object.assign(c, patch); support.saveChats(list); }
  }

  // Один ответ моделью: с досье по человеку, если покупки есть, и просто по
  // знаниям о продукте, если их нет. Возвращает true, если человеку ответили.
  async function doctorReply(chat, why) {
    if (!doctor.aiOn()) return false;
    let mine = [], st = [];
    try {
      mine = await ordersByContact(chat.contact, chat.page, chat.vid);
      st = mine.length ? await orderStates(mine) : [];
    } catch (_) {}
    const seen = await doctor.diagnose({ where: chatWhere(chat),
      messages: chat.messages, orders: mine, states: st,
      ua: chat.ua, ip: chat.ip, tried: [why], refundAllowed: false,
    }).catch((e) => { console.error("esim доктор:", e.message); return null; });
    if (!seen || !seen.reply || seen.action === "escalate") return false;
    support.botMessage(chat.id, seen.reply, "autoDiag");
    console.log("esim первая линия ответила по вопросу:", seen.diagnosis);
    return true;
  }

  // «спасибо, помогло» — не повод звать оператора
  const THANKS_RE = /^\s*(спасибо|благодар|помогло|заработал|всё работает|все работает|ок|ok|👍|🙏)/i;
  // ── Вторая линия: сервер сам решает проблему, не дожидаясь оператора ──
  // 29.09.2026, просьба Андрея: «решай до того, как мне придёт письмо».
  // Шаг 1 — точный разбор по всем eSIM человека (частый случай: включены две
  // линии сразу, телефон держится за старую и новую не регистрирует).
  // Шаг 2 — бесплатная замена пакетом другого поставщика.
  // Шаг 3 — возврат денег. Письмо оператору уходит, только если всё это не подошло.
  const GBs = (mb) => (Math.round(mb / 102.4) / 10).toString().replace(".", ",");
  // Состояние eSIM клиента для первой линии, робота и панели поддержки.
  // 16.12.2026 (Андрей: «по моим симкам хуйню отвечает»): статус берём ТОТ ЖЕ, что видит клиент в кабинете —
  // журнал сроков (esim-expiry.json: истекла, израсходована, аннулирована) плюс живой ответ поставщика.
  // Раньше смотрели только поставщика: по закончившейся eSIM он ничего не отдаёт, и выходило «ещё не установлена».
  // forClient — единственное, по чему можно говорить клиенту о статусе.
  function stateForClient(x) {
    const d = (iso) => { try { const t = new Date(iso); return String(t.getDate()).padStart(2, "0") + "." + String(t.getMonth() + 1).padStart(2, "0"); } catch (_) { return ""; } };
    const gb = (mb) => (mb < 1000 ? Math.round(Math.max(0, mb)) + " МБ" : String(Math.round(mb / 102.4) / 10).replace(".", ",") + " ГБ");
    if (x.annulled) return "АННУЛИРОВАНА, не работает";
    if (x.expired) return "СРОК ИСТЁК, не работает" + (x.ends ? " (действовала до " + d(x.ends) + ")" : "");
    if (x.usedUp) return "ТРАФИК ИЗРАСХОДОВАН, не работает";
    if (!x.known) return "СТАТУС НЕ ИЗВЕСТЕН: поставщик сейчас не отдаёт данные. Не утверждай, работает она или нет";
    if (x.deleted) return "удалена с телефона, пакет не израсходован";
    if (x.active) return "РАБОТАЕТ, осталось " + gb(x.left) + " из " + gb(x.total) + (x.ends ? ", до " + d(x.ends) : "");
    if (x.installed) return "установлена на телефон, пакет ещё не начат (срок пойдёт с первого подключения в стране)";
    return "ещё не установлена, QR не использован";
  }
  async function orderStates(mine) {
    const out = [];
    const exp = readJson(EXPIRY_FILE, {});
    let cat = null; try { cat = catalogNow(); } catch (_) {}
    const ruOf = (o) => { try { return planRu(((cat && cat.products) || []).find((p) => p.id === o.productId), o.label).text; } catch (_) { return o.label; } };
    const fin = (st) => { st.ru = ruOf(st.o); st.forClient = stateForClient(st); return st; };
    const list = mine.slice().sort((a, b) => (b.paidAt || b.ts || 0) - (a.paidAt || a.ts || 0));
    // аннулированные и уже закончившиеся по журналу — к поставщику не спрашиваем (у аннулированной профиль ещё «скачан»)
    let asked = 0;
    for (const o of list) {
      const id = o.mmOrderId, e = exp[id] || {};
      if (o.annulledAt || e.cancelled) { out.push(fin({ o, u: null, annulled: true, known: true, installed: false, active: false, total: 0, left: 0, expired: false })); continue; }
      if (expiredOf(id, exp) || e.usedUp) { out.push(fin({ o, u: null, known: true, installed: false, active: false, total: 0, left: 0, expired: expiredOf(id, exp), usedUp: !!e.usedUp, ends: e.ends || null })); continue; }
      if (asked >= 8) continue;
      asked++;
      let u = null;
      try { u = await providerFor(id).getUsage(id); } catch (_) {}
      const packs = (u && u.packages) || [];
      const total = packs.reduce((a, x) => a + (x.totalMb || 0), 0), left = packs.reduce((a, x) => a + (x.remainingMb || 0), 0);
      const ends = packs.map((x) => x.expiresAt && x.activatedAt ? x.expiresAt : null).filter(Boolean).sort().slice(-1)[0] || e.ends || null;
      out.push(fin({ o, u, known: !!(u && (packs.length || u.installed || u.deleted)),
        installed: !!(u && u.installed),
        active: packs.some((x) => x.activatedAt),
        total, left, ends,
        expired: !!(u && u.expired) || !!(ends && new Date(ends).getTime() <= Date.now()),
        usedUp: !!(u && u.usedUp) || (total > 0 && left <= 0 && !(u && u.daily)),
        deleted: !!(u && u.deleted),
      }));
    }
    return out;
  }
  // подбираем у eSIM Access равноценный пакет тех же стран
  async function pickReplacement(o) {
    const [cat, rate] = await Promise.all([getCatalog(false), usdRate()]);
    const src = findProduct(cat, o.productId);
    const item = src && src.item;
    if (!item) return null;
    const want = (item.countries || []).slice().sort().join(",");
    if (!want) return null;
    const list = (cat.products || []).filter((p) => isEaId(p.id) && !p.daily && !p.unlimited &&
      (p.countries || []).slice().sort().join(",") === want &&
      Number(p.dataGb || 0) >= Number(item.dataGb || 0) &&
      Number(p.days || 0) >= Number(item.days || 0) &&
      Number(p.costUsd || 99) <= REISSUE_MAX_USD);
    list.sort((a, b) => Number(a.costUsd) - Number(b.costUsd));
    return list[0] || null;
  }
  // выдаём человеку замену за наш счёт и кладём новый QR прямо в чат
  async function giftReplacement(chat, o, sayInstead) {
    // 02.10.2026: подарили Сингапур 10 ГБ человеку, у которого рядом лежал свой
    // рабочий Сингапур 5 ГБ с остатком 2,5 ГБ. Сначала смотрим, нет ли такого.
    const [cat0] = [await getCatalog(false).catch(() => ({ products: [] }))];
    const ctry = (((cat0.products || []).find((x) => x.id === o.productId) || {}).countries || []).slice().sort().join(",");
    if (ctry) {
      const mine = (await ordersByContact(chat.contact, chat.page, chat.vid)).filter((x) => x.id !== o.id && x.mmOrderId !== o.mmOrderId);
      for (const m of mine) {
        const c2 = (((cat0.products || []).find((x) => x.id === m.productId) || {}).countries || []).slice().sort().join(",");
        if (c2 !== ctry) continue;
        const u = await providerFor(m.mmOrderId).getUsage(m.mmOrderId).catch(() => null);
        const left = ((u && u.packages) || []).filter((x) => !x.expired).reduce((a, x) => a + (x.remainingMb || 0), 0);
        if (left >= 100) {
          support.botMessage(chat.id, "У вас есть ещё одна наша eSIM на эту страну, «" + (m.label || "") + "», " +
            "и на ней осталось " + GBs(left) + " ГБ. Переключитесь на неё: Настройки, Сотовая связь, выберите эту линию " +
            "для сотовых данных и включите для неё «Роуминг данных».\n\nЕё страница с остатком: " + m.myUrl, "autoFix2");
          return true;
        }
      }
    }
    const plan = await pickReplacement(o);
    if (!plan) return false;
    const fresh = await esimaccess.createOrder(plan.id);
    const orders = readJson(ORDERS_FILE, []);
    const gift = {
      id: crypto.randomBytes(6).toString("hex"), ts: Date.now(), status: "done",
      productId: plan.id, label: "eSIM " + (plan.title || "") + " · замена",
      priceRub: 0, listPriceRub: 0, email: o.email || null, phone: o.phone || null, lkPhone: o.lkPhone || undefined,
      custKey: o.custKey || normEmail(o.email) || null, tgChatId: o.tgChatId || null,
      base: o.base || BASE_URL, paidAt: Date.now(), src: "esimaccess",
      mmOrderId: fresh.orderId, iccid: fresh.iccid || null, costUsd: plan.costUsd || null,
      giftFor: o.id, giftReason: "замена: пакет не заработал у клиента", brand: o.brand,
    };
    gift.myUrl = myUrlFor(gift, fresh.orderId);
    orders.unshift(gift); writeJson(ORDERS_FILE, orders);
    // старый пакет клиенту больше не нужен: возвращаем деньги у поставщика, если он нетронут
    refundFromSupplier(o, "customer could not get the profile online, replacement issued")
      .then((r) => console.log("esim замена, старый пакет " + o.mmOrderId + ": " + r)).catch(() => {});
    console.log("esim вторая линия: выдана замена", gift.mmOrderId, "вместо", o.mmOrderId);
    support.botMessage(chat.id, sayInstead ? (sayInstead + "\n\nВаш новый QR: " + gift.myUrl) :
      "Не будем вас мучить настройками: выдали вам другую eSIM, другого оператора, за наш счёт. " +
      (plan.title || "") + ".\n\nНовый QR: " + gift.myUrl + "\n\n" +
      "Поставьте её тем же путём: Настройки, Сотовая связь, Добавить eSIM. Старую линию перед этим выключите, " +
      "чтобы телефон не держался за неё. Если и эта не заработает, напишите сюда: вернём деньги.", "autoFix2");
    if (gift.email && opts && opts.sendMail) {
      opts.sendMail({ to: gift.email, subject: "VOYO mobile: выдали вам другую eSIM взамен",
        text: "Ваш пакет не заработал, поэтому мы выдали вам eSIM другого оператора за наш счёт.\n\n" +
          (plan.title || "") + "\nQR и остаток: " + gift.myUrl + "\n\n" +
          "Старую линию eSIM перед установкой выключите. Если и эта не заработает, ответьте на это письмо: вернём деньги.\n\n" +
          "VOYO mobile" }).catch(() => {});
    }
    support.queueMail({
      subject: "VOYO eSIM: вторая линия выдала замену клиенту",
      text: "У человека не заработал пакет, выдали замену другого поставщика за наш счёт.\n\n" +
        "Клиент: " + (gift.email || chat.contact || "—") + "\nБыло: " + (o.label || "—") + " (" + o.mmOrderId + ")\n" +
        "Выдали: " + (plan.title || "") + " (" + gift.mmOrderId + "), себестоимость $" + (plan.costUsd || "?") + "\n" +
        "Чат: " + chat.id,
    });
    return true;
  }
  // Автоотмены «невостребованных» замен больше нет (Андрей, 13.11.2026: «убери эту штуку, не надо лишних
  // действий»). Она гасила замену через трое суток, если поставщик не показывал установку, и 13.11 отменила
  // рабочую eSIM KDDI клиентки в Японии (eSIM Access не отдаёт по KDDI ни установку, ни трафик) с письмом
  // поставщику о возврате. Замены и их отмену решают только люди: /sup/replace, /sup/cancel.

  // Автоматическая замена eSIM за наш счёт ВЫКЛЮЧЕНА (21.10.2026, Андрей: «она не просила замену… не надо
  // такие замены делать, надо решить проблему»). Робот выдал клиентке, у которой 3 ГБ в день, пакет 3 ГБ
  // на весь срок (подбор не умел пакеты «в день»). Теперь робот решает настройкой, а если не вышло —
  // письмо оператору. Вернуть — ESIM_AUTO_REPLACE=1 в .env (и сперва починить pickReplacement для «в день»).
  const AUTO_REPLACE = process.env.ESIM_AUTO_REPLACE === "1";
  async function secondLine(chat) {
    const mine = await ordersByContact(chat.contact, chat.page, chat.vid);
    if (!mine.length) return false;
    const st = await orderStates(mine);
    const here = st.find((x) => chat.page && chat.page.indexOf(x.o.mmOrderId) >= 0) || st[0];
    if (!here) return false;
    const step = chat.autoFix3 ? 3 : (chat.autoFix2 ? 2 : (chat.autoFix1 ? 1 : 0));

    // Разбор головой: модели отдаём переписку и живое состояние всех его eSIM.
    // Она отвечает человеку и говорит нам, чинить словами или менять пакет.
    if (step < 2 && doctor.aiOn()) {
      const tried = [];
      if (chat.autoDiag) tried.push("первый автоматический разбор человеку уже отправляли");
      if (chat.autoFix1) tried.push("подсказку про две включённые линии уже давали");
      if (!AUTO_REPLACE) tried.push("новую eSIM взамен мы НЕ выдаём: не обещай замену и другую eSIM, решай настройкой телефона (роуминг данных, ручной выбор сети, APN, перезагрузка), а если не помогло — передай оператору (action escalate)");
      const seen = await doctor.diagnose({ where: chatWhere(chat),
        messages: chat.messages, orders: mine, states: st,
        ua: chat.ua, ip: chat.ip, tried, refundAllowed: false,
      }).catch((e) => { console.error("esim доктор:", e.message); return null; });
      if (seen && seen.reply) {
        console.log("esim доктор:", seen.diagnosis, "→", seen.action);
        // ответ обещал замену — не отправляем, зовём людей с причиной: решение за Петровым или Андреем
        if (seen.action === "replace" && !AUTO_REPLACE) return { needHuman: "робот считает, что может понадобиться замена eSIM: " + String(seen.diagnosis || "").slice(0, 300) };
        if (seen.action === "replace") {
          const ok = await giftReplacement(chat, here.o, seen.reply).catch((e) => {
            console.error("esim замена:", e.message); return false;
          });
          if (ok) return true;
        }
        if (seen.action !== "escalate") {
          support.botMessage(chat.id, seen.reply, chat.autoFix1 ? "autoFix2" : "autoFix1");
          return true;
        }
      }
      // вопрос про деньги или что-то, где нужен человек: сразу к оператору (12.10.2026)
      if (seen && seen.action === "escalate") return false;
    }

    // Замену уже выдали, а человек пишет дальше. Раньше здесь сервер сам обещал
    // возврат на любое следующее сообщение, даже на «сеть StarHub» (02.10.2026).
    // Деньги решает человек: отвечает модель по сути, а если ей нечем помочь,
    // зовём оператора. Пообещать возврат может только он.
    if (step >= 2) {
      const seen = doctor.aiOn() ? await doctor.diagnose({ where: chatWhere(chat),
        messages: chat.messages, orders: mine, states: st, ua: chat.ua, ip: chat.ip,
        tried: ["замену другим оператором уже выдали, QR в чате выше"], refundAllowed: false,
      }).catch(() => null) : null;
      if (seen && seen.reply && seen.action !== "escalate") {
        support.botMessage(chat.id, seen.reply);
        return true;
      }
      return false;          // наверху это превратится в письмо оператору
    }

    // Шаг 1: две линии сразу — самая частая причина «поставил, а интернета нет»
    const live = st.find((x) => x !== here && x.active && !x.expired && x.left > 20);
    if (step === 0 && here.installed && !here.active && live) {
      support.botMessage(chat.id,
        "Нашли причину. У вас на телефоне две наши eSIM. Старая, «" + (live.o.label || "") + "», сейчас активна, " +
        "на ней осталось " + GBs(live.left) + " ГБ. Новая установлена, но в сеть не вышла: телефон держится за старую " +
        "и новую не регистрирует.\n\n" +
        "1. Настройки, Сотовая связь: выключите старую линию eSIM.\n" +
        "2. Для новой включите «Роуминг данных» и выберите её в пункте «Сотовые данные».\n" +
        "3. Режим полёта на 15 секунд и обратно.\n\n" +
        "Через минуту интернет появится. Если нет, напишите сюда, разберёмся.",
        "autoFix1");
      return true;
    }

    // Шаг 2 (и шаг 1, если подсказать нечем): бесплатная замена другим оператором
    if (AUTO_REPLACE && (!here.active || here.left < 20)) {
      const ok = await giftReplacement(chat, here.o).catch((e) => {
        console.error("esim замена:", e.message); return false;
      });
      if (ok) return true;
    }
    return false;
  }

  // ── План оператора по конкретному человеку (08.10.2026) ─────────────────
  // Андрей закрывает компьютер, а решение по клиенту уже понятно: кладём его в
  // .esim/caseplans.json, и сервер, когда человек ответит, действует по плану
  // сам, без письма. Вид «companion»: две eSIM, вторая была для спутника. Если
  // у спутника её нет — бесплатно выпускаем такую же новую, лишнюю отключаем и
  // просим поставщика вернуть за неё деньги (письмо им с копией Андрею).
  const CASEPLANS_FILE = path.join(DIR, "caseplans.json");
  function casePlanFor(chat) {
    const now = Date.now();
    return readJson(CASEPLANS_FILE, []).find((p) => !p.done && now < (p.until || 0) &&
      ((p.chats || []).indexOf(chat.id) >= 0 || (p.tg && String(chat.tgChatId || "") === String(p.tg)) ||
       (p.phone && String(chat.contact || "").replace(/\D/g, "").indexOf(p.phone) >= 0))) || null;
  }
  function casePlanSave(id, patch) {
    const all = readJson(CASEPLANS_FILE, []);
    const p = all.find((x) => x.id === id);
    if (p) { Object.assign(p, patch); writeJson(CASEPLANS_FILE, all); }
  }
  async function companionReissue(plan, chat) {
    const spare = readJson(ORDERS_FILE, []).find((x) => x.id === plan.spareOrder);
    if (!spare || !spare.productId) throw new Error("нет заказа " + plan.spareOrder);
    const fresh = await esimaccess.createOrder(spare.productId);
    const orders = readJson(ORDERS_FILE, []);
    const gift = {
      id: crypto.randomBytes(6).toString("hex"), ts: Date.now(), status: "done",
      productId: spare.productId, label: (spare.label || "eSIM") + " · для спутника, замена",
      priceRub: 0, listPriceRub: 0, email: spare.email || null, phone: spare.phone || null, lkPhone: spare.lkPhone || undefined,
      custKey: spare.custKey || null, tgChatId: spare.tgChatId || null,
      base: spare.base || BASE_URL, paidAt: Date.now(), src: "esimaccess",
      mmOrderId: fresh.orderId, iccid: fresh.iccid || null, costUsd: spare.costUsd || null,
      giftFor: spare.id, giftReason: "вторая eSIM попала не на тот телефон, выпустили спутнику новую",
    };
    gift.myUrl = myUrlFor(gift, fresh.orderId);
    orders.unshift(gift); writeJson(ORDERS_FILE, orders);
    const r = await refundFromSupplier(spare, "the customer installed the companion's eSIM on the wrong phone, data unused; we issued a new one")
      .catch((e) => "ошибка: " + e.message);
    console.log("esim план " + plan.id + ": спутнику выдана " + gift.mmOrderId + ", лишняя " + spare.mmOrderId + ": " + r);
    return { gift, refund: r, spare };
  }
  // Вид «keep_or_refund» (12.10.2026): неиспользованную eSIM предложили оставить
  // на следующую поездку. Согласился — письмо «решено». Настаивает на деньгах —
  // подтверждаем возврат, отключаем eSIM у поставщика, просим его вернуть деньги
  // на баланс, Андрею письмо: какую сумму вернуть клиенту на карту.
  // Вид «keep_or_refund» (12.10.2026): неиспользованную eSIM предложили оставить
  // на следующую поездку. Согласился — письмо «решено». Просит деньги — сначала
  // возвращаем на баланс VOYO mobile (Андрей: «сперва на баланс, не устроит —
  // вернём на карту»), eSIM отключаем у поставщика и просим вернуть деньги нам.
  // Попросит на карту — снимаем с баланса и пишем Андрею вернуть на карту.
  // ── Журнал возвратов денег клиентам (12.10.2026) ──────────────────────────
  // На карту Андрей возвращает в кабинете банка, сервер об этом не знает —
  // поэтому раз в сутки спрашиваем у банка статус оплат: REFUNDED и
  // PARTIAL_REFUNDED дают сумму возврата. На баланс VOYO mobile возвращает сам
  // сервер (план по клиенту) — такие записи кладёт он же. Журнал читает панель:
  // плитка «Возвраты», «Итог» после возвратов, блок «Сервис».
  const REFUNDS_FILE = path.join(DIR, "refunds.json");
  function refundsLoad() { return readJson(REFUNDS_FILE, []); }
  function refundPut(rec) {
    const all = refundsLoad().filter((x) => x.id !== rec.id);
    all.unshift(rec); writeJson(REFUNDS_FILE, all.slice(0, 3000));
  }
  function refundDrop(id) { writeJson(REFUNDS_FILE, refundsLoad().filter((x) => x.id !== id)); }
  let _bankSyncRunning = false;
  async function syncBankRefunds(full) {
    if (_bankSyncRunning || !tbank.ready()) return;
    _bankSyncRunning = true;
    try {
      const since = full ? 0 : Date.now() - 75 * 864e5;
      const all = readJson(ORDERS_FILE, []).filter((o) => o.paymentId && o.paidAt && o.paidAt >= since && (o.priceRub || 0) > 0 && !isTestOrder(o));
      const byPay = new Map();
      all.forEach((o) => { const k = String(o.paymentId); if (!byPay.has(k)) byPay.set(k, []); byPay.get(k).push(o); });
      const have = new Map(refundsLoad().map((x) => [x.id, x]));
      let found = 0;
      for (const [pid, list] of byPay) {
        let st = null;
        try { st = await tbank.getState(pid, list[0].terminal); } catch (_) { continue; }
        const s = String((st && st.Status) || "");
        if (s !== "REFUNDED" && s !== "PARTIAL_REFUNDED") continue;
        const paid = list.reduce((a, o) => a + (o.priceRub || 0), 0);
        const left = st.Amount != null ? Number(st.Amount) / 100 : 0;
        const rub = Math.max(0, Math.round(paid - left));
        if (!rub) continue;
        const id = "bank:" + pid, prev = have.get(id);
        if (prev && prev.rub === rub) continue;
        const main = list.find((o) => !o.groupOf) || list[0];
        refundPut({ id, kind: "card", rub, paymentId: pid, orderIds: list.map((o) => o.id),
          ts: prev ? prev.ts : (full ? (main.paidAt || Date.now()) : Date.now()),
          phone: main.phone || null, email: main.email || null, custKey: main.custKey || null, tgChatId: main.tgChatId || null,
          label: main.label || "", note: s === "PARTIAL_REFUNDED" ? "частичный возврат" : "возврат" });
        found++;
        await new Promise((r) => setTimeout(r, 250));
      }
      if (found) console.log("esim: возвраты по банку — новых или изменённых " + found);
    } finally { _bankSyncRunning = false; }
  }
  // первый раз — по всей истории, дальше раз в сутки в 04:40 МСК за 75 дней
  setTimeout(() => { syncBankRefunds(!fs.existsSync(REFUNDS_FILE)).catch((x) => console.error("esim возвраты:", x.message)); }, 120000);
  setInterval(() => {
    const h = new Date(Date.now() + 3 * 3600e3);
    if (h.getUTCHours() === 4 && h.getUTCMinutes() >= 40 && h.getUTCMinutes() < 50) syncBankRefunds(false).catch((x) => console.error("esim возвраты:", x.message));
  }, 10 * 60 * 1000);

  async function keepOrRefundAnswer(plan, chat) {
    const mine = await ordersByContact(chat.contact, chat.page, chat.vid).catch(() => []);
    const st = mine.length ? await orderStates(mine).catch(() => []) : [];
    const balanceStage = plan.stage === "balance";
    const seen = await doctor.diagnose({ where: chatWhere(chat),
      messages: chat.messages, orders: mine, states: st, ua: chat.ua, ip: chat.ip, refundAllowed: true,
      tried: [balanceStage
        ? "ПЛАН ОПЕРАТОРА. Мы вернули человеку " + plan.refundRub + " ₽ на баланс VOYO mobile за неиспользованную eSIM и предложили, если удобнее, вернуть на карту. " +
          "В diagnosis первым словом поставь метку: [карта] если он хочет деньги на карту, [ок] если его устраивает баланс или он благодарит, [другое] если вопрос о другом. reply нужен только для [другое]."
        : "ПЛАН ОПЕРАТОРА. Мы предложили человеку оставить неиспользованную eSIM на следующую поездку (она действует до " + (plan.validTill || "весны") +
          ") или оформить за неё возврат. В diagnosis первым словом поставь метку: [возврат] если он хочет деньги назад, [оставит] если согласен оставить, " +
          "[другое] если вопрос о другом. reply нужен только для [другое]: коротко ответь по сути."],
    }).catch((x) => { console.error("esim план, доктор:", x.message); return null; });
    const tag = String((seen && seen.diagnosis) || "").trim();
    const spare = readJson(ORDERS_FILE, []).find((x) => x.id === plan.spareOrder) || {};
    const who = spare.custKey || spare.email || (chat.tgChatId ? "tg:" + chat.tgChatId : "");

    if (!balanceStage && /^\[возврат\]/i.test(tag)) {
      if (!who) { callOperator(chat, "по плану нужно вернуть деньги на баланс, но не нашли карточку клиента"); return true; }
      addBalance(who, plan.refundRub, "возврат за неиспользованную eSIM " + (spare.mmOrderId || ""));
      refundPut({ id: "plan:" + plan.id, kind: "balance", rub: plan.refundRub, ts: Date.now(), orderIds: [spare.id],
        phone: spare.phone || null, email: spare.email || null, custKey: spare.custKey || null, tgChatId: spare.tgChatId || null,
        label: spare.label || "", note: "возврат на баланс VOYO mobile" });
      const r = spare.mmOrderId ? await refundFromSupplier(spare, "the customer's companion did not use this eSIM, we refund the customer").catch((x) => "ошибка: " + x.message) : "заказ не найден";
      casePlanSave(plan.id, { stage: "balance", balanceAt: Date.now(), supplier: r, since: Date.now() });
      support.botMessage(chat.id, "Вернули " + plan.refundRub + " ₽ на ваш баланс в VOYO mobile. Ими можно оплатить следующую eSIM: при покупке баланс спишется сам, в боте и на сайте.\n\n" +
        "Если удобнее получить деньги на карту, напишите «на карту», вернём туда. Вторую eSIM мы отключили, первая работает как обычно.", "autoFix2");
      planMail("VOYO eSIM: клиенту вернули " + plan.refundRub + " ₽ на баланс",
        "Клиент " + (chat.contact || "—") + " попросил деньги за неиспользованную eSIM. Вернули " + plan.refundRub + " ₽ на его баланс VOYO mobile и предложили, если нужно, вернуть на карту.\n\n" +
        "eSIM " + (spare.mmOrderId || "—") + " отключена у поставщика: " + r + ". Когда поставщик вернёт деньги на баланс, придёт отдельное письмо.\n" +
        "Если клиент попросит на карту, придёт письмо с суммой.\n\nЧат: " + chat.id);
      return true;
    }
    if (balanceStage && /^\[карта\]/i.test(tag)) {
      if (who) addBalance(who, -plan.refundRub, "вернули на карту вместо баланса");
      refundDrop("plan:" + plan.id);   // на карту — запись появится сама после сверки с банком
      casePlanSave(plan.id, { done: Date.now(), result: "card" });
      support.botMessage(chat.id, "Хорошо, вернём " + plan.refundRub + " ₽ на карту, с которой вы платили. Обычно деньги приходят в течение нескольких дней.", "autoFix2");
      planMail("VOYO eSIM: верните клиенту " + plan.refundRub + " ₽ на карту",
        "Клиент " + (chat.contact || "—") + " попросил деньги на карту вместо баланса. С его баланса " + plan.refundRub + " ₽ сняли.\n\n" +
        "Верните в Т-Банке " + plan.refundRub + " ₽ по платежу " + (plan.paymentId || "—") + " (частичный возврат: " + (plan.refundNote || "") + ").\n" +
        "Клиенту написали, что деньги придут на карту.\n\nЧат: " + chat.id);
      return true;
    }
    if ((balanceStage && /^\[ок\]/i.test(tag)) || (!balanceStage && /^\[оставит\]/i.test(tag))) {
      casePlanSave(plan.id, { done: Date.now(), result: balanceStage ? "balance" : "kept" });
      if (!balanceStage) support.botMessage(chat.id, "Отлично, тогда eSIM просто ждёт следующей поездки. В Турции включите её для мобильного интернета и «Роуминг данных», и она заработает. Хорошей поездки!", "autoFix2");
      planMail("VOYO eSIM: вопрос клиента решён" + (balanceStage ? " (деньги на балансе)" : " без возврата"),
        "Клиент " + (chat.contact || "—") + (balanceStage ? " согласен, что " + plan.refundRub + " ₽ остаются на балансе VOYO mobile. Возврата на карту не будет." : " согласился оставить неиспользованную eSIM на следующую поездку. Возврата не будет.") + "\n\nЧат: " + chat.id);
      return true;
    }
    if (seen && seen.reply) { support.botMessage(chat.id, seen.reply, "autoDiag"); return true; }
    callOperator(chat, balanceStage ? "по плану ждали ответа «баланс или на карту», разобрать ответ не вышло" : "по плану ждали ответа «оставить или вернуть», разобрать ответ не вышло");
    return true;
  }
  async function casePlanAnswer(chat, last) {
    const plan = casePlanFor(chat);
    if (!plan || last.ts < (plan.since || 0) || !doctor.aiOn()) return false;
    if (plan.kind === "keep_or_refund") return keepOrRefundAnswer(plan, chat);
    if (plan.kind !== "companion") return false;
    const mine = await ordersByContact(chat.contact, chat.page, chat.vid).catch(() => []);
    const st = mine.length ? await orderStates(mine).catch(() => []) : [];
    const seen = await doctor.diagnose({ where: chatWhere(chat),
      messages: chat.messages, orders: mine, states: st, ua: chat.ua, ip: chat.ip, refundAllowed: false,
      tried: ["ПЛАН ОПЕРАТОРА ПО ЭТОМУ ЧЕЛОВЕКУ. Он купил две eSIM, вторая была для его спутника. Мы ответили, что вторая, " +
        "похоже, уже стоит на другом устройстве, и попросили проверить телефон спутника. Как поступить с его ответом: " +
        "если у спутника eSIM нет, обе стоят у самого человека, или он просит переделать eSIM для второго человека — action replace " +
        "(мы бесплатно выпустим новую eSIM для спутника и отключим лишнюю; reply коротко, текст с QR подставим сами). " +
        "Если подтверждает, что у спутника eSIM есть, — action advice: как включить её в Турции (выбрать эту линию для мобильного " +
        "интернета, включить «Роуминг данных»). Если требует деньги — action advice: предложи бесплатно выпустить новую eSIM для " +
        "спутника, деньги не обещай. Если он отказывается от замены и снова требует деньги — action escalate. " +
        "В diagnosis первым словом поставь метку: [есть] если у спутника eSIM есть, [нет] если нет, [деньги] если требует деньги, [другое] в остальных случаях."],
    }).catch((e) => { console.error("esim план, доктор:", e.message); return null; });
    if (!seen) { callOperator(chat, "по плану клиента ответ модели не получился, нужен живой ответ"); return true; }
    if (seen.action === "replace") {
      let res = null;
      try { res = await companionReissue(plan, chat); } catch (e) { console.error("esim план, замена:", e.message); }
      if (!res) { callOperator(chat, "по плану нужно выпустить eSIM спутнику, но выпуск не прошёл"); return true; }
      casePlanSave(plan.id, { done: Date.now(), result: "reissued", gift: res.gift.mmOrderId, refund: res.refund });
      support.botMessage(chat.id,
        "Готово: бесплатно выпустили новую eSIM для второго человека. Перешлите ему эту ссылку, там его QR-код:\n" + res.gift.myUrl +
        "\n\nПусть отсканирует его на своём телефоне: Настройки, Сотовая связь (или SIM-карты), Добавить eSIM. Лучше дома по Wi-Fi, до поездки. " +
        "В Турции для этой линии включите «Роуминг данных».\n\n" +
        "Лишнюю вторую eSIM на вашем телефоне мы отключили, её можно удалить в настройках. Ваша первая eSIM работает как обычно.", "autoFix2");
      planMail("VOYO eSIM: клиенту сделали замену, лишний пакет отключён у оператора",
        "Клиент " + (chat.contact || "—") + ": вторая eSIM оказалась не у спутника.\n\n" +
        "Замена: спутнику бесплатно выпустили новую eSIM " + res.gift.label + " (" + res.gift.mmOrderId + "), ссылка с QR отправлена клиенту в чат.\n" +
        "Лишний пакет " + res.spare.mmOrderId + " отключён у оператора, возврат за него запрошен: " + res.refund + ".\n" +
        "Когда eSIM Access вернёт деньги на баланс, придёт отдельное письмо.\n\nЧат: " + chat.id);
      return true;
    }
    if (seen.action === "escalate") {
      casePlanSave(plan.id, { escalated: Date.now() });
      callOperator(chat, "клиент отказывается от бесплатной замены и требует вернуть деньги за вторую eSIM");
      return true;
    }
    if (seen.reply) {
      support.botMessage(chat.id, seen.reply, "autoDiag");
      if (/^\s*\[есть\]/i.test(String(seen.diagnosis || ""))) {
        casePlanSave(plan.id, { done: Date.now(), result: "resolved" });
        planMail("VOYO eSIM: вопрос клиента решён без замены и возврата",
          "Клиент " + (chat.contact || "—") + " подтвердил, что вторая eSIM стоит у спутника. Объяснили, как включить её в поездке.\n" +
          "Замены и возврата не было, деньги не тратили.\n\nЧат: " + chat.id);
      }
      return true;
    }
    return false;
  }
  function planMail(subject, text) {
    if (!(opts && opts.sendMail)) return;
    if (agentLive() && !/верните клиенту|не получается аннулировать|неделю не возвращает/i.test(subject)) { agent.note("plan", subject, text); return; }
    // итоги по обращениям — тоже обращения: до 10.12.2026 Кате и Петрову, не Андрею (см. esimchat.js)
    const kate = support.kateMode();
    opts.sendMail({ to: kate ? support.supportTo() : "director@visa-sc.ru", subject, text })
      .then((r) => { if (kate && r && r.ok !== false) support.tellKate({ subject, text }); })
      .catch((x) => console.error("esim план, письмо:", x.message));
  }

  // ── Возврат eSIM Access на баланс: замечаем сами (08.10.2026) ──────────────
  // Установленный профиль они возвращают только по письму в поддержку, и признака
  // «вернули» у заказа нет. Поэтому при запросе запоминаем баланс, а дальше
  // сравниваем: баланс − наши закупки после этого + мгновенные отмены. Если
  // сверху появилась сумма пакета — деньги пришли, пишем Андрею. Пополнение
  // счёта (намного больше пакета) возвратом не считаем: просто сдвигаем точку.
  async function eaRefundWatch() {
    const all = readJson(ORDERS_FILE, []);
    const wait = all.filter((o) => o.supplierRefund && o.supplierRefund.state === "Asked" && o.supplierRefund.eaBal != null &&
      /^EA-/.test(String(o.mmOrderId || "")) && Date.now() - o.supplierRefund.asked < 30 * 864e5);
    if (!wait.length) return;
    let cur;
    try { cur = (await esimaccess.getBalance()).balanceUsd; } catch (_) { return; }
    let changed = false;
    for (const o of wait) {
      const r = o.supplierRefund, cost = Number(o.costUsd || 0);
      if (!cost) continue;
      const spent = all.filter((x) => /^EA-/.test(String(x.mmOrderId || "")) && x.paidAt && x.paidAt > r.eaBalTs && x.id !== o.id)
        .reduce((a, x) => a + Number(x.costUsd || 0), 0);
      const back = all.filter((x) => x !== o && x.supplierRefund && x.supplierRefund.state === "Refunded" &&
        x.supplierRefund.asked > r.eaBalTs && /^EA-/.test(String(x.mmOrderId || ""))).reduce((a, x) => a + Number(x.costUsd || 0), 0);
      const diff = cur - (r.eaBal - spent + back);
      // eSIM Access возвращает свою цену, а в заказе закупка бывает выше (13.10.2026: вернули
      // $5,23 при закупке $5,88) — поэтому порог мягкий
      if (diff >= cost * 0.8 && diff <= cost * 1.5 + 0.5) {
        r.state = "Refunded"; r.refundedAt = Date.now(); r.refundedUsd = Math.round(diff * 100) / 100; changed = true;
        planMail("VOYO eSIM: поставщик вернул деньги за пакет на баланс",
          "eSIM Access вернул $" + cost.toFixed(2) + " за пакет " + o.mmOrderId + " (" + (o.label || "") + ") на наш баланс.\n" +
          "Клиент: " + (o.phone || o.email || (o.tgChatId ? "телеграм " + o.tgChatId : "—")) + ". eSIM аннулирована" +
          (r.annulledAt ? "" : " (отзыв отправлен)") + ".\nБаланс eSIM Access сейчас: $" + cur.toFixed(2) + "." +
          (o.clientAsked ? "\n\nКлиент просил вернуть деньги (" + o.clientAsked + "): возврат от поставщика пришёл, можно возвращать клиенту " +
            (o.payTotalRub || o.priceRub) + " ₽ (платёж Т-Банка " + (o.paymentId || "—") + ")." : ""));
        // 09.12.2026: возврат по просьбе клиента — Кате всегда, и после 10.12, когда письма поддержки снова идут Андрею
        if (o.clientAsked && !o.cardRefund && !support.kateMode() && opts && opts.sendMail) {
          const t = "Катя, от Андрея.\n\neSIM Access вернул деньги за " + o.mmOrderId + " (" + (o.label || "") + "), клиент " + (o.email || o.phone || "—") +
            ".\nМожно возвращать клиенту " + (o.payTotalRub || o.priceRub) + " ₽ (платёж Т-Банка " + (o.paymentId || "—") + ").";
          opts.sendMail({ to: "ekaterina.z@visa-sc.ru", subject: "VOYO eSIM: возврат от поставщика пришёл, можно возвращать клиенту", text: t }).catch(() => {});
          try { support.tellKate({ subject: "VOYO eSIM: возврат от поставщика пришёл", text: t }); } catch (_) {}
        }
        console.log("esim: eSIM Access вернул $" + cost + " за " + o.mmOrderId);
      } else if (diff > cost * 1.5 + 0.5) {
        r.eaBal = cur; r.eaBalTs = Date.now(); changed = true;   // похоже на пополнение счёта
      }
    }
    if (changed) {
      // тоже только свои поля поверх свежей копии (см. annulWatch)
      const fresh = readJson(ORDERS_FILE, []);
      const MINE = ["state", "refundedAt", "refundedUsd", "eaBal", "eaBalTs"];
      wait.forEach((o) => { const x = fresh.find((y) => y.id === o.id); if (!x || !x.supplierRefund) return;
        MINE.forEach((k) => { if (o.supplierRefund[k] != null) x.supplierRefund[k] = o.supplierRefund[k]; }); });
      writeJson(ORDERS_FILE, fresh);
    }
  }
  setInterval(() => { eaRefundWatch().catch((x) => console.error("esim сторож возврата EA:", x.message)); }, 30 * 60 * 1000);

  // ── Возврат клиенту на карту одной кнопкой (16.12.2026) ───────────────────────────────────────
  // Робот поддержки сам решает, что деньги вернуть можно (пакет не тронут, у поставщика аннулирован), но
  // деньги с расчётного счёта сам не двигает: Кате приходит письмо с кнопкой, она жмёт — сервер делает
  // частичный или полный возврат через Т-Банк (метод Cancel) с чеком возврата и пишет клиенту.
  // Письмо уходит, только когда поставщик уже вернул деньги нам (правило Андрея 01.12.2026).
  const REFUND_TO = () => process.env.ESIM_REFUND_TO || "ekaterina.z@visa-sc.ru";
  const refundSecret = () => crypto.createHash("sha256").update("cardrefund:" + (process.env.ESIM_SUP_KEYS || "") + ":" + ADMIN_CODE).digest();
  const refundTok = (o) => crypto.createHmac("sha256", refundSecret()).update(o.id + ":" + o.cardRefund.rub + ":" + o.cardRefund.askedAt).digest("hex").slice(0, 24);
  const refundLink = (o) => BASE_URL + "/esim/refund/" + o.id + "." + refundTok(o);
  function refundByTok(t) {
    const m = /^([0-9a-f]{12}(?:-\d+)?)\.([0-9a-f]{24})$/.exec(String(t || ""));
    if (!m) return null;
    const o = readJson(ORDERS_FILE, []).find((x) => x.id === m[1]);
    if (!o || !o.cardRefund) return null;
    const a = Buffer.from(refundTok(o)), b = Buffer.from(m[2]);
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? o : null;
  }
  function patchOrder(id, fn) {
    const all = readJson(ORDERS_FILE, []), o = all.find((x) => x.id === id);
    if (!o) return null;
    fn(o); writeJson(ORDERS_FILE, all); return o;
  }
  // заявка от робота (или Кати, Андрея): POST /esim/api/sup/card-refund {order, reason, chat?, case?}
  app.post("/esim/api/sup/card-refund", express.json({ limit: "8kb" }), (req, res) => {
    const who = supGate(req, res); if (!who) return;
    if (["agent", "kate", "admin"].indexOf(who) < 0) return res.status(403).json({ success: false, message: "заявку на возврат на карту оформляют робот поддержки, Катя или Андрей" });
    const b = req.body || {};
    const o = readJson(ORDERS_FILE, []).find((x) => x.status === "done" && [x.id, x.mmOrderId].indexOf(String(b.order || "")) >= 0);
    if (!o) return res.status(404).json({ success: false, message: "оплаченный заказ не найден" });
    if (o.giftFor || !(Number(o.priceRub || 0) > 0)) return res.json({ success: false, message: "покупка была бесплатной (замена, промокод, баланс): на карту возвращать нечего" });
    if (!o.paymentId) return res.json({ success: false, message: "у заказа нет платежа Т-Банка" });
    if (o.cardRefund) return res.json({ success: false, message: "заявка по этой покупке уже есть", cardRefund: o.cardRefund });
    if (supClientRefund(o) > 0) return res.json({ success: false, message: "по этой покупке клиенту уже возвращали деньги" });
    if (!o.annulledAt) return res.json({ success: false, message: "сначала аннулировать eSIM у поставщика (annul), потом заявка" });
    // 16.12.2026: проверка на прогоне показала — робот вернул бы деньги по собственной инициативе за покупки, которые
    // сотрудники отменили по своим причинам («покупка Андрея, лишняя»). Робот возвращает только по просьбе клиента:
    // annul с clientAsked или кнопка «вернуть деньги» на странице обращения. Служебные и тестовые покупки — никогда.
    if (who === "agent") {
      if (isTestOrder(o)) return res.json({ success: false, message: "служебная или тестовая покупка: робот деньги по ней не возвращает" });
      const pressed = readJson(HELP_FILE, []).some((h) => h && h.refundOrder === o.id);
      if (!o.clientAsked && !pressed) return res.json({ success: false, message: "по этой покупке клиент деньги не просил: её аннулировали по другой причине (" +
        String(o.annulResult || "").slice(0, 120) + "). Возврат роботом — только за покупку, по которой человек сам попросил деньги (annul с clientAsked)." });
    }
    if (/использован|пользовались/.test(String(o.annulResult || ""))) return res.json({ success: false, message: "пакетом пользовались — поставщик деньги не вернёт, на карту не возвращаем" });
    const rub = Number(o.priceRub);
    const rec = patchOrder(o.id, (x) => { x.cardRefund = { askedAt: Date.now(), by: SUP_NAME[who] || who, rub,
      reason: String(b.reason || "").slice(0, 300), chat: String(b.chat || "").slice(0, 20) || null, case: String(b.case || "").slice(0, 20) || null }; });
    cardRefundWatch().catch(() => {});
    const ready = rec.supplierRefund && rec.supplierRefund.state === "Refunded";
    res.json({ success: true, rub, supplierRefunded: !!ready,
      next: rub > autoMax() || !autoRefundOn() ? "сумма выше лимита автовозврата: Кате придёт кнопка возврата " + rub + " ₽, клиенту напиши, что возврат оформлен" :
        ready ? "возврат " + rub + " ₽ на карту выполняется автоматически, клиенту придёт письмо" : "вернём " + rub + " ₽ на карту автоматически, как только поставщик вернёт деньги нам (проверка каждые 10 минут)" });
  });
  // 16.12.2026 (Андрей: «ты должен сам это делать, когда уместно»): возврат делает сервер сам, как только поставщик
  // вернул деньги нам. Лимиты: ESIM_AUTO_REFUND_MAX_RUB на покупку (5000), ESIM_AUTO_REFUND_DAY_RUB в сутки (20000).
  // Выше лимита, банк отказал или ESIM_AUTO_REFUND=0 — Кате письмо с кнопкой, как запасной путь.
  const autoRefundOn = () => process.env.ESIM_AUTO_REFUND !== "0";
  const autoMax = () => Number(process.env.ESIM_AUTO_REFUND_MAX_RUB || 5000);
  const autoDay = () => Number(process.env.ESIM_AUTO_REFUND_DAY_RUB || 20000);
  function autoRefundedToday() {
    const d = mskDay(Date.now());
    return readJson(ORDERS_FILE, []).filter((o) => o.cardRefund && o.cardRefund.doneAt && o.cardRefund.doneBy === "автоматически" && mskDay(o.cardRefund.doneAt) === d)
      .reduce((a, o) => a + Number(o.cardRefund.rub || 0), 0);
  }
  let _crwBusy = false, _crwAgain = false;
  async function cardRefundWatch() {
    if (_crwBusy) { _crwAgain = true; return; } _crwBusy = true;
    try {
      const wait = readJson(ORDERS_FILE, []).filter((o) => o.cardRefund && !o.cardRefund.sentAt && !o.cardRefund.doneAt &&
        o.supplierRefund && o.supplierRefund.state === "Refunded");
      for (const o of wait) {
        const r = o.cardRefund;
        let why = "";
        if (!autoRefundOn()) why = "автовозврат выключен (ESIM_AUTO_REFUND=0)";
        else if (isTestOrder(o)) why = "служебная или тестовая покупка: автоматически не возвращаем";
        else if (r.rub > autoMax()) why = "сумма " + r.rub + " ₽ выше лимита автовозврата " + autoMax() + " ₽";
        else if (autoRefundedToday() + r.rub > autoDay()) why = "дневной лимит автовозвратов " + autoDay() + " ₽ исчерпан";
        else if (r.startedAt && !r.bankError) why = "прошлая попытка возврата оборвалась, проверьте в кабинете Т-Банка, не прошёл ли он";
        else if (r.autoTries >= 2) why = "банк дважды отказал: " + (r.bankError || "");
        if (!why) {
          patchOrder(o.id, (x) => { x.cardRefund.autoTries = (x.cardRefund.autoTries || 0) + 1; });
          const out = await doCardRefund(o.id, "автоматически");
          if (out.ok) continue;
          if ((r.autoTries || 0) + 1 < 2 && /банк отказал/.test(out.message || "")) continue;   // одна повторная попытка через 10 минут
          why = out.message || "ошибка";
        }
        const text = "Катя, вернуть клиенту " + r.rub + " ₽ на карту.\n\n" +
          "Пакет: " + (o.label || "—") + "\nКлиент: " + (o.email || o.phone || (o.tgChatId ? "Telegram " + o.tgChatId : "—")) +
          "\nПричина: " + (r.reason || "—") + "\nПоставщик уже вернул нам деньги, eSIM отключена.\n" +
          "Сам робот не вернул: " + why + ".\n\n" +
          "Вернуть одной кнопкой (Т-Банк с чеком, клиенту придёт письмо):\n" + refundLink(o);
        if (!(opts && opts.sendMail)) return;
        const sent = await opts.sendMail({ to: REFUND_TO(), subject: "VOYO eSIM: вернуть клиенту " + r.rub + " ₽ (одна кнопка)", text, noHold: true }).catch(() => ({ ok: false }));
        if (sent && sent.ok !== false) patchOrder(o.id, (x) => { x.cardRefund.sentAt = Date.now(); x.cardRefund.manualWhy = why; });
      }
    } finally {
      _crwBusy = false;
      if (_crwAgain) { _crwAgain = false; setTimeout(() => { cardRefundWatch().catch((e) => console.error("esim возврат на карту:", e.message)); }, 1000); }
    }
  }
  setInterval(() => { cardRefundWatch().catch((e) => console.error("esim возврат на карту:", e.message)); }, 10 * 60 * 1000);

  const refundPage = (title, body) => "<!doctype html><html lang=ru><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>" +
    "<title>" + esc(title) + "</title><style>body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:520px;margin:40px auto;padding:0 18px;color:#111}" +
    ".card{border:1px solid #e5e5ea;border-radius:16px;padding:18px 20px}.row{display:flex;justify-content:space-between;gap:12px;padding:6px 0;border-bottom:1px solid #f2f2f7}" +
    ".row:last-child{border:0}.k{color:#6e6e73}button{margin-top:18px;width:100%;padding:14px;border:0;border-radius:12px;background:#0a84ff;color:#fff;font-size:17px;font-weight:600}" +
    "button[disabled]{background:#c7c7cc}.ok{color:#1f9d55;font-weight:600}.err{color:#d70015;font-weight:600}</style>" + body + "</html>";
  app.get("/esim/refund/:t", (req, res) => {
    res.set("Cache-Control", "no-store"); res.set("X-Robots-Tag", "noindex");
    const o = refundByTok(req.params.t);
    if (!o) return res.status(404).send(refundPage("Не найдено", "<h2>Ссылка не действует</h2>"));
    const r = o.cardRefund;
    const rows = [["Сумма", r.rub + " ₽"], ["Пакет", o.label || "—"], ["Клиент", o.email || o.phone || "—"], ["Платёж Т-Банка", o.paymentId || "—"],
      ["Причина", r.reason || "—"], ["Возврат от поставщика", o.supplierRefund && o.supplierRefund.state === "Refunded" ? "пришёл" : "ещё нет"]];
    const done = r.doneAt ? "<p class=ok>Деньги возвращены " + new Date(r.doneAt + 3 * 3600e3).toISOString().slice(0, 16).replace("T", " ") + " МСК.</p>" : "";
    res.send(refundPage("Возврат " + r.rub + " ₽", "<h2>Вернуть клиенту " + r.rub + " ₽</h2><div class=card>" +
      rows.map((x) => "<div class=row><span class=k>" + esc(x[0]) + "</span><span>" + esc(x[1]) + "</span></div>").join("") + "</div>" + done +
      (r.doneAt ? "" : "<button id=b>Вернуть " + r.rub + " ₽ на карту</button><p id=m></p><script>document.getElementById('b').onclick=async function(){" +
        "if(!confirm('Вернуть " + r.rub + " ₽ клиенту на карту?'))return;this.disabled=true;var m=document.getElementById('m');m.textContent='Возвращаем…';" +
        "try{var x=await fetch('/esim/api/refund/" + esc(req.params.t) + "',{method:'POST'});var j=await x.json();" +
        "m.className=j.success?'ok':'err';m.textContent=j.success?'Готово: деньги возвращены, клиенту ушло письмо.':('Не вышло: '+(j.message||'ошибка'));if(!j.success)this.disabled=false;}" +
        "catch(e){m.className='err';m.textContent='Нет связи, попробуйте ещё раз';this.disabled=false}}</script>")));
  });
  const _refundBusy = new Set();
  // Сам возврат: все проверки здесь, в коде. Вызывают сторож (автоматически) и кнопка из письма (запасной путь).
  async function doCardRefund(id, how) {
    const o = readJson(ORDERS_FILE, []).find((x) => x.id === id);
    if (!o || !o.cardRefund) return { ok: false, message: "заявки нет" };
    const r = o.cardRefund;
    if (r.doneAt) return { ok: true, already: true };
    if (_refundBusy.has(o.id)) return { ok: false, message: "уже выполняется" };
    if (o.giftFor || !(Number(o.priceRub) > 0) || r.rub > Number(o.priceRub)) return { ok: false, message: "сумма больше цены eSIM или покупка бесплатная" };
    if (!(o.supplierRefund && o.supplierRefund.state === "Refunded")) return { ok: false, message: "поставщик ещё не вернул деньги" };
    if (/использован|пользовались/.test(String(o.annulResult || ""))) return { ok: false, message: "пакетом пользовались" };
    // живой расход у поставщика прямо перед возвратом: пользовались (10 МБ и больше) — на карту не возвращаем
    try {
      const u = await providerFor(o.mmOrderId).getUsage(o.mmOrderId);
      const usedMb = ((u && u.packages) || []).reduce((a, x) => a + (x.usedMb || 0), 0);
      if (usedMb >= 10) return { ok: false, message: "пакетом пользовались (" + Math.round(usedMb) + " МБ)" };
    } catch (_) {}   // отменённый у поставщика заказ может не отдавать расход — тогда верим отметке «поставщик вернул»
    if (supClientRefund(o) > 0) return { ok: false, message: "по этой покупке деньги уже возвращали (журнал возвратов)" };
    if (!o.paymentId) return { ok: false, message: "нет платежа Т-Банка" };
    _refundBusy.add(o.id);
    try {
      const st = await tbank.getState(o.paymentId, o.terminal).catch(() => null);
      const status = String((st && st.Status) || "");
      const left = st && st.Amount != null ? Number(st.Amount) / 100 : null;
      if (["CONFIRMED", "PARTIAL_REFUNDED"].indexOf(status) < 0) return { ok: false, message: "платёж в банке в статусе " + (status || "неизвестно") };
      if (left != null && left + 0.01 < r.rub) return { ok: false, message: "на платеже осталось " + left + " ₽, меньше суммы возврата" };
      patchOrder(o.id, (x) => { x.cardRefund.startedAt = Date.now(); });
      const out = await tbank.cancel({ paymentId: o.paymentId, terminalKey: o.terminal, amountRub: r.rub, itemName: o.label || "eSIM", email: o.email || null, phone: o.phone || null });
      if (!out.ok) { console.error("esim возврат на карту " + o.id + ":", out.message); patchOrder(o.id, (x) => { x.cardRefund.bankError = String(out.message || "").slice(0, 200); }); return { ok: false, message: "банк отказал: " + out.message }; }
      patchOrder(o.id, (x) => { x.cardRefund.doneAt = Date.now(); x.cardRefund.doneBy = how; x.cardRefund.bankStatus = out.status || null; });
      const prev = refundsLoad().find((x) => x.id === "bank:" + o.paymentId);
      refundPut({ id: "bank:" + o.paymentId, kind: "card", rub: (prev ? Number(prev.rub || 0) : 0) + r.rub, paymentId: o.paymentId, orderIds: [o.id],
        ts: Date.now(), phone: o.phone || null, email: o.email || null, custKey: o.custKey || null, tgChatId: o.tgChatId || null, label: o.label || "",
        note: "возврат по решению робота поддержки (" + how + ")" });
      console.log("esim: возврат на карту " + r.rub + " ₽ по " + o.id + " — " + how);
      const msg = "Здравствуйте! Вернули " + r.rub + " ₽ за eSIM «" + String(o.label || "").replace(/ · .*/, "") + "» на карту, с которой вы платили. " +
        "Деньги обычно приходят за 1–5 рабочих дней, срок зависит от вашего банка.\n\nVOYO mobile";
      if (r.chat && support.findChat(r.chat)) support.operatorMessage(r.chat, msg.replace(/\n\nVOYO mobile$/, ""), AGENT_NAME);
      else if (o.tgChatId && opts && opts.notifyTelegram) opts.notifyTelegram({ chatId: o.tgChatId, kind: "support", text: msg }).catch(() => {});
      if (r.case) { const all = readJson(HELP_FILE, []), h = all.find((x) => x.id === r.case); if (h) { h.note = msg.replace(/\n\nVOYO mobile$/, ""); h.answered = Date.now(); h.noteBy = AGENT_NAME; writeJson(HELP_FILE, all); } }
      if (o.email && opts && opts.sendMail) opts.sendMail({ to: o.email, subject: "VOYO mobile: деньги возвращены", text: msg }).catch(() => {});
      agent.note("card-refund", "Возврат на карту " + r.rub + " ₽ (" + how + ")", o.id + " " + (o.email || o.phone || ""));
      return { ok: true };
    } catch (e) { return { ok: false, message: e.message }; }
    finally { _refundBusy.delete(o.id); }
  }
  app.post("/esim/api/refund/:t", async (req, res) => {
    const o = refundByTok(req.params.t);
    if (!o) return res.status(404).json({ success: false, message: "ссылка не действует" });
    const r = await doCardRefund(o.id, "кнопка из письма");
    res.json(r.ok ? { success: true, already: !!r.already } : { success: false, message: r.message });
  });

  // ── Робот поддержки: сторож замен, сводка по понедельникам, плитка в панели (16.12.2026) ──
  agent.init({ sendMail: opts && opts.sendMail });
  setInterval(() => { agent.tick().catch((e) => console.error("esim агент сторож:", e.message)); }, 30 * 60 * 1000);
  const AGENT_REPORT_FILE = path.join(DIR, "agent-report.json");
  async function agentWeekly(force, send) {
    const msk = new Date(Date.now() + 3 * 3600e3);
    const wk = msk.toISOString().slice(0, 10);
    const st = readJson(AGENT_REPORT_FILE, {});
    if (!force && (msk.getUTCDay() !== 1 || msk.getUTCHours() !== 8 || msk.getUTCMinutes() < 30 || st.last === wk)) return null;
    const to = Date.now(), from = to - 7 * 864e5;
    const s = agent.stats(from, to);
    const L = agent.readLog().filter((e) => e.ts >= from && (e.kind === "chat" || e.kind === "case"));
    const cases = L.map((e) => "• " + new Date(e.ts + 3 * 3600e3).toISOString().slice(5, 10).split("-").reverse().join(".") + " " +
      (e.summary || "").replace(/\s+/g, " ").slice(0, 160) + (e.ok ? "" : " (не справился: " + (e.error || "без ответа") + ")")).slice(-40);
    // находки и точки роста: по журналу недели одним запросом к модели
    let ideas = "";
    try { ideas = await agent.weeklyIdeas(L); } catch (e) { ideas = ""; }
    const text = "Поддержка eSIM за неделю (робот).\n\n" +
      "Дел: " + s.cases + ", решено сам: " + s.solved + ", людям: " + s.escalated + ".\n" +
      "Замен: " + s.replacements + " ($" + s.replaceUsd + "), аннулировано: " + s.annulled + ", возвратов на карту: " + s.cardRefunds + " (" + s.cardRefundRub + " ₽).\n" +
      "Расход на модель: $" + s.tokensUsd + ".\n" +
      (ideas ? "\nЧто нашёл и что предлагаю:\n" + ideas + "\n" : "") +
      (cases.length ? "\nДела:\n" + cases.join("\n") : "\nДел за неделю не было.");
    if (!force) { st.last = wk; writeJson(AGENT_REPORT_FILE, st); }
    if (opts && opts.sendMail && (!force || send)) await opts.sendMail({ to: "director@visa-sc.ru", subject: "eSIM поддержка: неделя (" + s.cases + " дел, $" + s.tokensUsd + ")", text, noHold: true }).catch(() => {});
    return text;
  }
  setInterval(() => { agentWeekly(false).catch((e) => console.error("esim агент сводка:", e.message)); }, 5 * 60 * 1000);
  // плитка в панели и ручная сводка (adm): /esim/api/agent/stats?days=30, /esim/api/agent/weekly?send=1
  app.get("/esim/api/agent/stats", (req, res) => {
    if (!isAdm(req) && !supWho(req)) return res.status(403).json({ success: false });
    const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
    const now = Date.now(), day0 = Date.parse(new Date(now + 3 * 3600e3).toISOString().slice(0, 10) + "T00:00:00+03:00");
    const month0 = Date.parse(new Date(now + 3 * 3600e3).toISOString().slice(0, 7) + "-01T00:00:00+03:00");
    const ords = readJson(ORDERS_FILE, []);
    const waitCard = ords.filter((o) => o.cardRefund && !o.cardRefund.doneAt).map((o) => ({ order: o.id, rub: o.cardRefund.rub, sentToKate: !!o.cardRefund.sentAt }));
    res.json({ success: true, on: agent.on(), shadow: agent.shadow(), today: agent.stats(day0, now), month: agent.stats(month0, now),
      period: agent.stats(now - days * 864e5, now), days, waitCard,
      recent: agent.readLog().filter((e) => e.kind === "chat" || e.kind === "case").slice(-15).reverse()
        .map((e) => ({ ts: e.ts, kind: e.kind, id: e.id, ok: e.ok, usd: e.usd, summary: String(e.summary || "").slice(0, 200), actions: (e.actions || []).map((a) => a.what) })) });
  });
  app.get("/esim/api/agent/weekly", async (req, res) => {
    if (!isAdm(req)) return res.status(403).json({ success: false });
    const text = await agentWeekly(true, String(req.query.send || "") === "1").catch((e) => "ошибка: " + e.message);
    res.type("text/plain; charset=utf-8").send(text || "");
  });

  // Тестовый код отработал (прошло окно с первого ввода): отменяем у поставщика все eSIM,
  // купленные по нему, код выключаем, Андрею — письмо, какие оплаты вернуть в Т-Банке.
  async function testCodeWatch() {
    const all = loadPromos();
    for (const [code, p] of Object.entries(all)) for (const ch of ["site", "tg"]) {
      const f = TEST_CH[ch];
      if (!p.testPct || !p.testWindowMin || !p[f.at] || p[f.done]) continue;
      if (Date.now() < p[f.at] + p.testWindowMin * 60000 + 5 * 60000) continue;   // +5 мин: вдруг оплата ещё проходит
      const orders = readJson(ORDERS_FILE, []).filter((o) => String(o.promoCode || "").toUpperCase() === code && o.status === "done" && o.paidAt && !!o.tgChatId === (ch === "tg"));
      const lines = [];
      let sum = 0;
      for (const o of orders) {
        const kids = readJson(ORDERS_FILE, []).filter((x) => x.groupOf === o.id && x.status === "done");
        const results = [];
        for (const x of [o].concat(kids)) {
          if (!x.mmOrderId) continue;
          const r = await refundFromSupplier(x, "test purchase for an instruction video, eSIM cancelled").catch((er) => "ошибка: " + er.message);
          if (/использован/.test(String(r)) && /^EA-/.test(x.mmOrderId)) await esimaccess.revoke(x.mmOrderId).catch(() => {});
          results.push(x.mmOrderId + ": " + r);
        }
        const rub = o.payTotalRub || o.priceRub || 0; sum += rub;
        lines.push("• " + (o.label || "") + " — " + rub + " ₽, платёж " + (o.paymentId || "—") + "\n  " + results.join("\n  "));
      }
      const fresh = loadPromos();
      // код выключаем целиком, когда отработали оба окна; пока одно не начато — там он ещё ждёт ввода
      if (fresh[code]) { fresh[code][f.done] = Date.now(); if (fresh[code].processedAt && fresh[code].processedAtTg) fresh[code].active = false; writeJson(PROMOS_FILE, fresh); }
      if (opts && opts.sendMail) await opts.sendMail({ to: "director@visa-sc.ru",
        subject: "VOYO eSIM: тестовый код " + code + " закрыт (" + f.name + ") — вернуть " + sum + " ₽ (" + orders.length + " опл.)",
        text: "Тестовый промокод " + code + " отработал своё окно (" + f.name + ") и там больше не действует.\n\n" +
          (orders.length ? "Покупки по коду (eSIM отменены у поставщика):\n" + lines.join("\n") +
            "\n\nВерните в Т-Банке эти оплаты, всего " + sum + " ₽." : "Покупок по коду не было, возвращать нечего.") }).catch(() => {});
      console.log("esim: тестовый код " + code + " закрыт (" + f.name + "), покупок " + orders.length);
    }
  }
  setInterval(() => { testCodeWatch().catch((x) => console.error("esim тестовый код:", x.message)); }, 10 * 60 * 1000);

  // Деньги клиенту вернули (на баланс или на карту) — его eSIM должна быть аннулирована
  // у поставщика, иначе платим дважды. Сторож проверяет статус у eSIM Access, повторяет
  // отзыв и пишет Андрею, если не выходит; и напоминает, если за неделю денег нам не вернули.
  const EA_DEAD_RE = /REVOK|CANCEL|DELETE|RELEASE|CLOSE/i;
  async function annulWatch() {
    const all = readJson(ORDERS_FILE, []);
    const list = all.filter((o) => o.supplierRefund && /^EA-/.test(String(o.mmOrderId || "")) &&
      Date.now() - (o.supplierRefund.asked || 0) < 45 * 864e5);
    let changed = false;
    for (const o of list) {
      const r = o.supplierRefund;
      if (!r.annulledAt) {
        const s = await esimaccess._esim(o.mmOrderId).catch(() => null);
        if (s && (EA_DEAD_RE.test(String(s.esimStatus || "")) || EA_DEAD_RE.test(String(s.smdpStatus || "")))) {
          r.annulledAt = Date.now(); changed = true;
          console.log("esim: eSIM " + o.mmOrderId + " аннулирована (" + s.esimStatus + "/" + s.smdpStatus + ")");
        } else if (s) {
          const ok = await esimaccess.revoke(o.mmOrderId).then(() => true).catch(() => false);
          r.revokeTries = (r.revokeTries || 0) + 1; changed = true;
          if (!ok && r.revokeTries >= 3 && !r.annulMailed) {
            r.annulMailed = Date.now();
            planMail("VOYO eSIM: не получается аннулировать eSIM " + o.mmOrderId,
              "Клиенту за эту eSIM вернули деньги, а отозвать её у eSIM Access не выходит уже " + r.revokeTries + " раза.\n" +
              "Статус у них: " + (s.esimStatus || "—") + " / " + (s.smdpStatus || "—") + ".\n" +
              "Пакет: " + (o.label || "—") + ", закупка $" + Number(o.costUsd || 0).toFixed(2) + ".\n" +
              "Нужно отозвать вручную в кабинете eSIM Access (Revoke) или написать им на support@esimaccess.com.");
          }
        }
      }
      if (r.state === "Asked" && !r.remindedAt && Date.now() - (r.asked || 0) > 7 * 864e5) {
        r.remindedAt = Date.now(); changed = true;
        planMail("VOYO eSIM: eSIM Access неделю не возвращает деньги за " + o.mmOrderId,
          "Неделю назад попросили вернуть $" + Number(o.costUsd || 0).toFixed(2) + " за пакет " + o.mmOrderId + " (" + (o.label || "") + "), " +
          "eSIM " + (r.annulledAt ? "аннулирована" : "ещё не аннулирована") + ". На балансе возврата не видно.\n" +
          "Стоит напомнить им на support@esimaccess.com (письмо с запросом ушло с копией на вашу почту).");
      }
      await new Promise((ok) => setTimeout(ok, 300));
    }
    if (changed) {
      // пишем поверх свежей копии и только свои поля: целиком supplierRefund из старой копии
      // затирал «Refunded», который тем временем ставил eaRefundWatch (02.11.2026, Армения)
      const fresh = readJson(ORDERS_FILE, []);
      const MINE = ["annulledAt", "revokeTries", "annulMailed", "remindedAt"];
      list.forEach((o) => { const x = fresh.find((y) => y.id === o.id); if (!x || !x.supplierRefund) return;
        MINE.forEach((k) => { if (o.supplierRefund[k] != null) x.supplierRefund[k] = o.supplierRefund[k]; }); });
      writeJson(ORDERS_FILE, fresh);
    }
  }
  setTimeout(() => { annulWatch().catch(() => {}); }, 5 * 60 * 1000);
  setInterval(() => { annulWatch().catch((x) => console.error("esim сторож аннулирования:", x.message)); }, 30 * 60 * 1000);

  async function chatAutoAnswer(chat) {
    if (chat && chat.id) typingOn(chat, 90000);
    try { await chatAutoAnswer0(chat); }
    finally { if (chat && chat.id && !_agentTimers.has(chat.id) && !(_typing.get(chat.id) > Date.now() + 100000)) typingOff(chat.id); }
  }
  async function chatAutoAnswer0(chat) {
    try {
      if (!chat || !chat.messages || !chat.messages.length) return;
      const last = chat.messages.filter((m) => m.from === "client").pop();
      if (!last) return;
      if (last.file) { callOperator(chat, last.file.img ? "клиент прислал скриншот в чат" : "клиент прислал файл в чат"); return; }
      // по человеку есть план оператора — действуем по нему
      if (await casePlanAnswer(chat, last).catch((e) => { console.error("esim план:", e.message); return false; })) return;
      if (THANKS_RE.test(last.text) && last.text.length < 60) return;   // человеку уже хорошо
      // робот второй линии уже ведёт этот разговор (отвечал за последние 3 дня) — продолжает он же, без первой линии
      const agentLast = (chat.messages || []).filter((m) => m.from === "operator" && m.by === AGENT_NAME).pop();
      if (agentLast && Date.now() - agentLast.ts < 3 * 864e5 && agentLive()) { callOperator(chat, "клиент отвечает роботу поддержки"); return; }
      // человек пишет снова после нашего разбора — значит разбор не помог,
      // включаем вторую линию: она чинит сама, а не зовёт оператора
      if (chat.autoDiag && last.ts > chat.autoDiag) {
        const did = await secondLine(chat).catch((e) => {
          console.error("esim вторая линия:", e.message); return false;
        });
        if (did && did.needHuman) { callOperator(chat, did.needHuman); return; }
        // вторая линия про поломку не помогла — возможно, это просто вопрос («можно через Сбер?»):
        // сначала даём ответить модели по знаниям о продукте, оператора зовём, только если она пас (12.10.2026)
        if (!did) {
          const ok = await doctorReply(chat, "человек пишет снова после разбора").catch(() => false);
          if (!ok) callOperator(chat, "первая линия дала разбор, вторая не нашла, чем помочь");
        }
        return;
      }
      if (chat.autoDiag && Date.now() - chat.autoDiag < 6 * 3600e3) return;   // один разбор на историю
      // Просили прислать почту или телефон покупки — человек прислал: ищем по ним (19.10.2026).
      // Контакт из чата не проверен, поэтому ссылку с QR в чат не даём — она уходит
      // письмом на почту покупки.
      let given = null;
      if (chat.askContactAt && !chat.autoDiag) {
        const em = (String(last.text).match(/[^\s,;:<>()]+@[^\s,;:<>()]+\.[a-z]{2,}/i) || [])[0];
        const ph = String(last.text).replace(/[^\d+]/g, "").replace(/^\+/, "");
        given = em ? normEmail(em) : (ph.length >= 10 && ph.length <= 13 ? ph : null);
      }
      // Вопрос не про поломку («а физическая симка есть?», «какой телефон нужен?»):
      // на такие отвечает та же первая линия, оператора зовём, только если она пас.
      if (!given && !TROUBLE_RE.test(last.text)) {
        const ok = await doctorReply(chat, "вопрос о продукте").catch(() => false);
        if (!ok) callOperator(chat, "вопрос не про неполадку с eSIM, нужен живой ответ");
        return;
      }
      let o = given ? ((await ordersByContact(given, null, null))[0] || null) : await chatOrder(chat);
      if (!o && !chat.askContactAt) {
        // покупку не нашли: прежде чем звать человека, спрашиваем, на какой контакт покупали
        // (часто покупают на сайте, а пишут из бота или с другой почты) — 19.10.2026
        support.botMessage(chat.id, "Чтобы проверить вашу eSIM, пришлите одним сообщением почту или телефон, которые указывали при покупке.", "askContactAt");
        return;
      }
      if (o && given) {
        // контакт не проверен: ссылку на eSIM отправляем на почту покупки, а не в чат
        if (o.email && opts && opts.sendMail) {
          opts.sendMail({ to: o.email, subject: "Ваша eSIM: ссылка на страницу с QR-кодом",
            text: "Здравствуйте! Вы написали в поддержку VOYO mobile. Ваша eSIM «" + (o.label || "") + "» и QR-код для установки — на этой странице:\n" + o.myUrl + "\n\nVOYO mobile" }).catch(() => {});
        }
        o = Object.assign({}, o, { myUrl: o.email ? "(ссылку только что отправили на почту, указанную при покупке)" : "(ссылка в письме, которое пришло после покупки)" });
      }
      if (!o) {
        // покупок у нас нет: отвечаем по сути вопроса, а не отпиской
        const ok = await doctorReply(chat, "покупок у человека не нашли").catch(() => false);
        if (!ok) callOperator(chat, "не нашли его покупок: ни по странице, ни по контакту");
        return;
      }
      let u = null;
      try { u = await providerFor(o.mmOrderId).getUsage(o.mmOrderId); } catch (_) {}
      if (!u) {
        callOperator(chat, "поставщик не ответил про его пакет, разобрать не смогли");
        return;
      }
      const all0 = (u.packages || []).filter((p) => !p.expired);
      // Начатые пакеты отдельно от неначатых продлений: иначе «осталось 3 ГБ»
      // складывается из чужой страны, которую телефон тут не поймает.
      const started = all0.filter((x) => x.activatedAt);
      const packs = started.length ? started : all0;
      const all = u.packages || [];
      const total = packs.reduce((a, x) => a + (x.totalMb || 0), 0);
      const left = packs.reduce((a, x) => a + (x.remainingMb || 0), 0);
      const active = packs.some((x) => x.activatedAt);
      const idleTops = started.length ? all0.filter((x) => !x.activatedAt) : [];
      const head = "Посмотрели ваш пакет «" + (o.label || "eSIM") + "».\n\n";
      let text = "";
      if (u.suspended) {
        text = head + "Пакет приостановлен на стороне оператора. Это чиним мы, а не вы: уже разбираемся и ответим здесь же.";
      } else if (!packs.length && all.length) {
        text = head + "Срок пакета истёк. Чтобы интернет заработал, нужен новый пакет или продление — они на вашей странице: " + o.myUrl;
      } else if (total && left / total < 0.02) {
        text = head + "Трафик израсходован полностью, поэтому интернет и пропал. Продлить можно на вашей странице в один тап: " + o.myUrl +
          (idleTops.length ? "\n\nЕсть ещё не начатое продление «" + (idleTops[0].name || "") + "». Если оно на другую страну, " +
            "в вашей поездке оно не заработает: напишите сюда, разберёмся." : "");
      } else if (u.deleted) {
        text = head + "С пакетом всё в порядке: осталось " + GB(left) + " ГБ" +
          (all[0] && all[0].expiresAt ? ", срок до " + String(all[0].expiresAt).slice(8, 10) + "." + String(all[0].expiresAt).slice(5, 7) : "") +
          ". Но eSIM сейчас удалена с телефона, поэтому интернета нет.\n\n" +
          "Её можно поставить заново по тому же QR-коду на этом же телефоне, ничего покупать не нужно:\n" +
          "1. Откройте страницу eSIM и установите по кнопке или QR (нужен Wi-Fi): " + o.myUrl + "\n" +
          "2. Включите для этой линии «Роуминг данных» и выберите её для мобильного интернета. iPhone: Настройки → Сотовая связь. Android: Настройки → Подключения → Диспетчер SIM-карт.\n" +
          "3. Включите режим полёта на 15 секунд и выключите.\n\n" +
          "На другой телефон её поставить нельзя: только на тот, где она стояла. Напишите, что получилось.";
      } else if (!active) {
        text = head + "Профиль ещё не установлен на телефон — по данным оператора пакет не активирован.\n" +
          "Установите его по QR со своей страницы (нужен Wi-Fi): " + o.myUrl + "\n" +
          "iPhone: Настройки → Сотовая связь → Добавить eSIM → Использовать QR-код. Android: Настройки → Подключения → SIM-карты → Добавить eSIM.\n" +
          "Перенести eSIM на другой телефон потом нельзя: ставьте её сразу на тот, с которым поедете.\n" +
          "После установки включите для этой линии «Роуминг данных».";
      } else {
        text = head + "С пакетом всё в порядке: он активен, осталось " + GB(left) + " ГБ" +
          (all[0] && all[0].expiresAt ? ", срок до " + String(all[0].expiresAt).slice(8, 10) + "." + String(all[0].expiresAt).slice(5, 7) : "") +
          ". Значит, дело не в пакете, а в том, как телефон видит сеть. По порядку:\n\n" + stepsNoNet(o) +
          "\n\nНапишите, что получилось — если не поможет, подключим оператора.";
      }
      support.botMessage(chat.id, text, "autoDiag");
      console.log("esim support: первая линия ответила в чат", chat.id);
      // приостановленный пакет чинится только руками — тут человек нужен
      if (u.suspended) callOperator(chat, "пакет приостановлен у поставщика, нужно чинить руками");
    } catch (e) {
      console.error("esim support диагностика:", e.message);
      try { callOperator(chat, "разбор сорвался с ошибкой: " + e.message); } catch (_) {}
    }
  }

  app.post("/esim/api/chat/send", express.json({ limit: "64kb" }), (req, res) => {
    try {
      const b = req.body || {};
      const owner = readSession(req) || "";
      const chat = support.clientMessage({
        id: String(b.cid || "").replace(/[^a-f0-9]/gi, "").slice(0, 12) || support.newChatId(),
        text: b.text, page: b.page, contact: b.contact || owner || undefined, vid: b.vid, owner: owner || undefined,
        brand: b.brand === "vsc" ? "vsc" : undefined, host: req.hostname,
        ua: req.headers["user-agent"], ip: String(req.headers["x-forwarded-for"] || "").split(",")[0].trim(),
      });
      if (!chat) return res.status(400).json({ success: false });
      // в рабочее окно письмо уходит сразу, вне окна — ждёт своей очереди
      support.flushQueue(opts && opts.sendMail).catch(() => {});
      chatAutoAnswer(chat).catch(() => {});             // первая линия отвечает сама
      res.json({ success: true, cid: chat.id, messages: chat.messages.slice(-80), rated: !!chat.rate, typing: isTyping(chat.id) });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });
  // Обращение из телеграм-бота: тот же чат, но с привязкой к чату бота,
// чтобы ответ оператора ушёл человеку прямо в телеграм (22.09.2026).
  app.post("/esim/api/tg/support", express.json({ limit: "64kb" }), (req, res) => {
    const b = req.body || {};
    const secret = crypto.createHash("sha256").update("tg:" + (process.env.ESIM_TG_TOKEN || "")).digest("hex").slice(0, 24);
    if (!process.env.ESIM_TG_TOKEN || String(req.headers["x-tg-secret"] || "") !== secret) return res.status(403).json({ success: false });
    const tgChatId = String(b.tgChatId || "").replace(/\D/g, "").slice(0, 20);
    if (!tgChatId) return res.status(400).json({ success: false });
    const chats = support.loadChats();
    const mine = chats.find((c) => String(c.tgChatId || "") === tgChatId);
    const chat = support.clientMessage({
      id: mine ? mine.id : support.newChatId(), text: b.text, page: "телеграм-бот",
      contact: b.email || b.phone || ("телеграм " + tgChatId), tgChatId,
    });
    if (!chat) return res.status(400).json({ success: false });
    support.flushQueue(opts && opts.sendMail).catch(() => {});
    chatAutoAnswer(chat).catch(() => {});
    res.json({ success: true, cid: chat.id });
  });

  // человек открыл чат — заодно заглядываем в почту, чтобы ответ появился сразу
  let _lastPeek = 0;
  // ── Файл в чат поддержки (16.12.2026, Андрей: «добавь возможность прикрепить файл, скрин») ──
  // Картинки браузер сжимает сам до ~1600 px, PDF до 5 МБ. Лежат в .esim/chatfiles, открываются
  // только по подписанной ссылке. Не чаще 20 файлов в час с одного адреса.
  const CHATFILE_DIR = path.join(DIR, "chatfiles");
  const chatFileKey = (name) => crypto.createHmac("sha256", LINK_SECRET).update("cf:" + name).digest("hex").slice(0, 16);
  const _cfHits = new Map();
  app.post("/esim/api/chat/file", express.json({ limit: "9mb" }), (req, res) => {
    try {
      const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "?";
      const now = Date.now(), h = (_cfHits.get(ip) || []).filter((t) => now - t < 3600e3);
      if (h.length >= 20) return res.status(429).json({ success: false, message: "Слишком много файлов, попробуйте позже." });
      const b = req.body || {};
      const m = /^data:(image\/(png|jpe?g|webp|gif|heic)|application\/pdf);base64,([A-Za-z0-9+/=]+)$/i.exec(String(b.data || ""));
      if (!m) return res.status(400).json({ success: false, message: "Можно картинку или PDF." });
      const buf = Buffer.from(m[3], "base64");
      if (!buf.length || buf.length > 6 * 1024 * 1024) return res.status(400).json({ success: false, message: "Файл больше 5 МБ." });
      h.push(now); _cfHits.set(ip, h);
      const ext = m[2] ? m[2].toLowerCase().replace("jpeg", "jpg") : "pdf";
      const id = String(b.cid || "").replace(/[^a-f0-9]/gi, "").slice(0, 12) || support.newChatId();
      const f = id + "-" + crypto.randomBytes(5).toString("hex") + "." + ext;
      fs.mkdirSync(CHATFILE_DIR, { recursive: true });
      fs.writeFileSync(path.join(CHATFILE_DIR, f), buf);
      const url = "/esim/api/chat/f/" + f + "?k=" + chatFileKey(f);
      const name = String(b.name || (m[2] ? "скриншот" : "файл.pdf")).replace(/[\r\n]/g, " ").slice(0, 100);
      const owner = readSession(req) || "";
      const chat = support.clientMessage({
        id, text: (m[2] ? "Скриншот: " : "Файл " + name + ": ") + BASE_URL + url, page: b.page, contact: owner || undefined, vid: b.vid, owner: owner || undefined,
        ua: req.headers["user-agent"], ip, file: { url, name, img: !!m[2], f },
      });
      if (!chat) return res.status(400).json({ success: false });
      support.flushQueue(opts && opts.sendMail).catch(() => {});
      chatAutoAnswer(chat).catch(() => {});
      res.json({ success: true, cid: chat.id, messages: chat.messages.slice(-80), rated: !!chat.rate });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });
  app.get("/esim/api/chat/f/:name", (req, res) => {
    const name = String(req.params.name || "");
    if (!/^[a-f0-9]{1,12}-[a-f0-9]{10}\.(png|jpg|webp|gif|heic|pdf)$/.test(name) || String(req.query.k || "") !== chatFileKey(name)) return res.status(404).end();
    res.set("Cache-Control", "private, max-age=86400");
    res.set("X-Content-Type-Options", "nosniff");
    res.sendFile(path.join(CHATFILE_DIR, name), { dotfiles: "allow" }, (err) => { if (err && !res.headersSent) res.status(404).end(); });
  });

  // ── Ответ на письмо «Интернет работает? 1–5» (16.12.2026) ──
  app.get("/esim/rate", (req, res) => {
    const o = String(req.query.o || "").slice(0, 60), t = String(req.query.t || ""), v = Math.max(1, Math.min(5, parseInt(req.query.v, 10) || 0));
    if (!o || !checkSig("rate:" + o, t) || !v) return res.status(404).send("Ссылка устарела.");
    res.set("Cache-Control", "no-store");
    res.set("Content-Type", "text/html; charset=utf-8");
    const good = v >= 4;
    res.send('<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
      '<meta name="robots" content="noindex"><title>Спасибо — VOYO mobile</title><script src="/esim-brand.js"></script>' +
      '<style>body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;background:#f3f6fa;color:#14181f;}' +
      '.w{max-width:440px;margin:0 auto;padding:40px 20px;}.c{background:#fff;border-radius:22px;padding:26px 22px;box-shadow:0 1px 2px rgba(16,24,40,.04),0 18px 40px -22px rgba(16,32,64,.3);}' +
      'h1{font-size:24px;letter-spacing:-.02em;margin:0 0 8px;}p{font-size:15.5px;line-height:1.55;color:#3a4356;margin:0 0 16px;}.s{font-size:30px;letter-spacing:4px;margin:0 0 12px;}' +
      'a.b{display:block;text-align:center;text-decoration:none;font-weight:700;border-radius:14px;padding:14px;background:linear-gradient(135deg,#2aa6e0,#0a84c6);color:#fff;margin-top:8px;}' +
      'a.l{display:block;text-align:center;color:#0a84c6;text-decoration:none;font-weight:600;margin-top:14px;}.m{font-size:13px;color:#8d94a3;text-align:center;margin-top:20px;}</style></head><body><div class="w"><div class="c">' +
      '<div class="s">' + "★★★★★".slice(0, v) + '<span style="color:#d6dbe4">' + "★★★★★".slice(v) + "</span></div>" +
      (good ? "<h1>Спасибо!</h1><p>Рады, что интернет работает. Хорошей поездки!</p><a class=\"b\" href=\"/esim\">Ещё eSIM для следующей поездки</a>"
            : "<h1>Жаль, что так вышло</h1><p>Уже смотрим вашу eSIM. Ответим в чате ниже и на почту. Можно сразу написать, что не так.</p>" +
              "<a class=\"b\" href=\"#\" data-vsup=\"chat\">Открыть чат поддержки</a>") +
      '<a class="l" href="/esim/account">Мои eSIM</a></div><div class="m" id="st"></div></div>' +
      '<script src="/esim-support.js" defer></script><script>(function(){var q=new URLSearchParams(location.search);' +
      'fetch("/esim/api/rate",{method:"POST",headers:{"Content-Type":"application/json"},credentials:"same-origin",body:JSON.stringify({o:q.get("o"),t:q.get("t"),v:+q.get("v")})})' +
      '.then(function(r){return r.json();}).then(function(j){if(j&&j.cid){try{localStorage.setItem("voyo_chat_id",j.cid);localStorage.removeItem("voyo_chat_cache");}catch(e){}' +
      'var go=function(){if(window.voyoSupport)voyoSupport.chat();else setTimeout(go,200);};setTimeout(go,600);}}).catch(function(){});})();</script></body></html>');
  });
  const _rateHits = new Map();
  app.post("/esim/api/rate", express.json({ limit: "2kb" }), (req, res) => {
    try {
      const b = req.body || {};
      const o = String(b.o || "").slice(0, 60), v = Math.max(1, Math.min(5, parseInt(b.v, 10) || 0));
      if (!o || !checkSig("rate:" + o, b.t) || !v) return res.status(404).json({ success: false });
      const all = readJson(WORKS_FILE, []);
      const prev = all.find((x) => x.esimId === o);
      const ord = readJson(ORDERS_FILE, []).find((x) => x.mmOrderId === o) || {};
      if (prev && Date.now() - prev.ts > 864e5) return res.json({ success: true, cid: prev.cid || null });   // через сутки не переписываем
      const rec = prev || { esimId: o, email: ord.email || null, label: ord.label || null, brand: ord.brand || null };
      const was = rec.v;
      rec.v = v; rec.ts = Date.now();
      if (v <= 3 && !(was && was <= 3) && !rec.cid) {
        // плохо — сразу роботу поддержки: чат на почту покупки, клиент видит его на странице оценки
        const chat = support.clientMessage({ id: support.newChatId(), text: "Оценка " + v + " из 5 в письме «Интернет работает?». eSIM: " + (ord.label || o) + " (" + o + ").",
          page: "/esim/rate", contact: ord.email || undefined, owner: ord.email || undefined,
          ua: req.headers["user-agent"], ip: String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() });
        if (chat) {
          rec.cid = chat.id;
          callOperator(chat, "клиент поставил " + v + " из 5 в письме «Интернет работает?» по eSIM " + o + ": выясни по данным, что не так, ответь в чат и продублируй письмом");
        }
      }
      if (!prev) all.push(rec);
      writeJson(WORKS_FILE, all.slice(-5000));
      res.json({ success: true, cid: rec.v <= 3 ? rec.cid || null : null });
    } catch (e) { res.status(500).json({ success: false }); }
  });

  app.get("/esim/api/chat/poll", (req, res) => {
    if (Date.now() - _lastPeek > 120000) { _lastPeek = Date.now(); support.pollMailbox().catch(() => {}); }
    let chat = support.findChat(String(req.query.cid || ""));
    // Нет своего чата в этом браузере (иконка на экране, другой телефон), но человек вошёл
    // в кабинет — открываем его последнюю переписку, как в мессенджере (16.12.2026).
    // Только по привязке из сессии (owner), не по почте, которую кто-то вписал в текст.
    if (!chat) {
      const me = readSession(req);
      if (me) chat = support.loadChats().filter((c) => c.owner === me && !c.tgChatId)
        .sort((a, b) => (b.lastAt || b.ts || 0) - (a.lastAt || a.ts || 0))[0] || null;
    }
    res.set("Cache-Control", "no-store");
    if (!chat) return res.json({ success: true, messages: [] });
    res.json({ success: true, cid: chat.id, messages: chat.messages.slice(-80), rated: !!chat.rate, typing: isTyping(chat.id) });
  });
  // ── Оценка «Получилось решить вопрос?» ──
  // Спрашиваем один раз, когда переписка затихла на 6 часов и последнее слово за нами
  // (не ждёт ни человек, ни оператор). Отвечать необязательно; ответ виден в «Сервисе».
  const RATE_ASK = "Получилось решить вопрос? Ответ по желанию.";
  function rateTick() {
    const now = Date.now();
    support.loadChats().forEach((c) => {
      if (c.rateAsk || isTestChat(c) || casePlanFor(c)) return;   // по плану ждём решения клиента — не мешаем
      const msgs = c.messages || [];
      const last = msgs[msgs.length - 1];
      if (!last || last.from === "client") return;
      const quiet = now - (last.ts || 0);
      if (quiet < 6 * 3600e3 || quiet > 48 * 3600e3) return;
      if (c.escAt && !msgs.some((m) => m.from === "operator" && m.ts > c.escAt)) return;   // ещё ждёт человека
      const answers = msgs.filter((m) => (m.from === "bot" || m.from === "operator") && m.text !== support.AUTO_REPLY);
      if (!answers.length || !msgs.some((m) => m.from === "client")) return;
      support.silentBot(c.id, RATE_ASK, { rate: true });
      const cur = support.findChat(c.id);
      if (cur) { const list = support.loadChats(); const x = list.find((y) => y.id === c.id); x.rateAsk = now; support.saveChats(list); }
      if (c.tgChatId && opts && opts.notifyTelegram) opts.notifyTelegram({ chatId: c.tgChatId, kind: "rateAsk", cid: c.id }).catch(() => {});
    });
  }
  setInterval(() => { try { rateTick(); } catch (err) { console.error("esim оценка:", err.message); } }, 15 * 60 * 1000);
  // ответ на оценку: с сайта (виджет чата) и из бота; номер чата и есть ключ, как у /chat/poll
  app.post("/esim/api/chat/rate", express.json({ limit: "4kb" }), (req, res) => {
    const b = req.body || {};
    const list = support.loadChats();
    const c = list.find((x) => x.id === String(b.cid || ""));
    if (!c || !c.rateAsk) return res.status(404).json({ success: false });
    if (c.rate) return res.json({ success: true, already: true });
    const v = b.v === "y" ? "yes" : "no";
    c.rate = { v, at: Date.now(), via: b.tg ? "bot" : "site" };
    support.saveChats(list);
    const thanks = v === "yes" ? "Спасибо! Хорошей поездки." : "Спасибо, что сказали. Напишите в двух словах, что не так, разберёмся.";
    support.silentBot(c.id, thanks);
    res.json({ success: true, text: thanks });
  });

  // ответ оператора руками (на всякий случай, если почта недоступна)
  app.get("/esim/api/chat/reply", (req, res) => {
    if (!isAdm(req)) return res.status(403).json({ success: false });
    const chat = support.operatorMessage(String(req.query.cid || ""), String(req.query.text || ""));
    res.json({ success: !!chat });
  });
  app.get("/esim/api/chat/list", (req, res) => {
    if (!isAdm(req)) return res.status(403).json({ success: false });
    res.json({ success: true, windowOpen: support.mailWindowOpen(), chats: support.loadChats().slice(0, 100) });
  });
  // очередь писем и чтение ответов из почтового ящика
  setInterval(() => { support.flushQueue(opts && opts.sendMail).catch(() => {}); }, 60000);
  // ответ оператора из письма: в веб-чат он попадает сам, а из бота — досылаем в телеграм
  // ── Копии ответов из чата на почту клиента (16.12.2026, Андрей: «ответы из чата дублируй клиенту на почту
  // и дай опцию в письме отключить»). Раньше копия уходила только на ответ живого сотрудника и не чаще раза
  // в 2 часа на ответы робота. Теперь — каждый ответ (оператор, робот, первая линия), но пачкой: ответы
  // за 2 минуты собираются в одно письмо. Служебные строки («сообщение получено», «смотрю») не шлём.
  // В письме ссылка «не присылать»: почта попадает в .esim/chat-mute.json, ответы остаются только в чате.
  // Человек, который пишет нам письмами (mailCh), получает ответы как раньше — почта у него единственный канал.
  const CHAT_MUTE_FILE = path.join(DIR, "chat-mute.json");
  const chatMuted = (email) => !!email && !!(readJson(CHAT_MUTE_FILE, {})[normEmail(email)]);
  const muteKey = (id) => crypto.createHmac("sha256", LINK_SECRET).update("chatmute:" + id).digest("hex").slice(0, 16);
  const chatBrandName = (chat) => (chat && (chat.brand === "vsc" || /(^|\.)visa-(sc|gum)\.ru$/i.test(chat.host || "") || /^\/vsc(\/|$|\?)|[?&]b=vsc/i.test(chat.page || "")) ? "VSC mobile" : "VOYO mobile");
  const chatBase = (chat) => /(^|\.)visa-(sc|gum)\.ru$/i.test((chat && chat.host) || "") ? "https://visa-sc.ru" :
    (chat && /voyomobile\.com$/i.test(chat.host || "")) ? "https://voyomobile.com" : "https://voyomobile.ru";
  const SERVICE_LINES = () => [support.AUTO_REPLY, AGENT_HOLD_TEXT, WAIT_TEXT, WAIT_TEXT_OFF];
  const _copyQ = new Map();   // id чата → { texts, byAgent, timer }
  async function chatMailTo(chat) {
    let to = normEmail((String(chat.contact || "").match(/[^\s]+@[^\s]+/) || [])[0] || "") || normEmail(chat.owner || "");
    if (!to) {
      const mine = await ordersByContact(chat.contact, chat.page, chat.vid).catch(() => []);
      to = normEmail((mine.find((o) => o.email) || {}).email || "");
    }
    return to;
  }
  function flushCopy(id) {
    const q = _copyQ.get(id); _copyQ.delete(id);
    if (!q || !q.texts.length) return;
    (async () => {
      const chat = support.findChat(id);
      if (!chat) return;
      const to = await chatMailTo(chat);
      if (!to) return console.log("esim support: копия ответа не ушла, почты клиента нет, чат", id);
      if (chatMuted(to)) return console.log("esim support: копии ответов отключены клиентом, чат", id);
      if (to !== chat.mailTo) markChat(id, { mailTo: to });
      const brand = chatBrandName(chat);
      const muteUrl = chatBase(chat) + "/esim/api/chat/mute?c=" + id + "&k=" + muteKey(id) + (brand === "VSC mobile" ? "&b=vsc" : "");
      const body = "Здравствуйте! " + (q.texts.length > 1 ? "Ответы" : "Ответ") + " поддержки " + brand + " в чате на сайте:\n\n" +
        q.texts.join("\n\n").replace(/VOYO mobile/g, brand) +
        "\n\nОтветить можно на это письмо или в том же чате на сайте.\n\n" + brand +
        "\n\n—\nНе присылать ответы из чата на почту: " + muteUrl;
      // то же письмом с оформлением: ответ плашкой, отключение — кнопкой, а не голой ссылкой (16.12.2026, Андрей)
      const F = "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;";
      const html = '<div style="' + F + 'font-size:15px;line-height:1.55;color:#14181f;max-width:560px;">' +
        '<p style="margin:0 0 14px;">Здравствуйте! ' + (q.texts.length > 1 ? "Ответы" : "Ответ") + " поддержки " + esc(brand) + " в чате на сайте:</p>" +
        q.texts.map((t) => '<div style="background:#f2f5f9;border-radius:14px;padding:14px 16px;margin:0 0 10px;white-space:pre-wrap;">' +
          esc(String(t).replace(/VOYO mobile/g, brand)) + "</div>").join("") +
        '<p style="margin:16px 0 4px;">Ответить можно на это письмо или в том же чате на сайте.</p>' +
        '<p style="margin:0 0 26px;color:#5d6675;">' + esc(brand) + "</p>" +
        '<div style="border-top:1px solid #e6eaf0;padding-top:16px;">' +
        '<a href="' + esc(muteUrl) + '" style="display:inline-block;padding:10px 18px;border-radius:12px;background:#eef3f8;color:#1c5f8a;' +
        'text-decoration:none;font-weight:600;font-size:14px;">Не присылать ответы на почту</a>' +
        '<div style="font-size:12px;color:#8d94a3;margin-top:8px;">Ответы останутся в чате на сайте.</div></div></div>';
      const viaBox = q.byAgent && process.env.SMTP_USER;
      const r = await opts.sendMail({ to, subject: brand + ": ответ поддержки" + (viaBox ? " [#" + id + "]" : ""), text: body, html,
        replyTo: viaBox ? process.env.SMTP_USER : support.TO }).catch((e) => ({ ok: false, error: e.message }));
      console.log("esim support: копия ответа на почту", to, "чат", id, "(" + q.texts.length + ")", r && r.ok === false ? "ОШИБКА " + r.error : "ок");
    })().catch((e) => console.error("esim support copy:", e.message));
  }
  support.onOperator((chat, text, kind) => {
    if (!chat || !opts) return;
    if (text !== AGENT_HOLD_TEXT) typingOff(chat.id);   // ответ пришёл — «печатает…» снимаем
    if (chat.tgChatId) {
      if (opts.notifyTelegram) opts.notifyTelegram({ chatId: chat.tgChatId, kind: "support", text }).catch(() => {});
      return;
    }
    if (!opts.sendMail || isTestChat(chat)) return;   // проверочные и спам-чаты: копию на почту не шлём
    if (SERVICE_LINES().indexOf(text) >= 0) return;
    // 16.12.2026: человек пишет письмами (последнее его сообщение пришло на почту) — почта единственный канал:
    // каждый ответ сразу письмом, ответ клиента вернётся в этот же чат по номеру в теме.
    const lastClient = (chat.messages || []).filter((m) => m.from === "client").pop();
    const mailCh = !!(chat.mailAt && lastClient && Math.abs(lastClient.ts - chat.mailAt) < 60e3);
    const lastMsg = (chat.messages || []).slice(-1)[0] || {};
    const byAgent = lastMsg.by === AGENT_NAME || kind === "bot";
    if (mailCh) {
      (async () => {
        const to = await chatMailTo(chat);
        if (!to) return console.log("esim support: копия ответа не ушла, почты клиента нет, чат", chat.id);
        const viaBox = byAgent && process.env.SMTP_USER;
        const r = await opts.sendMail({ to, subject: chatBrandName(chat) + ": ответ поддержки" + (viaBox ? " [#" + chat.id + "]" : ""),
          text: "Здравствуйте!\n\n" + text + "\n\nОтветить можно на это письмо.\n\n" + chatBrandName(chat),
          replyTo: viaBox ? process.env.SMTP_USER : support.TO }).catch((e) => ({ ok: false, error: e.message }));
        console.log("esim support: ответ письмом", to, "чат", chat.id, r && r.ok === false ? "ОШИБКА " + r.error : "ок");
      })().catch((e) => console.error("esim support copy:", e.message));
      return;
    }
    let q = _copyQ.get(chat.id);
    if (!q) { q = { texts: [], byAgent: false, timer: setTimeout(() => flushCopy(chat.id), 120000) }; _copyQ.set(chat.id, q); }
    q.texts.push(text);
    if (byAgent) q.byAgent = true;
  });
  // ссылка «не присылать ответы на почту»: сначала страница с кнопкой (почтовые сканеры открывают ссылки сами)
  const mutePage = (brand, title, text, btn, c, k, on) => '<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="robots" content="noindex"><title>' + esc(brand) + '</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#f3f5f9;font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#14181f}' +
    '.c{background:#fff;border-radius:22px;padding:30px 26px;max-width:380px;margin:20px;text-align:center;box-shadow:0 10px 40px rgba(20,40,80,.08)}h1{font-size:21px;margin:0 0 10px}p{color:#5d6675;margin:0 0 22px}' +
    'button{border:0;border-radius:14px;padding:14px 22px;font-family:inherit;font-weight:600;font-size:16px;color:#fff;background:linear-gradient(135deg,#1d5f8a,#3a9ac9);cursor:pointer;width:100%}small{display:block;margin-top:16px;color:#8d94a3}</style></head><body><div class="c">' +
    '<h1>' + title + '</h1><p>' + text + '</p>' +
    (btn ? '<form method="post"><input type="hidden" name="c" value="' + esc(c) + '"><input type="hidden" name="k" value="' + esc(k) + '"><input type="hidden" name="on" value="' + (on ? 1 : 0) + '"><button>' + btn + '</button></form>' : '') +
    '<small>' + esc(brand) + '</small></div></body></html>';
  function muteChat(req) {
    const c = String((req.body && req.body.c) || req.query.c || "").replace(/[^a-f0-9]/gi, "").slice(0, 12);
    const k = String((req.body && req.body.k) || req.query.k || "");
    if (!c || k !== muteKey(c)) return null;
    const chat = support.findChat(c);
    return chat ? { c, k, chat } : null;
  }
  app.get("/esim/api/chat/mute", (req, res) => {
    res.set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex");
    const m = muteChat(req), brand = req.query.b === "vsc" ? "VSC mobile" : "VOYO mobile";
    if (!m) return res.status(404).type("html").send(mutePage(brand, "Ссылка устарела", "Напишите нам в чат на сайте, отключим вручную.", "", "", "", false));
    (async () => {
      const to = m.chat.mailTo || await chatMailTo(m.chat);
      const muted = chatMuted(to);
      res.type("html").send(muted
        ? mutePage(brand, "Письма уже отключены", "Ответы поддержки приходят только в чат на сайте.", "Снова присылать на почту", m.c, m.k, true)
        : mutePage(brand, "Не присылать ответы на почту?", "Ответы поддержки останутся в чате на сайте, письма с копиями приходить не будут.", "Отключить письма", m.c, m.k, false));
    })().catch(() => res.status(500).send(""));
  });
  app.post("/esim/api/chat/mute", express.urlencoded({ extended: false, limit: "4kb" }), (req, res) => {
    res.set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex");
    const m = muteChat(req), brand = req.query.b === "vsc" ? "VSC mobile" : "VOYO mobile";
    if (!m) return res.status(404).type("html").send(mutePage(brand, "Ссылка устарела", "Напишите нам в чат на сайте, отключим вручную.", "", "", "", false));
    (async () => {
      const to = m.chat.mailTo || await chatMailTo(m.chat);
      if (!to) return res.type("html").send(mutePage(brand, "Готово", "Почта к этому чату не привязана, писем не будет.", "", "", "", false));
      const all = readJson(CHAT_MUTE_FILE, {});
      const on = String(req.body.on || "") === "1";
      if (on) delete all[to]; else all[to] = Date.now();
      writeJson(CHAT_MUTE_FILE, all);
      console.log("esim support: копии ответов на почту", on ? "включены" : "отключены", "чат", m.c);
      res.type("html").send(on
        ? mutePage(brand, "Письма снова включены", "Ответы из чата будут приходить и на почту.", "", "", "", false)
        : mutePage(brand, "Письма отключены", "Ответы поддержки будут только в чате на сайте.", "Снова присылать на почту", m.c, m.k, true));
    })().catch(() => res.status(500).send(""));
  });
  support.isCustomerMail((addr) => { const e = normEmail(addr); return !!e && readJson(ORDERS_FILE, []).some((o) => normEmail(o.email || "") === e); });
  support.onClientMail((id, text, from) => {
    if (!id) {   // письмо без номера дела: в последний чат этого человека, иначе новый чат с его почтой
      const e = normEmail(from);
      const last = support.loadChats().filter((c) => normEmail((String(c.contact || "").match(/[^\s]+@[^\s]+/) || [])[0] || "") === e)
        .sort((x, y) => (y.lastAt || y.ts || 0) - (x.lastAt || x.ts || 0))[0];
      const chat = last ? support.clientMessage({ id: last.id, text }) : support.clientMessage({ id: support.newChatId(), text, page: "письмо на почту", contact: from });
      if (!chat) return;
      markChat(chat.id, { mailAt: Date.now() });
      console.log("esim support: письмо клиента без номера дела в чат", chat.id);
      chatAutoAnswer(chat).catch(() => {});
      return;
    }
    let chat = support.findChat(id);
    if (chat) chat = support.clientMessage({ id: chat.id, text });
    else {
      const one = readJson(HELP_FILE, []).find((x) => x.id === id);
      if (!one) return console.log("esim support: письмо клиента к неизвестному делу #" + id);
      chat = support.clientMessage({ id: support.newChatId(), text, page: caseLink(one.id), contact: from });
    }
    if (!chat) return;
    markChat(chat.id, { mailAt: Date.now() });
    console.log("esim support: ответ клиента письмом в чат", chat.id);
    chatAutoAnswer(chat).catch(() => {});
  });
  setInterval(() => { support.pollMailbox().catch(() => {}); }, 300000); // 08.10.2026: раз в 5 мин (mail.ru отказывал во входе при опросе раз в 45 с); при открытом чате — раз в 2 мин
  setTimeout(() => { support.flushQueue(opts && opts.sendMail).catch(() => {}); support.pollMailbox().catch(() => {}); }, 45000);

  // ── «Не получается подключить eSIM»: форма обращения + инструкция ──
  // Ссылку шлём смской тем, у кого что-то не вышло. Ответы копятся в
  // .esim/help.json, скриншоты — в .esim/help/, письмо уходит на director@.
  const HELP_FILE = path.join(DIR, "help.json");
  // ссылку на скриншот в панели подписываем, чтобы не таскать админ-код в адресе
  const shotKey = (id) => crypto.createHash("sha256").update("shot:" + id + ":" + ADMIN_CODE).digest("hex").slice(0, 16);
  const HELP_DIR = path.join(DIR, "help");
  app.get("/esim/help", (req, res) => {
    res.set("Cache-Control", "no-cache");   // eSIM: каждый раз сверяется с сервером (ETag), но «назад» и повторный заход мгновенные (16.12.2026)
    res.sendFile(esimPage(req, "esim-help.html"));
  });
  app.post("/esim/api/help", express.json({ limit: "7mb" }), async (req, res) => {
    try {
      const b = req.body || {};
      const id = crypto.randomBytes(5).toString("hex");
      const one = {
        id, ts: Date.now(), tag: String(b.c || "").slice(0, 40),
        contact: String(b.contact || "").slice(0, 120),
        model: String(b.model || "").slice(0, 80),
        tried: b.tried === "yes" ? "пробовал" : b.tried === "no" ? "ещё не пробовал" : "не указал",
        error: String(b.error || "").slice(0, 2000),
        ua: String(b.ua || "").slice(0, 200),
        ip: String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || null, answered: false, shot: null,
      };
      const m = /^data:image\/(png|jpe?g|webp|heic);base64,([A-Za-z0-9+/=]+)$/i.exec(String(b.shot || ""));
      if (m) {
        try {
          fs.mkdirSync(HELP_DIR, { recursive: true });
          const ext = m[1].toLowerCase().replace("jpeg", "jpg");
          const file = id + "." + ext;
          fs.writeFileSync(path.join(HELP_DIR, file), Buffer.from(m[2], "base64"));
          one.shot = file;
        } catch (e) { console.error("esim help shot:", e.message); }
      }
      const all = readJson(HELP_FILE, []);
      all.unshift(one); writeJson(HELP_FILE, all.slice(0, 2000));
      console.log("esim help: новое обращение", id, one.contact);
      if (mutedPhone(one.contact)) {   // спам-номер (MUTE_PHONE): сохраняем, но без писем и SMS
        console.log("esim help: номер в списке спама, письмо и SMS не шлём", id);
        return res.json({ success: true, caseUrl: BASE_URL + "/esim/case/" + one.id });
      }
      // 16.12.2026 (Андрей): по контакту из формы не нашлось ни одной eSIM — людей не дёргаем. Человеку сразу
      // ответ-шаблон на его странице обращения (ссылку он видит после отправки формы): пришлите почту или ник
      // в Telegram. Ответит в чате на странице и найдётся заказ — дальше обычный путь с уведомлениями.
      // Так отсекается спам «пишите в WhatsApp» (номер в поле модели, без покупок), и SMS на него не тратим.
      let found = [];
      try { found = await ordersByContact(one.contact, "", null); } catch (_) { found = []; }
      if (!found.length) {
        const fresh = readJson(HELP_FILE, []), rec = fresh.find((x) => x.id === one.id);
        if (rec) {
          rec.note = "Здравствуйте! Мы не нашли eSIM по указанному контакту. Напишите, пожалуйста, почту, на которую оформляли eSIM, " +
            "или ваш ник в Telegram, и мы сразу её найдём. Написать можно в чат на этой странице или в наш Telegram-бот t.me/esimvoyo_bot. WhatsApp у нас нет.";
          rec.answered = Date.now(); rec.noteBy = "робот"; rec.autoNoOrder = true;
          writeJson(HELP_FILE, fresh);
        }
        console.log("esim help: по контакту eSIM не найдена, ответ шаблоном, письмо и SMS не шлём", id);
        return res.json({ success: true, caseUrl: BASE_URL + "/esim/case/" + one.id });
      }
      // 16.12.2026: обращение разбирает робот поддержки (через 30 секунд, когда клиент уже получил ссылку на страницу).
      // Письмо людям — только если робот выключен или не справился.
      const caseMail = () => support.queueMail({
        caseId: one.id,   // закроет сам до отправки — письмо не уйдёт
        subject: "VOYO eSIM: обращение через форму #" + one.id + ", требуется внимание",
        text: "Человек заполнил форму «не получается подключить».\n\n" +
          "Контакт: " + (one.contact || "—") + "\n" +
          "Что происходит: " + (one.error || "—").slice(0, 200) + "\n\n" +
          "— — —\n" +
          "Модель телефона, скриншот и разбор — в панели: " + (process.env.ESIM_PANEL_URL || "https://dev.voyomobile.ru") + ", раздел «Поддержка».\n" +
          "Персональная страница для ответа человеку: " + BASE_URL + "/esim/case/" + one.id,
      });
      if (agent.shadow() && agent.on()) setTimeout(() => { agent.handleCase(one.id, "новое обращение с формы «не получается подключить»", null, one.shot ? path.join(HELP_DIR, one.shot) : null).catch(() => {}); }, 30000);
      if (agentLive()) {
        setTimeout(() => {
          agent.handleCase(one.id, "новое обращение с формы «не получается подключить»", (fail) => {
            console.error("esim агент: обращение " + one.id + " — " + fail); caseMail(); support.flushQueue(opts && opts.sendMail).catch(() => {});
          }, one.shot ? path.join(HELP_DIR, one.shot) : null).then((took) => {
            if (!took) { caseMail(); support.flushQueue(opts && opts.sendMail).catch(() => {}); }
          }).catch((e) => { console.error("esim агент:", e.message); caseMail(); });
        }, 30000);
      } else caseMail();
      support.flushQueue(opts && opts.sendMail).catch(() => {});
      // Человек не должен ждать оператора: сразу отдаём ему персональную страницу,
      // где уже собран разбор его ошибки, его eSIM и кнопки (29.09.2026).
      const caseUrl = BASE_URL + "/esim/case/" + one.id;
      const digits = String(one.contact || "").replace(/\D/g, "");
      const mail2 = (String(one.contact || "").match(/[^\s]+@[^\s]+/) || [])[0];
      if (mail2 && opts && opts.sendMail) {
        opts.sendMail({ to: mail2, subject: "VOYO mobile: разбор вашего обращения",
          text: "Мы получили ваше обращение и собрали для вас страницу с разбором: " + caseUrl + "\n\n" +
            "Там пошаговое решение вашей ситуации, ваши eSIM с QR-кодом и кнопки на случай, " +
            "если ничего не поможет. Если шаги не сработают, напишите нам в чат прямо на этой странице.\n\n" +
            "VOYO mobile, пакеты eSIM для поездок" }).catch((e) => console.error("esim help mail:", e.message));
      } else if (digits.length >= 10 && opts && opts.sendSms) {
        opts.sendSms(digits, "VOYO mobile: разбор вашего обращения и что делать по шагам: " + caseUrl)
          .catch((e) => console.error("esim help sms:", e.message));
      }
      res.json({ success: true, caseUrl });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });
  // скриншот из обращения — только с админ-кодом
  app.get("/esim/api/help/shot/:id", (req, res) => {
    const byKey = String(req.query.k || "") === shotKey(String(req.params.id));
    if (!byKey && !isAdm(req)) return res.status(403).end();
    const one = readJson(HELP_FILE, []).find((x) => x.id === String(req.params.id));
    if (!one || !one.shot) return res.status(404).end();
    // dotfiles: скриншоты лежат в скрытой папке .esim, без этого Express отдаёт 404
    res.sendFile(path.join(HELP_DIR, one.shot), { dotfiles: "allow" });
  });
  // Сторож: обращение висит без ответа дольше двух часов — напоминаем письмом.
  // Отметку «ответили» ставит /esim/api/help/done?adm=КОД&id=…
  function helpWatch() {
    try {
      const all = readJson(HELP_FILE, []);
      const late = all.filter((h) => !h.answered && !h.reminded && Date.now() - h.ts > 2 * 3600e3);
      if (!late.length) return;
      late.forEach((h) => { h.reminded = Date.now(); });
      writeJson(HELP_FILE, all);
      if (!(opts && opts.sendMail)) return;
      opts.sendMail({
        to: "director@visa-sc.ru",
        subject: "VOYO eSIM: обращение без ответа (" + late.length + ")",
        text: "Человек написал через форму «не получается подключить eSIM», а ответа до сих пор нет:\n\n" +
          late.map((h) => "• " + h.contact + " · " + (h.model || "модель не указал") + " · " + h.tried +
            "\n  " + String(h.error || "").slice(0, 200)).join("\n\n") +
          "\n\nВсе обращения: " + BASE_URL + "/esim/api/help/list?adm=" + ADMIN_CODE,
      }).catch(() => {});
    } catch (e) { console.error("esim help watch:", e.message); }
  }
  // Повторные напоминания о необработанных обращениях Андрей отключил 22.09.2026:
  // одного письма при поступлении достаточно. helpWatch оставлен на случай возврата.
  app.get("/esim/api/help/done", (req, res) => {
    if (String(req.query.adm || "") !== ADMIN_CODE) return res.status(403).json({ success: false });
    const all = readJson(HELP_FILE, []);
    const one = all.find((x) => x.id === String(req.query.id || ""));
    if (!one) return res.status(404).json({ success: false });
    one.answered = Date.now(); writeJson(HELP_FILE, all);
    res.json({ success: true });
  });

  // ── Персональная страница обращения: /esim/case/<id> ──
  // Человеку уходит ссылка (смс или письмо). На странице — его же вопрос,
  // разбор именно его ошибки, его eSIM с QR и, если пакет не активирован,
  // кнопка возврата. Подбор инструкции — по тексту обращения (22.09.2026).
  app.get("/esim/case/:id", (req, res) => {
    res.set("Cache-Control", "no-cache");   // eSIM: каждый раз сверяется с сервером (ETag), но «назад» и повторный заход мгновенные (16.12.2026)
    res.sendFile(esimPage(req, "esim-case.html"));
  });
  function caseFix(one) {
    const t = String((one && one.error) || "").toLowerCase();
    if (/сбой активации|activation|не удалось добавить|ошибка активации/.test(t)) return "activation";
    // «не появилась строка добавить есим», «в основных данных нет ничего про есим»:
    // человек не находит, куда вообще вставить профиль (25.09.2026)
    if (/не появил|не наш|нет строки|нет стр[ео]ки|нет пункта|не вижу|не мог[ул] найти|куда|eid|основных данных/.test(t)) return "notfound";
    return "generic";
  }
  // eSIM человека: по телефону и почте из обращения, при нужде через amoCRM
  async function caseOrders(one) {
    return (await ordersByContact(one && one.contact, "")).filter((o) => o.myUrl);
  }
  app.get("/esim/api/case/:id", async (req, res) => {
    try {
      const one = readJson(HELP_FILE, []).find((x) => x.id === String(req.params.id));
      if (!one) return res.status(404).json({ success: false });
      const mine = await caseOrders(one);
      const esims = [], refundable = [], replaceable = [];
      for (const o of mine.slice(0, 10)) {
        let state = "", used = true, usedMb = 1e9, u = null;
        try {
          u = await providerFor(o.mmOrderId).getUsage(o.mmOrderId);
          const packs = (u && u.packages) || [];
          const total = packs.reduce((a, x) => a + x.totalMb, 0);
          const left = packs.reduce((a, x) => a + x.remainingMb, 0);
          const active = packs.some((x) => x.activatedAt);
          usedMb = Math.round(total - left);
          used = active || left < total;
          state = active ? ("активирована, осталось " + Math.round(left / 102.4) / 10 + " ГБ") : "ещё не активирована";
        } catch (_) { state = ""; }
        esims.push({ label: o.label || "eSIM", url: o.myUrl, state });
        if (!used) refundable.push({ id: o.id, label: o.label || "eSIM" });
        // Замена профиля: QR одноразовый, и если человек скачал его не на тот
        // телефон, второй раз он не встанет. Меняем, пока трафик не тронут.
        if (String(o.src || "") === "esimaccess" && o.productId && usedMb < 10 && !(u && u.expired && !u.canceled) &&
            (Number(o.costUsd || 0) <= REISSUE_MAX_USD || one.reissueOk)) {
          replaceable.push({ id: o.id, label: o.label || "eSIM" });
        }
      }
      res.json({ success: true, error: one.error, model: one.model, note: one.note || null,
        when: adsource.mskTime ? adsource.mskTime(one.ts) : "",
        fix: caseFix(one), esims, refundable, replaceable });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });
  // личное сообщение оператора на странице обращения
  app.get("/esim/api/case/:id/note", (req, res) => {
    if (!isAdm(req)) return res.status(403).json({ success: false });
    const all = readJson(HELP_FILE, []);
    const one = all.find((x) => x.id === String(req.params.id));
    if (!one) return res.status(404).json({ success: false });
    one.note = String(req.query.text || "").slice(0, 2000);
    one.answered = Date.now();
    one.humanAt = one.humanAt || one.answered;   // первый живой ответ — для плитки «Ответ человека»
    writeJson(HELP_FILE, all);
    res.json({ success: true });
  });

  // «всё заработало» — закрываем обращение
  app.post("/esim/api/case/:id/ok", (req, res) => {
    const all = readJson(HELP_FILE, []);
    const one = all.find((x) => x.id === String(req.params.id));
    if (one) { one.answered = Date.now(); one.result = "ok"; writeJson(HELP_FILE, all); }
    res.json({ success: true });
  });
  // Заменили пакет — деньги за старый должны вернуться нам, а не сгореть.
  // eSIM Access при отзыве сам ничего не возвращает (проверено 24.09.2026 на
  // пакете за $0,3), но по письму в поддержку возвращает на баланс. Поэтому
  // после каждой замены письмо уходит само, копия Андрею (29.09.2026).
  const SUPPLIER_SUPPORT = { esimaccess: process.env.ESIM_EA_SUPPORT || "support@esimaccess.com" };
  // Деньги за ненужный пакет — назад, каждому поставщику своим способом. Пометку
  // supplierRefund в заказе видит сторож tools/mmRefundWatch.js (раз в сутки).
  async function refundFromSupplier(order, reason) {
    const id = order && order.mmOrderId;
    if (!id) return "нет заказа";
    const u = await providerFor(id).getUsage(id).catch(() => null);
    const used = ((u && u.packages) || []).reduce((a, x) => a + (x.usedMb || 0), 0);
    if (used >= 10) return "пакет использован, возврат не просим";
    const mark = (state, extra) => {
      const all = readJson(ORDERS_FILE, []);
      const rec = all.find((x) => x.id === order.id);
      if (rec) { rec.supplierRefund = Object.assign({ asked: Date.now(), state, reason }, extra || {}); writeJson(ORDERS_FILE, all); }
    };
    try {
      if (String(order.src || "") === "esimaccess") {
        try {
          await esimaccess.cancel(id); mark("Refunded");
          // Андрею интересны именно деньги, вернувшиеся на баланс за неиспользованный пакет
          planMail("VOYO eSIM: поставщик вернул деньги за пакет на баланс",
            "eSIM Access сразу вернул $" + Number(order.costUsd || 0).toFixed(2) + " за неиспользованный пакет " + id +
            " (" + (order.label || "") + ") на наш баланс.\nПричина: " + (reason || "—") + ".");
          return "eSIM Access: отменён, деньги вернулись сразу";
        }
        catch (e) {
          if (!e.installed) throw e;
          const revoked = await esimaccess.revoke(id).then(() => true)
            .catch((x) => { console.error("esim отзыв eSIM Access " + id + ":", x.message); return false; });
          askSupplierRefund({ src: order.src, providerOrderId: id, iccid: order.iccid, costUsd: order.costUsd,
            label: order.label, reason, usedMb: used });
          // баланс на момент просьбы: по нему сторож заметит, что деньги вернули
          let bal = null;
          try { bal = (await esimaccess.getBalance()).balanceUsd; } catch (_) {}
          mark("Asked", Object.assign({ revokeTries: 1, revokeOk: revoked }, bal != null ? { eaBal: bal, eaBalTs: Date.now() } : {}));
          return revoked ? "eSIM Access: отозван, возврат попросили письмом"
                         : "eSIM Access: отозвать сразу не вышло, сторож повторит; возврат попросили письмом";
        }
      }
      if (/^AKGR-/.test(String(id))) { await provider.refund(id); mark("PendingRefund"); return "MobiMatter: возврат оформлен, ждём деньги"; }
    } catch (e) {
      console.error("esim возврат у поставщика:", e.message);
    }
    askSupplierRefund({ src: order.src, providerOrderId: id, iccid: order.iccid, costUsd: order.costUsd,
      label: order.label, reason, usedMb: used });
    mark("Asked");
    return "попросили вручную";
  }

  function askSupplierRefund({ src, providerOrderId, iccid, costUsd, label, reason, usedMb }) {
    if (!(opts && opts.sendMail) || !providerOrderId) return;
    // израсходованный пакет поставщик не вернёт, а письмо «трафик не тронут» было бы враньём
    if (Number(usedMb || 0) >= 10) {
      console.log("esim: возврат у поставщика не просим, пакет " + providerOrderId + " использован (" + Math.round(usedMb) + " МБ)");
      return;
    }
    const to = SUPPLIER_SUPPORT[String(src || "")];
    if (to) {
      const text = "Dear eSIM Access team,\n\n" +
        "We revoked one of our orders because the customer could not use the profile" + (/replacement/i.test(String(reason || "")) ? " and we issued a replacement" : "") + ".\n\n" +
        "Order: " + providerOrderId + "\n" +
        (iccid ? "ICCID: " + iccid + "\n" : "") +
        "Package: " + (label || "-") + "\n" +
        "Price: USD " + (costUsd || "-") + "\n" +
        "Reason: " + (reason || "profile could not be installed by the customer") + ", data used is zero.\n\n" +
        "Please refund this order to our balance.\n\nThank you,\nVOYO mobile / AK GROUP\ndirector@visa-sc.ru";
      opts.sendMail({ to, cc: "director@visa-sc.ru", replyTo: "director@visa-sc.ru",
        subject: "Refund request for revoked order " + providerOrderId, text })
        .then(() => console.log("esim: запрошен возврат у " + src + " по " + providerOrderId))
        .catch((e) => console.error("esim возврат у поставщика:", e.message));
      return;
    }
    // у остальных поставщиков возврат только перепиской руками — не теряем деньги из виду
    support.queueMail({
      subject: "VOYO eSIM: запросить возврат у поставщика " + (src || "?") + " по " + providerOrderId,
      text: "Мы заменили клиенту пакет, старый профиль больше не нужен и не использован.\n\n" +
        "Поставщик: " + (src || "?") + "\nЗаказ: " + providerOrderId + "\nПакет: " + (label || "-") +
        "\nЗакупка: $" + (costUsd || "-") + "\nПричина: " + (reason || "профиль не встал у клиента") + "\n\n" +
        "Написать им и вернуть деньги на баланс.",
    });
    support.flushQueue(opts && opts.sendMail).catch(() => {});
  }

  // Замена профиля одной кнопкой: гасим старый QR у поставщика и выпускаем новый
  // на тот же пакет. Нужно, когда человек скачал профиль не на тот телефон:
  // второй раз тот же QR не ставится, айфон пишет «Сбой активации» (24.09.2026).
  app.post("/esim/api/case/:id/reissue", express.json({ limit: "32kb" }), async (req, res) => {
    try {
      const all = readJson(HELP_FILE, []);
      const one = all.find((x) => x.id === String(req.params.id));
      if (!one) return res.status(404).json({ success: false });
      const o = (await caseOrders(one)).find((x) => x.id === String((req.body || {}).order || ""));
      if (!o) return res.status(404).json({ success: false, message: "заказ не найден" });
      if (String(o.src || "") !== "esimaccess" || !o.productId) {
        return res.json({ success: false, message: "по этому пакету замена невозможна, напишите в чат" });
      }
      // ещё раз проверяем у поставщика: трафик не тронут, срок не вышел
      const u = await providerFor(o.mmOrderId).getUsage(o.mmOrderId).catch(() => null);
      const packs = (u && u.packages) || [];
      const usedMb = Math.round(packs.reduce((a, x) => a + (x.usedMb || 0), 0));
      if (!u || (u && u.expired) || usedMb >= 10) {
        return res.json({ success: false, message: "пакетом уже пользовались, заменить нельзя" });
      }
      // Отзыв у eSIM Access денег не возвращает (проверено 24.09.2026 на пакете
      // за $0,3: списали и не вернули). Значит замена стоит нам ещё одну закупку,
      // поэтому дорогие пакеты меняем только с разрешения: one.reissueOk.
      if (Number(o.costUsd || 0) > REISSUE_MAX_USD && !one.reissueOk && !u.canceled) {
        return res.json({ success: false, message: "по этому пакету замену подтверждает оператор, напишите в чат" });
      }
      const oldNo = o.mmOrderId;
      if (!u.canceled) await esimaccess.revoke(oldNo);   // уже отменённый отзывать нечего
      // Старый профиль уже погашен: если новый не выпустится, человек останется
      // ни с чем. Поэтому пробуем трижды и, если всё равно никак, зовём на помощь.
      let fresh = null, lastErr = null;
      for (let i = 1; i <= 3 && !fresh; i++) {
        try { fresh = await esimaccess.createOrder(o.productId); }
        catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, i * 3000)); }
      }
      if (!fresh) {
        one.reissueFailed = Date.now(); writeJson(HELP_FILE, all);
        support.queueMail({
          subject: "VOYO eSIM: замена профиля сорвалась, нужен ручной выпуск",
          text: "Старый профиль " + oldNo + " уже отозван у eSIM Access, а новый выпустить не вышло.\n\n" +
            "Заказ: " + o.id + "\nПакет: " + (o.label || "—") + " (" + o.productId + ")\n" +
            "Клиент: " + (o.email || one.contact || "—") + "\nОшибка: " + (lastErr && lastErr.message) + "\n\n" +
            "Выпустить пакет руками и отправить человеку QR.",
        });
        support.flushQueue(opts && opts.sendMail).catch(() => {});
        return res.json({ success: false, message: "не получилось выпустить новый профиль, мы уже этим занимаемся и вернёмся с ответом" });
      }
      const orders = readJson(ORDERS_FILE, []);
      const rec = orders.find((x) => x.id === o.id) || o;
      rec.replacedFrom = (rec.replacedFrom || []).concat([{ mmOrderId: oldNo, ts: Date.now() }]);
      rec.mmOrderId = fresh.orderId;
      rec.iccid = fresh.iccid || null;
      rec.myUrl = myUrlFor(rec, fresh.orderId);
      writeJson(ORDERS_FILE, orders);
      one.reissuedAt = Date.now(); one.reissuedTo = fresh.orderId; writeJson(HELP_FILE, all);
      askSupplierRefund({ src: o.src, providerOrderId: oldNo, iccid: o.iccid, costUsd: o.costUsd,
        label: o.label, reason: "QR was already downloaded to another phone, customer needed a new profile" });
      console.log("esim: замена профиля по обращению", one.id, oldNo, "→", fresh.orderId);
      support.queueMail({
        subject: "VOYO eSIM: заменили профиль клиенту, закупка ещё раз",
        text: "Человек не смог поставить QR на нужный телефон, выпустили новый профиль.\n\n" +
          "Клиент: " + (o.email || one.contact || "—") + "\nПакет: " + (o.label || "—") + "\n" +
          "Было: " + oldNo + "\nСтало: " + fresh.orderId + "\n" +
          "Старый профиль отозван, деньги за него поставщик не возвращает: расход $" + (o.costUsd || "?") + ".",
      });
      support.flushQueue(opts && opts.sendMail).catch(() => {});
      if (rec.email && opts && opts.sendMail) {
        const cust = getCustomer(rec.custKey || rec.email, false);
        const L = readyLetter(rec, [{ myUrl: rec.myUrl }], cust && cust.refCode);
        opts.sendMail({ to: rec.email, subject: "VOYO mobile: новый QR для вашей eSIM", html: L.html, text: L.text })
          .catch((e) => console.error("esim reissue mail:", e.message));
      }
      res.json({ success: true, url: rec.myUrl });
    } catch (e) {
      console.error("esim reissue:", e.message);
      res.status(500).json({ success: false, message: e.message });
    }
  });

  // заявка на возврат: сначала проверяем у поставщика, что пакет не тронут
  app.post("/esim/api/case/:id/refund", express.json({ limit: "32kb" }), async (req, res) => {
    try {
      const all = readJson(HELP_FILE, []);
      const one = all.find((x) => x.id === String(req.params.id));
      if (!one) return res.status(404).json({ success: false });
      const o = (await caseOrders(one)).find((x) => x.id === String((req.body || {}).order || ""));
      if (!o) return res.status(404).json({ success: false, message: "заказ не найден" });
      let used = true;
      try {
        const u = await providerFor(o.mmOrderId).getUsage(o.mmOrderId);
        const packs = (u && u.packages) || [];
        const total = packs.reduce((a, x) => a + x.totalMb, 0);
        const left = packs.reduce((a, x) => a + x.remainingMb, 0);
        used = packs.some((x) => x.activatedAt) || left < total;
      } catch (_) {}
      if (used) return res.json({ success: false, message: "пакет уже активирован" });
      one.refundAsked = Date.now(); one.refundOrder = o.id; writeJson(HELP_FILE, all);
      if (agentLive()) {   // 16.12.2026: возврат по правилам оформляет робот поддержки (аннулирование, заявка Кате в одну кнопку)
        setTimeout(() => {
          agent.handleCase(one.id, "клиент нажал кнопку «вернуть деньги» по заказу " + o.id + ", пакет по данным поставщика не активирован", (fail) => {
            console.error("esim агент: возврат " + one.id + " — " + fail); refundMail(); })
            .then((took) => { if (!took) refundMail(); }).catch(() => refundMail());
        }, 5000);
        return res.json({ success: true });
      }
      refundMail();
      res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
    function refundMail() {
      const all = readJson(HELP_FILE, []), one = all.find((x) => x.id === String(req.params.id));
      const o = readJson(ORDERS_FILE, []).find((x) => x.id === String((req.body || {}).order || ""));
      if (!one || !o) return;
      support.queueMail({
        subject: "VOYO eSIM: просят возврат по заказу " + o.id,
        text: "Человек просит вернуть деньги, пакет НЕ активирован.\n\n" +
          "Заказ: " + o.id + "\nПакет: " + (o.label || "—") + "\nСумма: " + (o.payTotalRub || o.priceRub) + " ₽\n" +
          "Поставщик: " + (o.src || "—") + " " + (o.mmOrderId || "") + "\nКонтакт: " + (one.contact || "—") + "\n\n" +
          "Порядок (правило Андрея 01.12.2026): 1) отменить пакет у поставщика — POST /esim/api/sup/annul {order: \"" + o.id + "\", reason: \"клиент просит возврат\"}; " +
          "2) дождаться возврата от поставщика (supplierRefund.state = Refunded; eSIM Access обычно сразу, MobiMatter и TSim — после их ответа); " +
          "3) только потом вернуть деньги клиенту в Т-Банке и ответить ему — POST /esim/api/sup/mail {id: \"" + one.id + "\"}.",
      });
      support.flushQueue(opts && opts.sendMail).catch(() => {});
    }
  });

  // список обращений — для панели и для разбора
  app.get("/esim/api/help/list", (req, res) => {
    if (String(req.query.adm || "") !== ADMIN_CODE) return res.status(403).json({ success: false });
    res.json({ success: true, items: readJson(HELP_FILE, []).slice(0, 200) });
  });

  app.get("/esim/account", (req, res) => {
    res.set("Cache-Control", "no-cache");   // eSIM: каждый раз сверяется с сервером (ETag), но «назад» и повторный заход мгновенные (16.12.2026)
    res.sendFile(esimPage(req, "esim-account.html"));
  });
  // Клиент, вошедший в кабинет по телефону, не должен вводить почту второй раз.
  // Держим связку телефон → почты локально: один раз узнали (из покупки или из
  // карточки amoCRM) — дальше в amo не ходим.
  function bindLk(phone, email) {
    if (!phone || !email) return;
    const b = readJson(LKBIND_FILE, {});
    const list = b[phone] || [];
    if (list.indexOf(email) < 0) { list.unshift(email); b[phone] = list.slice(0, 5); writeJson(LKBIND_FILE, b); }
  }
  // Владеет ли посетитель ключом бонусов: открыт кабинет этой почты, почта в его ЛК визы,
  // или запрос пришёл от нашего телеграм-бота (заголовок с секретом) (16.12.2026)
  async function ownsKey(req, who, tgChatId) {
    if (!who) return false;
    const sec = process.env.ESIM_TG_SECRET || crypto.createHash("sha256").update("tg:" + (process.env.ESIM_TG_TOKEN || "")).digest("hex").slice(0, 24);
    if (tgChatId && process.env.ESIM_TG_TOKEN && String(req.headers["x-tg-secret"] || "") === sec) return true;
    if (/^tg:/.test(who)) return false;
    if (readSession(req) === who) return true;
    try { const lk = await lkEmails(req); if (lk && lk.emails.indexOf(who) >= 0) return true; } catch (_) {}
    return false;
  }
  async function lkClientOnly(req) {
    if (!(opts && opts.lkClient)) return null;
    try { const lk = await opts.lkClient(req); return lk && lk.phone ? lk : null; } catch (_) { return null; }
  }
  async function lkEmails(req) {
    if (!(opts && opts.lkClient)) return null;
    let lk = null;
    try { lk = await opts.lkClient(req); } catch (_) { return null; }
    if (!lk || !lk.phone) return null;
    const saved = (readJson(LKBIND_FILE, {})[lk.phone] || []);
    const seen = {}, all = [];
    saved.concat((lk.emails || []).map(normEmail)).forEach((e) => {
      if (e && !seen[e]) { seen[e] = 1; all.push(e); }
    });
    return { phone: lk.phone, emails: all };
  }

  app.get("/esim/api/account", async (req, res) => {
    // Вход по подписанной ссылке из письма ИЛИ по уже открытой сессии
    let email = normEmail(req.query.e), proven = false;
    if (email && checkEmailSig(email, req.query.t)) { setSession(res, email); proven = true; }
    else email = readSession(req);

    // Внутри клиентского ЛК почту не спрашиваем: берём её у кабинета (связка
    // телефон → почта). Складываем eSIM со всех почт этого человека.
    const lk = await lkEmails(req);
    let extra = [];
    if (lk) {
      // Связываем почту с кабинетом, только если она доказана В ЭТОМ запросе
      // подписанной ссылкой из письма. Старая cookie eSIM в браузере не в счёт:
      // общий компьютер или «Вход в ЛК клиента» у поддержки склеили бы чужие
      // почту и телефон навсегда (аудит 16.12.2026).
      if (email && proven) bindLk(lk.phone, email);
      const withEsims = lk.emails.filter((e) => esimsOf(e).length);
      if (!email && withEsims.length) { email = withEsims[0]; setSession(res, email); }
      extra = withEsims.filter((e) => e !== email);
    }

    // Куплено в боте на этот номер — показываем и без почты
    const cat = catalogNow();
    const byPhone = lk ? esimsOfPhone(lk.phone) : [];
    if (!email) {
      if (lk) return res.json({ success: true, lk: true, email: null, esims: enrichList(byPhone, cat), balanceRub: 0 });
      return res.status(403).json({ success: false });
    }
    const c = getCustomer(email, true);
    const invited = Object.values(loadCustomers()).filter((x) => normEmail(x.invitedBy || "") === email);
    let list = esimsOf(email).concat(byPhone), esimsEnriched = [];
    res.on("finish", () => { try { freshenExpiry(esimsEnriched); } catch (_) {} });
    extra.forEach((e) => { list = list.concat(esimsOf(e)); });
    { const seenU = {}; list = list.filter((x) => { const k = (x.url || "") + "|" + x.ts + "|" + x.label; /* продления делят url с основной eSIM: различаем по времени */ if (seenU[k]) return false; seenU[k] = 1; return true; }); }
    list.sort((a, b) => (b.ts || 0) - (a.ts || 0));
    res.json({
      success: true, email, t: signEmail(email), esims: (esimsEnriched = enrichList(list, cat)), lk: !!lk,
      balanceRub: c.balanceRub || 0,
      refCode: c.refCode,
      refLink: REF_SITE + "/?ref=" + c.refCode,   // как в письмах (аудит 17.11.2026), а не voyotravel.ru
      refBonus: REF_BONUS_RUB,
      invitedCount: invited.length,
      ledger: (c.ledger || []).slice(0, 10),
    });
  });

  // Вход в кабинет по email: клиент сменил телефон или потерял письмо.
  // Пароля нет специально — лишний барьер на покупке; ключ это почта.
  const _loginAt = new Map(); // антиспам: не чаще раза в минуту на адрес
  // Код из письма (16.12.2026, Андрей): у иконки «на экране» iPhone свои cookies, и
  // ссылка из письма открывалась в Safari — иконка так и оставалась без входа.
  // Теперь в письме ещё и 6 цифр: вводятся там, где просили вход. 15 минут, 5 попыток.
  const _loginCodes = new Map(); // email → { code, exp, tries }
  const _codeFails = new Map();  // ключ (почта или IP) → [время неудачи…], за последний час
  function codeFailsOf(k) { const now = Date.now(); const a = (_codeFails.get(k) || []).filter((t) => now - t < 3600e3); _codeFails.set(k, a); return a; }
  app.post("/esim/api/account/login", (req, res) => {
    const email = normEmail((req.body || {}).email);
    if (!validEmail(email)) return res.status(400).json({ success: false, message: "Введите корректный email." });
    if ((req.body || {}).brand === "vsc" && esimsOf(email).length) updateCustomer(email, (c) => { c.brand = "vsc"; });
    const now = Date.now(), prev = _loginAt.get(email) || 0;
    const mine = esimsOf(email);
    // Клиенту важнее понять, что он ошибся почтой, чем нам скрывать факт покупки:
    // отвечаем честно (found), но письмо шлём не чаще раза в минуту на адрес.
    if (now - prev < 60000) return res.json({ success: true, sent: mine.length > 0, found: mine.length > 0 });
    _loginAt.set(email, now);
    if (mine.length && opts && opts.sendMail) {
      const code = String(crypto.randomInt(100000, 1000000));
      _loginCodes.set(email, { code, exp: now + 15 * 60e3, tries: 0 });
      const acc = baseFor(req) + "/esim/account?e=" + encodeURIComponent(email) + "&t=" + signEmail(email) +
        ((req.body || {}).lk ? "&lk=1" : "");
      opts.sendMail({
        to: email,
        subject: "VOYO mobile: код входа " + code,
        html: '<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:520px;margin:0 auto;color:#16202e">' +
          '<p style="font-size:19px;font-weight:700;letter-spacing:-.02em;margin:0 0 6px">Вход в кабинет VOYO mobile</p>' +
          '<p style="color:#8b93a5;font-size:14px;line-height:1.6;margin:0 0 18px">У вас ' + mine.length +
          ' eSIM. Введите код на экране входа или нажмите кнопку — откроется кабинет с QR-кодами и остатком трафика.</p>' +
          '<p style="margin:0 0 18px;font-size:14px;color:#16202e">Код для входа: <b style="font-size:24px;letter-spacing:.12em">' + code + '</b>' +
          '<br/><span style="font-size:12.5px;color:#8b93a5">Действует 15 минут.</span></p>' +
          '<p style="margin:0 0 18px"><a href="' + acc + '" style="display:inline-block;background:#3589bd;color:#fff;' +
          'text-decoration:none;font-weight:700;font-size:15px;padding:13px 22px;border-radius:12px">Войти в кабинет</a></p>' +
          '<p style="font-size:12.5px;line-height:1.6;color:#8b93a5;margin:0">Ссылка постоянная — сохраните письмо. ' +
          'Если вход запрашивали не вы, просто удалите письмо.</p></div>',
        text: "Вход в кабинет VOYO mobile\n\nКод для входа: " + code + " (действует 15 минут)\n\nУ вас " + mine.length + " eSIM.\nИли откройте ссылку: " + acc +
              "\n\nСсылка постоянная — сохраните письмо.",
      }).catch((e) => console.error("esim login mail:", e.message));
    }
    res.json({ success: true, sent: mine.length > 0, found: mine.length > 0 });
  });

  app.post("/esim/api/account/code", (req, res) => {
    const email = normEmail((req.body || {}).email);
    const code = String((req.body || {}).code || "").replace(/\D/g, "");
    const ip = String(req.headers["x-real-ip"] || req.ip || "");
    // не больше 10 неверных кодов в час на почту и 30 на адрес — новый код счётчик не обнуляет
    if (codeFailsOf("e:" + email).length >= 10 || codeFailsOf("i:" + ip).length >= 30)
      return res.status(429).json({ success: false, expired: true, message: "Слишком много попыток. Попробуйте через час или войдите по ссылке из письма." });
    const r = email && _loginCodes.get(email);
    if (!r || Date.now() > r.exp) return res.status(400).json({ success: false, expired: true, message: "Код устарел. Запросите новый." });
    if (r.tries >= 5) return res.status(429).json({ success: false, expired: true, message: "Слишком много попыток. Запросите новый код." });
    if (code !== r.code) {
      r.tries++; codeFailsOf("e:" + email).push(Date.now()); codeFailsOf("i:" + ip).push(Date.now());
      return res.status(400).json({ success: false, message: "Неверный код. Проверьте цифры из письма." });
    }
    _loginCodes.delete(email);
    setSession(res, email);
    res.json({ success: true, email, t: signEmail(email) });
  });

  // Привязка почты к покупкам из телеграм-бота: там контакт — телефон, и на
  // сайте такие eSIM иначе не найти. Зовёт только наш же бот с localhost,
  // подтверждая себя секретом от токена.
  app.post("/esim/api/tg/link-email", (req, res) => {
    const secret = crypto.createHash("sha256").update("tg:" + (process.env.ESIM_TG_TOKEN || "")).digest("hex").slice(0, 24);
    if (!process.env.ESIM_TG_TOKEN || String(req.headers["x-tg-secret"] || "") !== secret) {
      return res.status(403).json({ success: false });
    }
    const b = req.body || {};
    const email = normEmail(b.email);
    const chat = String(b.tgChatId || "");
    if (!validEmail(email) || !chat) return res.status(400).json({ success: false, message: "Нужны чат и корректный email." });
    const orders = readJson(ORDERS_FILE, []);
    let n = 0;
    orders.forEach((o) => {
      if (String(o.tgChatId || "") === chat && !o.email) { o.email = email; o.custKey = email; n++; }
    });
    if (n) writeJson(ORDERS_FILE, orders.slice(0, 5000));
    // Переносим на почту всё, что человек накопил, пока был «просто чатом»:
    // бонусы, историю промокодов и тех, кого он привёл.
    const from = tgKey(chat), all = loadCustomers();
    getCustomer(email, true);
    if (all[from]) {
      updateCustomer(email, (c) => {
        c.balanceRub = Math.max(0, Math.round((c.balanceRub || 0) + (all[from].balanceRub || 0)));
        c.usedPromos = Array.from(new Set((c.usedPromos || []).concat(all[from].usedPromos || []))).slice(-50);
        c.ledger = (all[from].ledger || []).concat(c.ledger || []).slice(0, 100);
        if (!c.invitedBy && all[from].invitedBy) c.invitedBy = all[from].invitedBy;
      });
      const after = loadCustomers();
      Object.keys(after).forEach((k) => { if (String(after[k].invitedBy || "") === from) after[k].invitedBy = email; });
      delete after[from];
      saveCustomers(after);
    }
    res.json({
      success: true, linked: n,
      accountUrl: BASE_URL + "/esim/account?e=" + encodeURIComponent(email) + "&t=" + signEmail(email),
    });
  });

  // «Мои eSIM» в боте для купивших на сайте (Андрей 19.11.2026): бот спрашивает почту, мы ищем
  // по ней eSIM и шлём на эту почту код из 6 цифр. Код — чтобы по чужой почте нельзя было
  // увидеть чужие QR-коды. После кода заказы помечаются tgLinked = чат и видны в боте,
  // а eSIM, купленные в боте без почты, получают эту почту и видны на сайте.
  const tgMailCodes = new Map();   // чат → { email, code, exp, tries, sentAt, hist[] }
  const tgSecretOk = (req) => {
    const secret = crypto.createHash("sha256").update("tg:" + (process.env.ESIM_TG_TOKEN || "")).digest("hex").slice(0, 24);
    return !!process.env.ESIM_TG_TOKEN && String(req.headers["x-tg-secret"] || "") === secret;
  };
  const byMail = (o, email) => o.status === "done" && o.myUrl && normEmail(o.email || o.custKey) === email;
  app.post("/esim/api/tg/find-email", async (req, res) => {
    if (!tgSecretOk(req)) return res.status(403).json({ success: false });
    const b = req.body || {};
    const email = normEmail(b.email), chat = String(b.tgChatId || "");
    if (!validEmail(email) || !chat) return res.status(400).json({ success: false });
    const found = readJson(ORDERS_FILE, []).filter((o) => byMail(o, email)).length;
    const accountUrl = REF_SITE + "/esim/account";
    if (!found) return res.json({ success: true, found: 0, accountUrl });
    const now = Date.now(), prev = tgMailCodes.get(chat);
    const hist = ((prev && prev.hist) || []).filter((t) => now - t < 3600e3);
    if (prev && prev.email === email && now - prev.sentAt < 60e3 && now < prev.exp) return res.json({ success: true, found, sent: true });
    if (hist.length >= 5) return res.json({ success: true, found, limit: true, accountUrl });
    const code = String(crypto.randomInt(100000, 1000000));
    let ok = false;
    try {
      const r = opts && opts.sendMail ? await opts.sendMail({
        to: email,
        subject: "Код для бота VOYO mobile: " + code,
        text: "Код для бота VOYO mobile: " + code + "\n\nПришлите его в чат с ботом, и ваши eSIM появятся в разделе «Мои eSIM».\nКод действует 15 минут.\n\nЕсли вы не запрашивали код, просто проигнорируйте письмо.\n\nVOYO mobile",
        html: '<div style="font:15px/1.55 -apple-system,Segoe UI,Arial,sans-serif;color:#1c2b36;max-width:480px">' +
          "<p>Код для бота VOYO mobile:</p>" +
          '<p style="font-size:30px;font-weight:700;letter-spacing:6px;margin:6px 0 14px">' + code + "</p>" +
          "<p>Пришлите его в чат с ботом, и ваши eSIM появятся в разделе «Мои eSIM». Код действует 15 минут.</p>" +
          '<p style="color:#7a8894;font-size:13px">Если вы не запрашивали код, просто проигнорируйте письмо.</p><p>VOYO mobile</p></div>',
      }) : null;
      ok = !!(r && r.ok);
    } catch (_) { ok = false; }
    if (!ok) return res.json({ success: false, found });
    hist.push(now);
    tgMailCodes.set(chat, { email, code, exp: now + 15 * 60e3, tries: 0, sentAt: now, hist });
    res.json({ success: true, found, sent: true });
  });
  app.post("/esim/api/tg/confirm-email", (req, res) => {
    if (!tgSecretOk(req)) return res.status(403).json({ success: false });
    const b = req.body || {};
    const chat = String(b.tgChatId || ""), code = String(b.code || "").replace(/\D/g, "");
    const r = tgMailCodes.get(chat);
    if (!r || Date.now() > r.exp || r.tries >= 5) return res.json({ success: true, ok: false, reason: "expired" });
    if (code !== r.code) { r.tries++; return res.json({ success: true, ok: false, reason: r.tries >= 5 ? "expired" : "wrong" }); }
    tgMailCodes.set(chat, { hist: r.hist, sentAt: 0, exp: 0 });
    const orders = readJson(ORDERS_FILE, []);
    let n = 0, m = 0;
    orders.forEach((o) => {
      if (byMail(o, r.email) && String(o.tgChatId || "") !== chat && String(o.tgLinked || "") !== chat) { o.tgLinked = chat; n++; }
      if (String(o.tgChatId || "") === chat && !o.email) { o.email = r.email; o.custKey = r.email; m++; }
    });
    if (n || m) writeJson(ORDERS_FILE, orders.slice(0, 5000));
    getCustomer(r.email, true);
    res.json({ success: true, ok: true, linked: n, email: r.email });
  });

  // Приветственные баллы новичку бота. Идемпотентно: карточка помечается, и
  // повторный /start второй сотни не даёт.
  app.post("/esim/api/tg/welcome", (req, res) => {
    const secret = crypto.createHash("sha256").update("tg:" + (process.env.ESIM_TG_TOKEN || "")).digest("hex").slice(0, 24);
    if (!process.env.ESIM_TG_TOKEN || String(req.headers["x-tg-secret"] || "") !== secret) {
      return res.status(403).json({ success: false });
    }
    const chat = String((req.body || {}).tgChatId || "").replace(/\D/g, "");
    const who = tgKey(chat);
    if (!validKey(who)) return res.status(400).json({ success: false });
    // Отметку о подарке держим отдельно от карточки клиента: карточка может
    // переехать на почту и исчезнуть, а второй раз дарить нельзя.
    const given = readJson(TGWELCOME_FILE, {});
    const had = getCustomer(who, false);
    if (given[chat] || (had && had.welcomeBonus)) {
      return res.json({ success: true, granted: false, balanceRub: (had && had.balanceRub) || 0, bonusRub: TG_WELCOME_RUB });
    }
    given[chat] = Date.now();
    writeJson(TGWELCOME_FILE, given);
    const c = updateCustomer(who, (x) => {
      x.welcomeBonus = Date.now();
      x.balanceRub = Math.max(0, Math.round((x.balanceRub || 0) + TG_WELCOME_RUB));
      x.ledger = [{ ts: Date.now(), rub: TG_WELCOME_RUB, note: "Приветственные баллы" }].concat(x.ledger || []).slice(0, 100);
    });
    res.json({ success: true, granted: true, balanceRub: c.balanceRub, bonusRub: TG_WELCOME_RUB });
  });

  // Бонусы и рефералка для телеграм-бота: своя карточка по чату, если почты нет
  app.post("/esim/api/tg/bonus", (req, res) => {
    const secret = crypto.createHash("sha256").update("tg:" + (process.env.ESIM_TG_TOKEN || "")).digest("hex").slice(0, 24);
    if (!process.env.ESIM_TG_TOKEN || String(req.headers["x-tg-secret"] || "") !== secret) {
      return res.status(403).json({ success: false });
    }
    const b = req.body || {};
    const who = custKey(b.email, b.tgChatId);
    if (!validKey(who)) return res.status(400).json({ success: false });
    const c = getCustomer(who, true);
    const invited = Object.values(loadCustomers()).filter((x) => String(x.invitedBy || "") === who);
    res.json({
      success: true, balanceRub: c.balanceRub || 0, refCode: c.refCode,
      refBonus: REF_BONUS_RUB, invitedCount: invited.length,
      maxShare: MAX_BONUS_SHARE, ledger: (c.ledger || []).slice(0, 5),
    });
  });

  // Кто я сейчас (для шапки страниц)
  // Оценки VSC на Яндекс Картах для синей плашки витрины (Андрей 16.12.2026: «чтобы цифра
  // увеличивалась сама»). Берём из публичного виджета отзывов московского офиса раз в 6 часов;
  // сбой или странный ответ — оставляем прошлое значение, плашка никогда не пустеет.
  const YA_ORG = process.env.ESIM_YA_ORG || "237552272856";
  const RATING_FILE = path.join(DIR, "ya-rating.json");
  let _rating = readJson(RATING_FILE, null) || { score: 5, count: 1374, ts: 0 };
  async function refreshRating() {
    try {
      const r = await axios.get("https://yandex.ru/maps-reviews-widget/" + YA_ORG + "?comments",
        { timeout: 15000, responseType: "text", transformResponse: [(d) => d], headers: { "User-Agent": "Mozilla/5.0" } });
      const html = String(r.data || "").replace(/&nbsp;|\u00a0/g, " ");
      const c = /(\d[\d ]{0,8})\s*оцен/.exec(html), sc = /mini-badge__stars-count"[^>]*>\s*([0-9][,.][0-9])/.exec(html);
      const count = c ? Number(c[1].replace(/\D/g, "")) : 0, score = sc ? Number(sc[1].replace(",", ".")) : 0;
      if (count >= 100 && count >= (_rating.count || 0) * 0.8 && score >= 1 && score <= 5) {
        _rating = { score, count, ts: Date.now() }; writeJson(RATING_FILE, _rating);
      } else console.error("esim рейтинг Яндекса: не разобрал ответ (" + count + ", " + score + ")");
    } catch (e) { console.error("esim рейтинг Яндекса:", e.message); }
  }
  setTimeout(refreshRating, 30e3).unref();
  setInterval(refreshRating, 6 * 3600e3).unref();
  app.get("/esim/api/rating", (req, res) => {
    res.set("Cache-Control", "public, max-age=600");
    res.json({ success: true, score: _rating.score, count: _rating.count });
  });

  app.get("/esim/api/session", (req, res) => {
    const email = readSession(req);
    res.json({ success: true, email, esims: email ? esimsOf(email) : [] });
  });

  app.get("/esim/logout", (req, res) => { clearSession(res); res.redirect("/esim"); });

  // ═══ Админка промокодов и рефералки: /esim_ref_admin ═══
  app.get("/esim_ref_admin", (req, res) => {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate");
    res.sendFile(esimPage(req, "esim-ref-admin.html"));
  });
  app.get("/esim/api/ref-admin", (req, res) => {
    if (String(req.query.adm || "") !== ADMIN_CODE) return res.status(403).json({ success: false });
    const promosRaw = loadPromos();
    // коды агентств из рассылки (17.11) без применений не выводим — их ~1 900; сработавшие видны
    const promos = Object.entries(promosRaw).filter(([, v]) => !(v && v.partner && v.partner.email && !(v.uses > 0))).map(([code, v]) => ({
      code, rub: v.rub, pct: v.pct || 0, firstOnly: !!v.firstOnly, oncePerUser: v.oncePerUser !== false,
      uses: v.uses || 0, maxUses: v.maxUses || null,
      active: v.active !== false, note: v.note || "", ts: v.ts || null,
    })).sort((a, b) => (b.ts || 0) - (a.ts || 0));
    const custAll = loadCustomers();
    const orders = readJson(ORDERS_FILE, []);
    const customers = Object.values(custAll).map((c) => ({
      email: c.email, refCode: c.refCode, balanceRub: c.balanceRub || 0,
      invitedBy: c.invitedBy || null, ts: c.ts || null,
      invitedCount: Object.values(custAll).filter((x) => normEmail(x.invitedBy || "") === normEmail(c.email)).length,
      orders: orders.filter((o) => o.email === c.email && o.status === "done").length,
    })).sort((a, b) => (b.balanceRub - a.balanceRub) || (b.ts || 0) - (a.ts || 0));
    res.json({
      success: true, promos, customers,
      stats: {
        promoUses: promos.reduce((s2, x) => s2 + x.uses, 0),
        customers: customers.length,
        invited: customers.filter((c) => c.invitedBy).length,
        balanceTotal: customers.reduce((s2, c) => s2 + c.balanceRub, 0),
        spent: orders.filter((o) => o.status === "done").reduce((s2, o) => s2 + (o.balanceUsed || 0), 0),
      },
    });
  });
  app.post("/esim/api/ref-admin/promo", (req, res) => {
    if (String(req.query.adm || "") !== ADMIN_CODE) return res.status(403).json({ success: false });
    const b = req.body || {};
    const code = String(b.code || "").trim().toUpperCase();
    if (!code) return res.status(400).json({ success: false });
    const all = loadPromos();
    if (b.off) { if (all[code]) all[code].active = false; }
    else {
      const pct = Math.max(0, Math.min(100, parseInt(b.pct, 10) || 0));
      all[code] = {
        rub: (b.cost || pct) ? 0 : Math.max(1, parseInt(b.rub, 10) || REF_BONUS_RUB),
        pct: b.cost ? 0 : (pct || 0), cost: !!b.cost,
        firstOnly: !!b.firstOnly, oncePerUser: b.oncePerUser !== false, active: true,
        uses: (all[code] && all[code].uses) || 0,
        maxUses: parseInt(b.max, 10) || null,
        // срок акции переживает правку кода из админки
        from: b.from || (all[code] && all[code].from) || undefined,
        to: b.to || (all[code] && all[code].to) || undefined,
        note: String(b.note || "").slice(0, 80), ts: (all[code] && all[code].ts) || Date.now(),
      };
    }
    writeJson(PROMOS_FILE, all);
    res.json({ success: true });
  });

  // Промокоды: создать/выключить/посмотреть. Только с админ-кодом.
  app.get("/esim/promo", (req, res) => {
    if (String(req.query.adm || "") !== ADMIN_CODE) return res.status(403).send("Нет доступа.");
    const all = loadPromos();
    const code = String(req.query.code || "").trim().toUpperCase();
    if (code) {
      if (String(req.query.off || "") === "1") {
        if (all[code]) { all[code].active = false; writeJson(PROMOS_FILE, all); }
      } else {
        // Скидка либо в рублях (rub), либо процентом (pct) — процент считается
        // от цены пакета в checkPromo.
        const pct = Math.min(90, Math.max(0, parseInt(req.query.pct, 10) || 0));
        all[code] = {
          rub: pct ? 0 : Math.max(0, parseInt(req.query.rub, 10) || REF_BONUS_RUB),
          pct: pct || undefined,
          active: true, uses: (all[code] && all[code].uses) || 0,
          maxUses: parseInt(req.query.max, 10) || null,
          to: String(req.query.to || "").slice(0, 10) || undefined,
          note: String(req.query.note || "").slice(0, 80), ts: Date.now(),
        };
        writeJson(PROMOS_FILE, all);
      }
    }
    res.set("Content-Type", "text/html; charset=utf-8");
    const _allP = loadPromos();
    const _quiet = (v) => !!(v && v.partner && v.partner.email && !(v.uses > 0));   // агентства из рассылки 17.11 без применений
    const _outreach = Object.values(_allP).filter(_quiet).length;   // агентства из рассылки 17.11
    const rows = (_outreach ? '<tr><td colspan="5" style="color:#888">+ ' + _outreach + ' кодов агентств из рассылки без применений (кабинеты voyomobile.ru/p/…), в список не выводятся</td></tr>' : "") +
      Object.entries(_allP).filter(([, v]) => !_quiet(v)).map(([k, v]) =>
      "<tr><td><b>" + esc(k) + "</b></td><td>" + (v.pct ? "−" + v.pct + " %" : v.rub + " ₽") + "</td><td>" + (v.active === false ? "выключен" : "активен") +
      "</td><td>" + (v.uses || 0) + (v.maxUses ? " / " + v.maxUses : "") + "</td><td>" + esc(v.note || "") + "</td></tr>").join("");
    res.send('<meta name="viewport" content="width=device-width,initial-scale=1"/>' +
      '<body style="font-family:-apple-system,sans-serif;padding:24px;line-height:1.6;max-width:760px;margin:0 auto">' +
      "<h2>Промокоды VOYO mobile</h2>" +
      '<table cellpadding="8" style="border-collapse:collapse;width:100%;font-size:14px">' +
      "<tr style=\"text-align:left;color:#888\"><th>Код</th><th>Скидка</th><th>Статус</th><th>Использован</th><th>Заметка</th></tr>" +
      (rows || '<tr><td colspan="5" style="color:#888">Пока нет ни одного</td></tr>') + "</table>" +
      '<p style="color:#888;font-size:13px;margin-top:22px">Создать или изменить:<br/>' +
      "<code>/esim/promo?adm=КОД&amp;code=VOYO100&amp;rub=100</code> — скидка в рублях<br/>" +
      "<code>/esim/promo?adm=КОД&amp;code=BONUS10&amp;pct=10</code> — скидка процентом<br/>" +
      "необязательно: <code>&amp;max=500</code> (лимит использований), <code>&amp;to=2026-12-31</code>, <code>&amp;note=текст</code><br/>" +
      "Выключить: <code>/esim/promo?adm=КОД&amp;code=VOYO100&amp;off=1</code></p></body>");
  });

  // Служебное: состояние провайдера и кошелька (для админки/сторожа депозита)
  app.get("/esim/api/health", async (req, res) => {
    if (String(req.query.adm || "") !== ADMIN_CODE) return res.status(403).json({ success: false });
    const out = { success: true, provider: provider.name, ready: provider.ready(), markup: markupLabel(), minRub: MIN_RUB };
    if (provider.ready()) { try { out.balance = await provider.getBalance(); } catch (e) { out.balanceError = e.message; } }
    out.ea = { mode: eaMode(), on: esimaccess.ready(), plans: ((loadEaCatalog() || {}).products || []).length,
      shown: (await getEaProducts(false)).length, reserveUsd: EA_RESERVE_USD };
    if (esimaccess.ready() || process.env.ESIMACCESS_ACCESS_CODE) {
      try { out.ea.balance = await esimaccess.getBalance(); } catch (e) { out.ea.balanceError = e.message; }
    }
    out.tsim = { on: tsim.ready(), plans: ((loadTsimCatalog() || {}).products || []).length,
      shown: (await getTsimProducts(false)).length, minRub: TSIM_MIN_RUB, reserveUsd: TSIM_RESERVE_USD, ...tsim.getBalance() };
    const orders = readJson(ORDERS_FILE, []);
    out.interest = orders.length;
    res.json(out);
  });

  // ═══ Напоминания клиентам: срок и остаток трафика ═══
  // Раз в несколько часов спрашиваем у поставщика остаток по каждой выданной
  // eSIM. Письмо каждого типа уходит один раз — отметки в .esim/notify.json.
  function esimsToWatch() {
    const orders = readJson(ORDERS_FILE, []).filter((o) => o.status === "done" && o.mmOrderId);
    const byEsim = new Map();
    // Идём от старых к новым, чтобы в карточке остался самый свежий email и ссылка
    orders.slice().reverse().forEach((o) => {
      const id = o.parentOrderId || o.mmOrderId;
      byEsim.set(id, { esimId: id, email: o.email, label: o.label, myUrl: o.myUrl, productId: o.productId,
                       tgChatId: o.tgChatId || null });
    });
    // Достучаться нужно хоть куда-то: почтой или в телеграм-чат покупателя
    return Array.from(byEsim.values()).filter((x) => x.myUrl && (x.email || x.tgChatId));
  }

  async function hasTopups(productId) {
    try {
      const cat = await getCatalog(false);
      const main = (cat.products || []).find((x) => x.id === productId);
      if (!main) return false;
      if (main.topup) return true;
      return !!main.familyId && (cat.addons || []).some((a) => a.familyId === main.familyId);
    } catch (_) { return false; }
  }

  // Шаги «в сети, а интернета нет» — те же, что в боте (tgbot.js, kind noNet)
  const NO_NET_STEPS = [
    "Настройки → Сотовая связь → линия eSIM: включите «Роуминг данных».",
    "Там же, в пункте «Сотовые данные», выберите линию eSIM.",
    "Включите режим полёта на 15 секунд и выключите.",
  ];
  // №13 бэклога (16.12.2026): через 2–3 дня после подключения — «Интернет работает? 1–5».
  // Ссылка открывает страницу, оценку записывает скрипт на ней: почтовые сканеры ссылок оценку не ставят.
  function worksLetter(item, label) {
    const base = (/^https?:\/\/[^/]+/.exec(item.myUrl || "") || [BASE_URL])[0];
    const link = (v) => base + "/esim/rate?o=" + encodeURIComponent(item.esimId) + "&t=" + signOrder("rate:" + item.esimId) + "&v=" + v;
    const btn = (v) => '<a href="' + link(v) + '" style="display:inline-block;width:44px;height:44px;line-height:44px;margin:0 3px;border-radius:12px;background:' +
      (v >= 4 ? "#e6f6ec;color:#167a3e" : v === 3 ? "#fff4df;color:#9a6200" : "#fdeaea;color:#b42318") + ';text-decoration:none;font-weight:800;font-size:18px;text-align:center">' + v + "</a>";
    return {
      subject: "VOYO mobile: интернет работает?",
      html: '<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:520px;margin:0 auto;color:#16202e">' +
        '<p style="font-size:19px;font-weight:700;letter-spacing:-.02em;margin:0 0 6px">Интернет работает?</p>' +
        '<p style="color:#8b93a5;font-size:14px;margin:0 0 14px">' + esc(label) + "</p>" +
        '<p style="font-size:14.5px;line-height:1.6;margin:0 0 12px">Оцените в одно касание: 5 — всё отлично, 1 — не работает.</p>' +
        '<p style="margin:0 0 14px;white-space:nowrap">' + [1, 2, 3, 4, 5].map(btn).join("") + "</p>" +
        '<p style="font-size:13.5px;line-height:1.6;color:#3a4356;margin:0 0 14px">Поставите 1–3: сразу посмотрим вашу eSIM и напишем, как исправить.</p>' +
        '<p style="font-size:12px;color:#a6adbd;margin:16px 0 0">VOYO mobile · интернет в поездке</p></div>',
      text: "Интернет работает? " + label + "\n\nОцените: 5 — всё отлично, 1 — не работает.\n" + [5, 4, 3, 2, 1].map((v) => v + ": " + link(v)).join("\n"),
    };
  }
  function noNetLetter(item, label) {
    const acc = BASE_URL + "/esim/account?e=" + encodeURIComponent(item.email) + "&t=" + signEmail(item.email);
    return {
      subject: "VOYO mobile: eSIM в сети, а интернета нет?",
      html: '<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:520px;margin:0 auto;color:#16202e">' +
        '<p style="font-size:19px;font-weight:700;letter-spacing:-.02em;margin:0 0 6px">eSIM в сети, а интернета нет?</p>' +
        '<p style="color:#8b93a5;font-size:14px;margin:0 0 16px">' + esc(label) + '</p>' +
        '<p style="font-size:14.5px;line-height:1.6;margin:0 0 10px">Ваша eSIM подключилась к сети, но интернет через неё пока не шёл. Обычно дело в одной настройке:</p>' +
        '<ol style="font-size:14.5px;line-height:1.6;margin:0 0 14px;padding-left:20px">' + NO_NET_STEPS.map((s) => "<li>" + esc(s) + "</li>").join("") + '</ol>' +
        // картинка переключателя для iPhone и Android (16.12.2026, пункт 10: «включите роуминг данных» понятно не всем)
        '<p style="margin:0 0 14px;text-align:center"><img src="' + BASE_URL + '/esim_roaming.png" width="300" alt="Где включить «Роуминг данных» на iPhone и Android" style="width:300px;max-width:100%;height:auto;border-radius:14px;border:0"></p>' +
        '<p style="font-size:13.5px;line-height:1.6;color:#3a4356;margin:0 0 14px">Интернет уже работает: просто не обращайте внимания. Не помогло: напишите в чат на странице eSIM, поможем.</p>' +
        '<p style="margin:0 0 16px"><a href="' + item.myUrl + '" style="display:inline-block;background:#3589bd;color:#fff;text-decoration:none;font-weight:700;font-size:15px;padding:12px 20px;border-radius:12px">Открыть мою eSIM</a></p>' +
        '<p style="font-size:13px;color:#8b93a5;margin:0">Все ваши eSIM: <a href="' + acc + '" style="color:#3589bd">личный кабинет</a></p>' +
        '<p style="font-size:12px;color:#a6adbd;margin:16px 0 0">VOYO mobile · интернет в поездке</p></div>',
      text: "eSIM в сети, а интернета нет? " + label + "\n\nВаша eSIM подключилась к сети, но интернет через неё пока не шёл. Обычно дело в одной настройке:\n" +
        NO_NET_STEPS.map((s, i) => (i + 1) + ". " + s).join("\n") +
        "\n\nИнтернет уже работает: просто не обращайте внимания. Не помогло: напишите в чат на странице eSIM, поможем.\nМоя eSIM: " + item.myUrl,
    };
  }

  function notifyLetter({ kind, item, left, total, days, canTopup }) {
    const isData = kind === "lowData";
    const cta = isData ? (canTopup ? "Докупить гигабайты" : "Купить ещё eSIM")
                       : (canTopup ? "Продлить пакет" : "Купить новый пакет");
    const link = canTopup ? item.myUrl : (BASE_URL + "/esim");
    const title = isData
      ? "Интернет почти закончился"
      : (days <= 0 ? "Пакет заканчивается сегодня" : "Пакет заканчивается через " + days + " " + (days === 1 ? "день" : "дня"));
    // 09.12.2026, Андрей: короче и без «при активном интернете это меньше дня»; без длинных тире; название пакета по-русски
    const body = isData
      ? ("Осталось " + left + " из " + total + ". " +
         (canTopup ? "Докупите гигабайты: они добавятся на эту же eSIM, переустанавливать ничего не нужно."
                   : "На этом тарифе трафик не добавить, но можно взять ещё одну eSIM."))
      : ((days <= 0 ? "Сегодня последний день пакета. " : "Через " + days + " " + (days === 1 ? "день" : "дня") + " пакет перестанет работать. ") +
         (canTopup ? "Продлите его: добавятся и дни, и гигабайты на этой же eSIM."
                   : "Продлить этот тариф нельзя. Если поездка продолжается, возьмите новый пакет."));
    let ruLabel = item.label || "";
    try { ruLabel = (planOfOrders([item])[0] || {}).text || ruLabel; } catch (_) {}
    return {
      subject: "VOYO mobile: " + (isData ? "интернет почти закончился" : title.toLowerCase()),
      html: '<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:520px;margin:0 auto;color:#16202e">' +
        '<p style="font-size:19px;font-weight:700;letter-spacing:-.02em;margin:0 0 6px">' + esc(title) + '</p>' +
        '<p style="color:#8b93a5;font-size:14px;line-height:1.6;margin:0 0 6px">' + esc(ruLabel) + '</p>' +
        '<p style="font-size:14.5px;line-height:1.6;margin:0 0 18px">' + esc(body) + '</p>' +
        '<p style="margin:0 0 18px"><a href="' + link + '" style="display:inline-block;background:#3589bd;color:#fff;' +
        'text-decoration:none;font-weight:700;font-size:15px;padding:13px 22px;border-radius:12px">' + cta + '</a></p>' +
        '<p style="font-size:12.5px;color:#8b93a5;margin:0">Остаток и QR всегда здесь: <a href="' + item.myUrl + '" style="color:#3589bd">моя eSIM</a></p>' +
        '<p style="font-size:12px;color:#a6adbd;margin:16px 0 0">VOYO mobile · интернет в поездке</p></div>',
      text: title + "\n\n" + ruLabel + "\n" + body + "\n\n" + cta + ": " + link,
    };
  }


  // ═══ Брошенная оплата ═══════════════════════════════════════════════════
  // Человек выбрал пакет, дошёл до банка и не заплатил: карту отбили, закрыл
  // окно СБП, отвлёкся. Такие заказы не видел никто — за неделю их набежало на
  // 7,6 тыс. ₽ (17.09.2026). Теперь через полчаса клиенту уходит письмо с
  // разовым промокодом и ссылкой на тот же пакет, а через два часа о заказе
  // узнаёт директор.
  const ABANDON_AFTER_MS = Number(process.env.ESIM_ABANDON_AFTER_MIN || 30) * 60000;
  const ABANDON_ADMIN_MS = Number(process.env.ESIM_ABANDON_ADMIN_MIN || 120) * 60000;
  const ABANDON_MAX_MS = 36 * 3600 * 1000;   // старее — догонять уже неловко
  const ABANDON_PROMO = String(process.env.ESIM_ABANDON_PROMO || "BONUS10").toUpperCase();
  const ABANDON_TO = process.env.ESIM_ABANDON_TO || "director@visa-sc.ru";
  // 16.12.2026 (Андрей): WhatsApp из писем убран, у поддержки его нет — только чат, бот и почта
  // Telegram помощи по eSIM — наш бот (кнопка «Поддержка»), а не @vsc_operator визового центра: там eSIM не
  // отвечают (21.10.2026: клиентка писала туда с 9.10 без ответа). Решение Андрея.
  const HELP_TG = "https://t.me/" + (process.env.ESIM_TG_USERNAME || "esimvoyo_bot");

  // Что сказал банк: NEW/FORM_SHOWED — до оплаты не дошёл, REJECTED/AUTH_FAIL —
  // карту не пропустили, DEADLINE_EXPIRED — форма протухла.
  const BANK_PAID = ["CONFIRMED", "AUTHORIZED", "PARTIAL_REFUNDED", "REFUNDED"];
  function bankWhy(st) {
    if (st === "REJECTED" || st === "AUTH_FAIL") return "declined";
    if (st === "DEADLINE_EXPIRED") return "expired";
    return "left";
  }

  // 17.12.2026 (Андрей): промокод действует на пакеты от MIN_PAY_RUB (100 ₽). Раньше письмо по пакету за 69 ₽
  // обещало «выйдет в 62 ₽», а сайт код не принимал. Теперь по дешёвому пакету — просто «вернуться к заказу»,
  // а код дарим на следующую покупку от 100 ₽.
  // o._promoRub — сколько клиент заплатит с промокодом, посчитано тем же расчётом, что и на сайте
  // (пол 100 ₽ и пол по себестоимости). 0 — код к этому пакету не применится: письмо без скидки к заказу.
  const abandonCheap = (o) => (Number(o.priceRub || 0) > 0 && Number(o.priceRub) < MIN_PAY_RUB) || o._promoRub === 0;
  async function abandonPromoRub(o) {
    try {
      const [cat, rate] = await Promise.all([getCatalog(false), usdRate()]);
      const found = findProduct(cat, String(o.productId || ""));
      if (!found || !(Number(o.priceRub) > 0)) return null;
      const calc = priceWithDiscounts({ listPrice: Number(o.priceRub), costRub: costFor(found.item, rate),
        email: o.custKey || o.email || "", promoCode: ABANDON_PROMO, channel: o.tgChatId ? "tg" : "site" });
      return calc.promoCode && calc.discountRub > 0 ? Number(o.priceRub) - calc.discountRub : 0;
    } catch (_) { return null; }
  }
  function abandonLink(o) {
    return (o.base || BASE_URL) + "/esim?p=" + encodeURIComponent(o.productId) +
      (abandonCheap(o) ? "" : "&promo=" + ABANDON_PROMO) + "&utm_source=voyo_letter&utm_medium=email&utm_campaign=esim_abandon";
  }

  function abandonLetter(o, why) {
    const link = abandonLink(o);
    const title = why === "declined" ? "Банк не пропустил оплату" : "Вы не завершили оплату eSIM";
    const lead = why === "declined"
      ? "Карта не прошла — так бывает с лимитами и подтверждением по SMS. Заказ мы сохранили: попробуйте ещё раз этой же картой, другой картой или по СБП."
      : (why === "expired"
        ? "Страница оплаты закрылась раньше, чем прошёл платёж. Заказ мы сохранили — открыть его можно в один клик."
        : "Пакет выбран, но оплата так и не прошла. Заказ мы сохранили — вернуться к нему можно в один клик.");
    const price = o.priceRub ? String(o.priceRub) + " ₽" : "";
    const disc = o._promoRub > 0 ? String(o._promoRub) + " ₽"
      : o.priceRub ? String(Math.max(MIN_PAY_RUB, Math.round(o.priceRub * 0.9))) + " ₽" : "";
    if (abandonCheap(o)) return abandonLetterCheap(o, title, lead, link, price);
    return {
      subject: "VOYO mobile: завершите оплату — дарим промокод на 10%",
      html: '<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:520px;margin:0 auto;color:#16202e">' +
        '<p style="font-size:19px;font-weight:700;letter-spacing:-.02em;margin:0 0 6px">' + esc(title) + '</p>' +
        '<p style="color:#8b93a5;font-size:14px;line-height:1.6;margin:0 0 14px">' + esc(o.label || "eSIM") +
        (price ? ' · ' + price : '') + '</p>' +
        '<p style="font-size:14.5px;line-height:1.6;margin:0 0 16px">' + esc(lead) + '</p>' +
        '<div style="background:#f2f8fc;border:1px solid #d9e9f4;border-radius:14px;padding:16px 18px;margin:0 0 18px">' +
        '<p style="font-size:14.5px;line-height:1.6;margin:0 0 8px">И чтобы не откладывать — дарим промокод на <b>−10%</b> к этому заказу:</p>' +
        '<p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:22px;font-weight:700;' +
        'letter-spacing:.06em;margin:0 0 8px;color:#16202e">' + esc(ABANDON_PROMO) + '</p>' +
        '<p style="font-size:13px;color:#6b748a;line-height:1.55;margin:0">Промокод разовый' +
        (disc ? ' — пакет выйдет в ' + disc : '') + '. По кнопке ниже он подставится сам.</p></div>' +
        '<p style="margin:0 0 18px"><a href="' + link + '" style="display:inline-block;background:#3589bd;color:#fff;' +
        'text-decoration:none;font-weight:700;font-size:15px;padding:13px 22px;border-radius:12px">' + (disc ? 'Оплатить ' + disc : 'Оплатить со скидкой') + '</a></p>' +
        '<p style="font-size:13.5px;line-height:1.6;color:#3a4356;margin:0 0 14px">Оплата картой российского банка или по СБП, ' +
        'QR-код придёт сразу после оплаты. Интернет включится за минуту.</p>' +
        '<p style="font-size:13.5px;line-height:1.6;color:#3a4356;margin:0 0 6px">Если возникли сложности — напишите нам, поможем: ' +
        '<a href="' + HELP_TG + '" style="color:#3589bd;font-weight:600">Telegram-бот</a> или ответьте на это письмо</p>' +
        '<p style="font-size:12px;color:#a6adbd;margin:18px 0 0">VOYO mobile · интернет в поездке</p></div>',
      text: title + "\n\n" + (o.label || "eSIM") + (price ? " · " + price : "") + "\n" + lead +
        "\n\nПромокод на −10%: " + ABANDON_PROMO + " (разовый" + (disc ? ", пакет выйдет в " + disc : "") + ")" +
        "\nОплатить: " + link +
        "\n\nЕсли возникли сложности, напишите нам: Telegram-бот " + HELP_TG + " или ответьте на это письмо",
    };
  }

  function abandonLetterCheap(o, title, lead, link, price) {
    const min = String(MIN_PAY_RUB) + " ₽";
    return {
      subject: "VOYO mobile: завершите оплату eSIM",
      html: '<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:520px;margin:0 auto;color:#16202e">' +
        '<p style="font-size:19px;font-weight:700;letter-spacing:-.02em;margin:0 0 6px">' + esc(title) + '</p>' +
        '<p style="color:#8b93a5;font-size:14px;line-height:1.6;margin:0 0 14px">' + esc(o.label || "eSIM") +
        (price ? ' · ' + price : '') + '</p>' +
        '<p style="font-size:14.5px;line-height:1.6;margin:0 0 18px">' + esc(lead) + '</p>' +
        '<p style="margin:0 0 20px"><a href="' + link + '" style="display:inline-block;background:#3589bd;color:#fff;' +
        'text-decoration:none;font-weight:700;font-size:15px;padding:13px 22px;border-radius:12px">Вернуться к оплате' + (price ? ' · ' + price : '') + '</a></p>' +
        '<div style="background:#f2f8fc;border:1px solid #d9e9f4;border-radius:14px;padding:16px 18px;margin:0 0 18px">' +
        '<p style="font-size:14.5px;line-height:1.6;margin:0 0 8px">А это подарок на следующую поездку: промокод <b>−10%</b> на любой пакет от ' + min + ':</p>' +
        '<p style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:22px;font-weight:700;' +
        'letter-spacing:.06em;margin:0 0 8px;color:#16202e">' + esc(ABANDON_PROMO) + '</p>' +
        '<p style="font-size:13px;color:#6b748a;line-height:1.55;margin:0">Разовый. Введите его при оплате пакета от ' + min + '.</p></div>' +
        '<p style="font-size:13.5px;line-height:1.6;color:#3a4356;margin:0 0 14px">Оплата картой российского банка или по СБП, ' +
        'QR-код придёт сразу после оплаты. Интернет включится за минуту.</p>' +
        '<p style="font-size:13.5px;line-height:1.6;color:#3a4356;margin:0 0 6px">Если возникли сложности — напишите нам, поможем: ' +
        '<a href="' + HELP_TG + '" style="color:#3589bd;font-weight:600">Telegram-бот</a> или ответьте на это письмо</p>' +
        '<p style="font-size:12px;color:#a6adbd;margin:18px 0 0">VOYO mobile · интернет в поездке</p></div>',
      text: title + "\n\n" + (o.label || "eSIM") + (price ? " · " + price : "") + "\n" + lead +
        "\n\nВернуться к оплате: " + link +
        "\n\nПодарок на следующую поездку: промокод " + ABANDON_PROMO + " (−10%, разовый) на любой пакет от " + min + "." +
        "\n\nЕсли возникли сложности, напишите нам: Telegram-бот " + HELP_TG + " или ответьте на это письмо",
    };
  }

  function abandonAdminLetter(o, why, st) {
    const whyRu = why === "declined" ? "банк отклонил платёж (" + (st || "—") + ")"
      : why === "expired" ? "форма оплаты протухла (DEADLINE_EXPIRED)"
      : "до оплаты не дошёл (" + (st || "—") + ")";
    return {
      to: ABANDON_TO,
      subject: "VOYO eSIM: ❌ НЕ ОПЛАЧЕНО " + (o.priceRub || "—") + " ₽ · " + (o.label || "—"),
      text: "Заказ висит без оплаты больше двух часов.\n\nЧто случилось: " + whyRu +
        "\nПакет: " + (o.label || "—") +
        "\nСумма: " + (o.priceRub || "—") + " ₽" +
        (o.discountRub ? " (скидка " + o.discountRub + " ₽" + (o.promoCode ? ", промокод " + o.promoCode : "") + ")" : "") +
        "\nТелефон: " + (o.phone || "—") +
        "\nEmail: " + (o.email || "—") +
        (o.tgChatId ? "\nТелеграм-бот, чат " + o.tgChatId : "\nИсточник: " + adsource.describeAds(o.ads)) +
        (o.tgChatId ? "" : "\nЯзык телефона: " + (o.lang || "—")) +
        "\nЗаказ создан: " + adsource.mskTime(o.ts) + " МСК" +
        "\nВнутренний номер: " + o.id +
        "\n\nКлиенту " + (o.abandonMail > 0 ? "письмо с промокодом " + ABANDON_PROMO + " уже ушло."
          : "письмо не отправляли (нет почты или уже писали сегодня).") +
        (o.email ? "\nНаписать: " + o.email : "") +
        (o.phone ? "\nПозвонить: " + o.phone : ""),
    };
  }

  // Свои же ящики: тестовые заказы с них делали мы, догонять их письмами незачем
  function ourOwnEmail(e) { return /@(voyotravel\.ru|voyovoyo\.ru|voyomobile\.(ru|com)|visa-sc\.(ru|com))$/i.test(String(e || "")); }

  let _abandonRunning = false;
  // opt.all — разовый прогон по всем заказам без оплаты, а не только за последние
  // полтора суток (например, когда решили догнать накопившиеся).
  async function runAbandoned(opt) {
    if (_abandonRunning || !tbank.ready() || !(opts && opts.sendMail)) return;
    _abandonRunning = true;
    let mails = 0;
    try {
      const orders = readJson(ORDERS_FILE, []);
      const now = Date.now();
      // кому уже писали за сутки — второй раз не пишем, даже если заказов несколько
      const wroteTo = new Set();
      orders.forEach((o) => {
        if (o.abandonMail > 0 && now - o.abandonMail < 24 * 3600 * 1000) wroteTo.add(o.custKey || o.email);
      });
      // Оплаченный позже заказ мог потом стать «canceled» (вернули деньги, отменили
      // eSIM) — человек всё равно дошёл до оплаты, так что смотрим и на paidAt (02.10.2026)
      const paidAfter = (o) => orders.some((x) => (x.custKey || x.email) === (o.custKey || o.email) &&
        (x.paidAt || x.status === "done" || x.status === "fulfilling") && x.ts >= o.ts - 5 * 60000);

      let changed = false;
      for (const o of orders) {
        if (o.status !== "pending" || !o.paymentId) continue;
        const age = now - (o.ts || 0);
        if (age < ABANDON_AFTER_MS) continue;
        if (age > ABANDON_MAX_MS && !(opt && opt.all)) continue;
        if (o.abandonMail && o.abandonAdmin) continue;
        if (/\btest\b/i.test(o.label || "")) continue;
        // Заказы с наших же ящиков — это проверки, а не потерянные клиенты
        if (ourOwnEmail(o.email)) { o.abandonMail = -1; o.abandonAdmin = -1; changed = true; continue; }
        if (paidAfter(o)) { o.abandonMail = o.abandonMail || -1; o.abandonAdmin = o.abandonAdmin || -1; changed = true; continue; }

        let st = null;
        try { const r = await tbank.getState(o.paymentId, o.terminal); st = (r && r.Status) || null; } catch (_) { continue; }
        if (!st) continue;
        // где человек остановился (через ~полчаса): потом форма протухнет, и останется только DEADLINE_EXPIRED
        if (!o.bankSt1) { o.bankSt1 = st; o.bankSt1At = now; changed = true; }
        // заплатил, а выдача не сработала — это не брошенная оплата, а авария
        if (BANK_PAID.indexOf(st) >= 0) { o.abandonMail = -1; o.abandonAdmin = -1; changed = true; continue; }
        const why = bankWhy(st);

        if (!o.abandonMail) {
          const to = validEmail(o.email) && !ourOwnEmail(o.email) ? o.email : null;
          const key = o.custKey || o.email;
          if (to && !wroteTo.has(key)) {
            o._promoRub = await abandonPromoRub(o);
            const r = await opts.sendMail(Object.assign({ to }, abandonLetter(o, why))).catch(() => ({ ok: false }));
            delete o._promoRub;
            o.abandonMail = r && r.ok === false ? -1 : now;
            if (o.abandonMail > 0) { wroteTo.add(key); mails++; }
          } else { o.abandonMail = -1; }
          changed = true;
        }
        // Про старые заказы письмо директору уже не новость: при разовом догоне
        // накопившихся оно только засоряет почту, клиенту письмо всё равно уйдёт.
        if (!o.abandonAdmin && age > ABANDON_MAX_MS) { o.abandonAdmin = -1; changed = true; }
        // Директору про брошенную оплату не пишем — она видна в панели, в «Клиентах»
        if (!o.abandonAdmin && age >= ABANDON_ADMIN_MS) { o.abandonAdmin = -1; changed = true; }
        await new Promise((r) => setTimeout(r, 300));       // не долбим банк
      }
      if (changed) saveLocal(orders);
      if (mails) console.log("esim: писем по брошенной оплате", mails);
    } catch (e) { console.error("esim abandon:", e.message); }
    finally { _abandonRunning = false; }
  }

  // ── Итог сорвавшихся оплат в журнал (15.11.2026, Андрей) ──
  // Банк не шлёт вебхук, когда форма оплаты протухает (DEADLINE_EXPIRED, примерно через сутки-полтора):
  // случай Дениса 31.10 (Сейшелы, карта Альфы застряла на 3-D Secure) в журнал не попал. Раз в час
  // спрашиваем банк про заказы без оплаты старше 26 часов и пишем итог в payfails.json один раз
  // (метка payFinal в заказе). Первый прогон добирает и все старые заказы.
  const BANK_FINAL_FAIL = ["DEADLINE_EXPIRED", "REJECTED", "AUTH_FAIL", "CANCELED", "REVERSED"];
  const BANK_ST_RU = {
    NEW: "не открыл форму оплаты", FORM_SHOWED: "открыл форму, карту не ввёл или ушёл",
    "3DS_CHECKING": "ввёл карту, но не прошёл подтверждение 3-D Secure (код из SMS или пуш банка)",
    "3DS_CHECKED": "3-D Secure прошёл, банк не довёл списание", AUTHORIZING: "банк проверял карту и не ответил",
    REJECTED: "банк отклонил карту", AUTH_FAIL: "карта не прошла проверку банка",
    DEADLINE_EXPIRED: "форма оплаты протухла", CANCELED: "платёж отменён", REVERSED: "платёж отменён",
  };
  let _payFinalRunning = false;
  async function runPayFinal() {
    if (_payFinalRunning || !tbank.ready()) return;
    _payFinalRunning = true;
    let logged = 0;
    try {
      const now = Date.now();
      // уже в журнале: отказ по вебхуку или наша прошлая запись (runAbandoned сохраняет заказы целиком
      // и может затереть метку payFinal — второй раз один и тот же заказ не пишем)
      const viaHook = new Set(readJson(PAYFAILS_FILE, []).filter((x) => /^(bank_rejected|expired|declined|unfinished)$/.test(x.kind)).map((x) => x.orderId));
      const todo = readJson(ORDERS_FILE, []).filter((o) => o.status === "pending" && o.paymentId && !o.payFinal &&
        now - (o.ts || 0) > 26 * 3600e3 && !/\btest\b/i.test(o.label || "") && !ourOwnEmail(o.email));
      const patch = {};
      for (const o of todo) {
        let st = null;
        try { const r = await tbank.getState(o.paymentId, o.terminal); st = (r && r.Status) || null; } catch (_) {}
        await new Promise((r) => setTimeout(r, 300));       // не долбим банк
        if (!st) continue;
        if (BANK_PAID.indexOf(st) >= 0) { patch[o.id] = { payFinal: st, payFinalAt: now }; continue; }
        const final = BANK_FINAL_FAIL.indexOf(st) >= 0;
        if (!final && now - (o.ts || 0) < 7 * 864e5) continue;   // ещё может решиться
        patch[o.id] = { payFinal: st, payFinalAt: now };
        if (viaHook.has(o.id)) continue;                          // отказ уже записан по вебхуку
        const kind = st === "DEADLINE_EXPIRED" ? "expired" : final ? "declined" : "unfinished";
        const where = o.bankSt1 && o.bankSt1 !== st ? " Где остановился: " + (BANK_ST_RU[o.bankSt1] || o.bankSt1) + "." : "";
        logPayFail(kind, o, "банк: " + st + " (" + (BANK_ST_RU[st] || st) + ")." + where,
          { bankStatus: st, lastStep: o.bankSt1 || null, paymentId: String(o.paymentId), source: o.tgChatId ? "бот" : adsource.describeAds(o.ads) });
        logged++;
      }
      if (Object.keys(patch).length) {
        // поверх свежей копии и только свои поля: за время опроса банка заказы могли поменяться
        const fresh = readJson(ORDERS_FILE, []);
        for (const [id, f] of Object.entries(patch)) { const x = fresh.find((y) => y.id === id); if (x) Object.assign(x, f); }
        writeJson(ORDERS_FILE, fresh);
      }
      if (logged) console.log("esim: в журнал сорвавшихся оплат добавлено", logged);
    } catch (e) { console.error("esim pay final:", e.message); }
    finally { _payFinalRunning = false; }
  }
  setTimeout(() => { runPayFinal(); }, 7 * 60 * 1000);
  setInterval(() => { runPayFinal(); }, 60 * 60 * 1000);

  let _notifyRunning = false;
  async function runNotifications() {
    if (_notifyRunning || !provider.ready()) return;
    _notifyRunning = true;
    const sent = readJson(NOTIFY_FILE, {});
    let mails = 0;
    try {
      for (const item of esimsToWatch()) {
        const mark = sent[item.esimId] || {};
        if (mark.expiry && mark.lowData && mark.noNet && mark.works) continue;          // по этой eSIM всё уже сказано
        let usage = null;
        try { usage = await providerFor(item.esimId).getUsage(item.esimId); } catch (_) { continue; }
        // у суточного пакета трафик обнуляется каждый день — «почти закончился» не пишем
        if (usage && usage.daily) mark.lowData = mark.lowData || -1;
        const packs = (usage && usage.packages) || [];
        if (!packs.length) continue;
        const totalMb = packs.reduce((a, x) => a + x.totalMb, 0);
        const leftMb = packs.reduce((a, x) => a + x.remainingMb, 0);
        const activated = packs.some((x) => x.activatedAt);
        let expiresAt = null;
        packs.forEach((x) => { if (x.expiresAt && (!expiresAt || new Date(x.expiresAt) > new Date(expiresAt))) expiresAt = x.expiresAt; });
        const daysLeft = expiresAt ? Math.ceil((new Date(expiresAt) - Date.now()) / 86400000) : null;
        // 09.12.2026: меньше 1 ГБ — в мегабайтах («Осталось 100 МБ из 1 ГБ»), остаток не завышаем
        const gb = (mb) => (mb < 1000 ? Math.round(Math.max(0, mb)) + " МБ"
          : (mb / 1024 >= 10 ? String(Math.round(mb / 1024)) : String(Math.floor(mb / 102.4) / 10).replace(".", ",")) + " ГБ");

        // Трафик уже израсходован — про срок молчим: спасать нечего, а человек
        // (или тот, кому он отдал eSIM) и так знает, что интернет кончился.
        // 20.09.2026: Андрею пришло «заканчивается через 2 дня» по пакету с остатком 0.
        const spent = totalMb > 0 && !(usage && usage.daily) && leftMb / totalMb < 0.02;
        if (spent && !mark.expiry) mark.expiry = -1;

        // 0) Вышла в сеть, а интернета нет: телефон зарегистрировался у оператора, но за
        //    3–20 часов не прошло ни мегабайта. Почти всегда это выключенный «Роуминг данных»
        //    или интернет на другой линии. Пишем первыми, один раз на eSIM (12.10.2026).
        if (!mark.noNet) {
          const actTs = packs.map((x) => (x.activatedAt ? new Date(x.activatedAt).getTime() : 0)).filter(Boolean).sort()[0] || 0;
          const age = actTs ? Date.now() - actTs : 0;
          const usedMb = totalMb - leftMb;
          if (actTs && age > 20 * 3600e3) mark.noNet = -1;          // давно в сети — поздно и не нужно
          else if (actTs && age >= 3 * 3600e3 && totalMb > 0 && usedMb < 1 && !(usage && usage.expired)) {
            const seat = seatOf(item.esimId);
            const label = (item.label || "eSIM") + (seat && seat.n > 1 ? " (eSIM " + seat.n + ", для спутника)" : "");
            if (item.email) await opts.sendMail(Object.assign({ to: item.email }, noNetLetter(item, label))).catch(() => {});
            if (item.tgChatId && opts.notifyTelegram) {
              await opts.notifyTelegram({ chatId: item.tgChatId, kind: "noNet", label, myUrl: item.myUrl }).catch(() => {});
            }
            mark.noNet = Date.now(); mails++;
            console.log("esim: «нет интернета» написали первыми,", item.esimId);
          }
        }
        // 0б) «Интернет работает? 1–5» — один раз, через 2–4 дня после первого подключения и только если
        //     интернет шёл (хоть 1 МБ). Не спрашиваем: аннулированные, служебные, без почты, вторые места пакета.
        if (!mark.works) {
          const actTs = packs.map((x) => (x.activatedAt ? new Date(x.activatedAt).getTime() : 0)).filter(Boolean).sort()[0] || 0;
          const age = actTs ? Date.now() - actTs : 0;
          const o0 = readJson(ORDERS_FILE, []).find((o) => o.mmOrderId === item.esimId) || {};
          const seat = seatOf(item.esimId);
          if (!item.email || o0.annulledAt || isTestOrder(o0) || (seat && seat.n > 1) || (actTs && age > 4 * 864e5)) mark.works = -1;
          else if (actTs && age >= 2 * 864e5 && totalMb - leftMb >= 1) {
            await opts.sendMail(Object.assign({ to: item.email }, worksLetter(item, item.label || "eSIM"))).catch(() => {});
            mark.works = Date.now(); mails++;
            console.log("esim: «интернет работает?» отправили,", item.esimId);
          }
        }
        // 1) срок на исходе — считаем только по активированным, у остальных отсчёт ещё не пошёл
        if (!mark.expiry && activated && daysLeft !== null && daysLeft <= NOTIFY_DAYS_BEFORE && daysLeft >= 0) {
          const canTopup = await hasTopups(item.productId);
          if (item.email) {
            await opts.sendMail(Object.assign({ to: item.email },
              notifyLetter({ kind: "expiry", item, days: daysLeft, canTopup }))).catch(() => {});
          }
          if (item.tgChatId && opts.notifyTelegram) {
            await opts.notifyTelegram({ chatId: item.tgChatId, kind: "expiry", label: item.label,
              days: daysLeft, canTopup, myUrl: item.myUrl }).catch(() => {});
          }
          mark.expiry = Date.now(); mails++;
        }
        // 2) трафик на исходе
        if (!mark.lowData && totalMb > 0 && leftMb / totalMb < NOTIFY_LOW_SHARE && (activated || leftMb < totalMb)) {
          const canTopup = await hasTopups(item.productId);
          if (item.email) {
            await opts.sendMail(Object.assign({ to: item.email },
              notifyLetter({ kind: "lowData", item, left: gb(leftMb), total: gb(totalMb), canTopup }))).catch(() => {});
          }
          if (item.tgChatId && opts.notifyTelegram) {
            await opts.notifyTelegram({ chatId: item.tgChatId, kind: "lowData", label: item.label,
              left: gb(leftMb), total: gb(totalMb), canTopup, myUrl: item.myUrl }).catch(() => {});
          }
          mark.lowData = Date.now(); mails++;
        }
        if (mark.expiry || mark.lowData || mark.noNet || mark.works) sent[item.esimId] = mark;   // −1 = напоминание не нужно
        await new Promise((r) => setTimeout(r, 400));       // не долбим API поставщика
      }
      writeJson(NOTIFY_FILE, sent);
      if (mails) console.log("esim: напоминаний отправлено", mails);
    } catch (e) { console.error("esim notify:", e.message); }
    finally { _notifyRunning = false; }
  }
  setTimeout(() => { runNotifications(); }, 3 * 60 * 1000);
  setInterval(() => { runNotifications(); }, NOTIFY_EVERY_MS);

  // Баланс поставщиков смотрим раз в полчаса и сразу после каждой выдачи
  setTimeout(() => { checkSupplierBalances().catch(() => {}); }, 4 * 60 * 1000);
  setInterval(() => { checkSupplierBalances().catch(() => {}); }, 30 * 60 * 1000);

  // Состояние сторожа баланса и ручной прогон: ?adm=КОД[&run=1]
  app.get("/esim/api/balance/watch", async (req, res) => {
    if (String(req.query.adm || "") !== ADMIN_CODE) return res.status(403).json({ success: false });
    const state = req.query.run === "1" ? await checkSupplierBalances() : readJson(BAL_WATCH_FILE, {});
    res.json({
      success: true,
      thresholds: BALANCE_WATCH.map((s) => ({ key: s.key, name: s.name, lowUsd: s.low, critUsd: s.crit, on: s.on() })),
      tsim: { leftUsd: tsimLeftUsd(), reserveUsd: TSIM_RESERVE_USD, watch: readJson(TSIM_WATCH_FILE, {}) },
      state,
    });
  });

  // Брошенную оплату проверяем часто: письмо должно прийти, пока человек ещё
  // не забыл про поездку.
  setTimeout(() => { runAbandoned(); }, 4 * 60 * 1000);
  setInterval(() => { runAbandoned(); }, 10 * 60 * 1000);

  // Ручной прогон писем по брошенной оплате — для проверки
  app.get("/esim/api/abandon/run", async (req, res) => {
    if (String(req.query.adm || "") !== ADMIN_CODE) return res.status(403).json({ success: false });
    // Проверка вёрстки: оба письма по конкретному заказу уходят на указанный
    // адрес, отметки в заказе не ставятся и клиент ничего не получает.
    if (validEmail(req.query.test)) {
      const list = readJson(ORDERS_FILE, []).filter((o) => o.status === "pending" && o.paymentId);
      const o = req.query.o ? list.find((x) => x.id === String(req.query.o)) : list[0];
      if (!o) return res.json({ success: false, message: "Нет ни одного заказа в ожидании оплаты." });
      let st = null;
      try { const r = await tbank.getState(o.paymentId, o.terminal); st = (r && r.Status) || null; } catch (_) {}
      const why = bankWhy(st);
      const only = String(req.query.only || "");
      o._promoRub = await abandonPromoRub(o);
      const a1 = only === "admin" ? null
        : await opts.sendMail(Object.assign({ to: req.query.test }, abandonLetter(o, why)));
      const a2 = only === "client" ? null
        : await opts.sendMail(Object.assign({}, abandonAdminLetter(o, why, st), { to: req.query.test }));
      return res.json({ success: true, test: true, order: o.id, bank: st, why, client: a1, admin: a2 });
    }
    await runAbandoned({ all: String(req.query.all || "") === "1" });
    const now = Date.now();
    res.json({ success: true, promo: ABANDON_PROMO, pending: readJson(ORDERS_FILE, [])
      .filter((o) => o.status === "pending" && now - o.ts < ABANDON_MAX_MS)
      .map((o) => ({ id: o.id, ts: adsource.mskTime(o.ts), rub: o.priceRub, label: o.label,
                     email: o.email, mail: o.abandonMail || 0, adm: o.abandonAdmin || 0 })) });
  });

  // Ручной прогон и просмотр — для проверки
  app.get("/esim/api/notify/run", async (req, res) => {
    if (String(req.query.adm || "") !== ADMIN_CODE) return res.status(403).json({ success: false });
    await runNotifications();
    res.json({ success: true, watched: esimsToWatch().length, sent: readJson(NOTIFY_FILE, {}) });
  });

  // ═══ Панель показателей: dev.voyomobile.ru ═══
  // Выручка и пакеты по дням, реклама по каналам и её окупаемость, клиенты,
  // промокоды и итог: выручка минус себестоимость, комиссия банка и реклама.
  // Расходы на рекламу вносятся руками (в API их нет), лежат в .esim/adspend.json.
  const ADSPEND_FILE = path.join(DIR, "adspend.json");
  function loadSpend() {
    const d = readJson(ADSPEND_FILE, null) || {};
    return { acqPct: Number(d.acqPct != null ? d.acqPct : 2.5), items: Array.isArray(d.items) ? d.items : [] };
  }
  // Комиссия банка — по кассе, через которую прошёл платёж (03.10.2026).
  // ИП Комиссаренко (все заказы до 02.10.2026): эквайринг ~2,5% плюс 1,5% за
  // «Чеки Т-Бизнеса» — это ручной процент acqPct, его не трогаем, история та же.
  // ООО «Эй Кей Групп»: касса своя (АТОЛ, абонплата, не с платежа), остаётся
  // только эквайринг, и его берём из выписки ООО по самому магазину VOYO mobile:
  //  · СБП — банк пишет каждую операцию отдельно: «Плата за пополнение по
  //    операции СБП <PaymentId>. Терминал VOYO mobile» — комиссия платежа точная;
  //  · карты — приходят реестром за день: «…(VOYO mobile) по реестру операций
  //    от ДАТА. Сумма комиссии …» — процент реестра магазина за этот день.
  // Пока банк реестр не прислал (1–3 дня), берём последний процент магазина по
  // картам; до самого первого реестра — тариф ACQ_AKG_CARD_PCT.
  const ACQ_REAL_FILE = path.join(DIR, "acqreal.json");
  const ACQ_SHOP = process.env.ESIM_ACQ_SHOP || "VOYO mobile";
  const ACQ_AKG_CARD_PCT = Number(process.env.ESIM_ACQ_AKG_CARD_PCT || 1.4);
  const ACQ_AKG_SBP_PCT = Number(process.env.ESIM_ACQ_AKG_SBP_PCT || 0.7);
  const rxEsc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  async function syncAcqReal() {
    const token = process.env.TBANK_API_TOKEN;
    if (!token) return;
    const get = async (u) => (await axios.get(u, { headers: { Authorization: "Bearer " + token },
      httpsAgent: tbank.agent(), timeout: 30000 })).data;
    const accs = await get("https://business.tbank.ru/openapi/api/v4/bank-accounts");
    const list = Array.isArray(accs) ? accs : (accs.accounts || []);
    const acc = (list.find((x) => /рубл/i.test(x.name || "")) || list[0] || {}).accountNumber;
    if (!acc) return;
    // конец периода — параметр «to», не «till» (банк молча игнорирует незнакомый)
    const from = "2026-10-01T00:00:00Z";
    const to = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10) + "T00:00:00Z";
    let cursor = "", ops = [];
    for (let p = 0; p < 200; p++) {
      const j = await get("https://business.tbank.ru/openapi/api/v1/statement?accountNumber=" + acc + "&from=" + from + "&to=" + to +
        (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""));
      ops = ops.concat(j.operations || []);
      if (!j.nextCursor || !(j.operations || []).length) break;
      cursor = j.nextCursor;
    }
    const shop = rxEsc(ACQ_SHOP);
    const out = { ts: Date.now(), sbp: {}, cards: {} };
    for (const o of ops) {
      if (String(o.operationStatus) !== "Transaction") continue;
      const p = String(o.payPurpose || o.description || ""), amt = Number(o.accountAmount) || 0;
      let m;
      if ((m = new RegExp("^Пополнение по операции СБП (\\d+)\\. Терминал " + shop + "\\s*$", "i").exec(p))) {
        (out.sbp[m[1]] = out.sbp[m[1]] || {}).rub = amt;
      } else if ((m = new RegExp("^Плата за пополнение по операции СБП (\\d+)\\. Терминал " + shop + "\\.", "i").exec(p))) {
        (out.sbp[m[1]] = out.sbp[m[1]] || {}).fee = amt;
      } else if ((m = new RegExp("\\(" + shop + "\\) по реестру операций от (\\d{2})\\.(\\d{2})\\.(\\d{4})", "i").exec(p))) {
        const c = /сумма комиссии\s*(\d[\d\s]*)\s*руб\.?\s*(\d{1,2})\s*коп/i.exec(p);
        if (!c) continue;
        const fee = parseInt(c[1].replace(/\s/g, ""), 10) + parseInt(c[2], 10) / 100;
        const day = m[3] + "-" + m[2] + "-" + m[1];
        const d = out.cards[day] = out.cards[day] || { gross: 0, fee: 0 };
        d.gross += amt + fee; d.fee += fee;   // приходит за вычетом комиссии
      }
    }
    // Если банк кладёт карты VOYO mobile в общий реестр с визами, реестров
    // магазина не будет вовсе — тогда один раз говорим директору, что по картам
    // стоит тариф, а не выписка
    const prev = readJson(ACQ_REAL_FILE, {}) || {};
    out.warned = prev.warned || null;
    const akg = process.env.TBANK_AKG_TERMINAL_KEY;
    const oldCard = readJson(ORDERS_FILE, []).some((o) => o.terminal === akg && o.status === "done" && o.paidAt &&
      Date.now() - o.paidAt > 4 * 86400e3 && !out.sbp[String(o.paymentId)]);
    if (oldCard && !Object.keys(out.cards).length && !out.warned && opts && opts.sendMail) {
      out.warned = Date.now();
      Promise.resolve(opts.sendMail({ to: ABANDON_TO, subject: "VOYO mobile: банк не прислал реестр карт по магазину",
        text: "Оплаты картой через ООО прошли больше 4 дней назад, а реестра «(" + ACQ_SHOP + ") по реестру операций» в выписке нет.\n" +
          "Похоже, банк кладёт карты VOYO mobile в общий реестр с визами. Комиссия по картам в панели пока считается по тарифу " +
          String(ACQ_AKG_CARD_PCT).replace(".", ",") + "%, СБП — точно по выписке." })).catch(() => {});
    }
    writeJson(ACQ_REAL_FILE, out);
    return out;
  }
  setTimeout(() => { syncAcqReal().catch((e) => console.error("esim комиссия банка:", e.message)); }, 90000);
  setInterval(() => { syncAcqReal().catch((e) => console.error("esim комиссия банка:", e.message)); }, 3 * 3600e3);

  function acqRates(spend) {
    const real = readJson(ACQ_REAL_FILE, {}) || {};
    const days = Object.keys(real.cards || {}).sort();
    const last = days.length ? real.cards[days[days.length - 1]] : null;
    return { ip: spend.acqPct, real,
      cardLast: last && last.gross ? last.fee / last.gross * 100 : ACQ_AKG_CARD_PCT };
  }
  // комиссия платежа в рублях
  function acqFeeOf(o, rates) {
    const akg = process.env.TBANK_AKG_TERMINAL_KEY;
    if (!akg || o.terminal !== akg) return o.priceRub * rates.ip / 100;
    const pay = o.groupOf ? null : String(o.paymentId || "");
    const sbp = pay && rates.real.sbp && rates.real.sbp[pay];
    if (sbp) return sbp.fee != null ? sbp.fee * (o.priceRub / (sbp.rub || o.priceRub)) : o.priceRub * ACQ_AKG_SBP_PCT / 100;
    const day = (rates.real.cards || {})[mskDay(o.paidAt)];
    return o.priceRub * (day && day.gross ? day.fee / day.gross * 100 : rates.cardLast) / 100;
  }
  // Канал берём из первой метки: она отвечает за то, откуда человек пришёл впервые.
  // Покупки из визового ЛК до 18.09.2026 пометки не имели — найдены по журналу
  // nginx (оплата со страницы /esim?embed=1) и перечислены здесь
  const LK_HISTORY_FILE = path.join(DIR, "lk-orders.json");
  // Заказы из рассылок, у которых метка не сохранилась (например, опечатка в
  // ссылке письма) — найдены по журналу nginx: {id заказа: "sms" | "email"}
  const MAIL_HISTORY_FILE = path.join(DIR, "mail-orders.json");
  // Канал — то, что привело человека: реклама, SMS, письмо. Если меток нет —
  // визовый ЛК (купил из кабинета), бот или прямой заход. Пример 13.09: человек
  // перешёл по SMS, через 4 минуты вошёл в ЛК и купил там — это сделка SMS.
  // Платная реклама Meta: fbclid в ссылке (Meta добавляет сам) или явная метка
  // utm_source=meta/facebook/fb, или ig/fb с utm_medium=paid (параметр {{site_source_name}}).
  // Иначе переход из рекламы в Instagram попал бы в бесплатный Instagram (Reels).
  function isMetaPaid(a) {
    if (!a) return false;
    const src = String(a.utm_source || "").toLowerCase(), med = String(a.utm_medium || "").toLowerCase();
    return !!a.fbclid || /^(meta|facebook|fb)$/.test(src) ||
      (/^(paid|cpc|ppc|paid_social|paidsocial)$/.test(med) && /^(ig|instagram|insta|an|msg|messenger)$/.test(src));
  }
  // Коды блогеров тоже реферальные, но это отдельный канал (блок «Блогеры»)
  let _blogOwners = { ts: 0, set: new Set() };
  function blogRefOwners() {
    if (Date.now() - _blogOwners.ts < 60000) return _blogOwners.set;
    const set = new Set(), cust = loadCustomers();
    (blog.load() || []).forEach((rec) => {
      let k = rec.chatId ? "tg:" + rec.chatId : (rec.boundEmail || "");
      for (let i = 0; i < 3 && cust[k] && cust[k].aliasOf; i++) k = cust[k].aliasOf;
      const card = cust[k];
      if (card && card.email) set.add(normEmail(card.email));
      if (k) set.add(normEmail(k));
    });
    _blogOwners = { ts: Date.now(), set };
    return set;
  }
  // SMS с промокодом eSIM посетителям spb-сайта (tools/spbEsimSms.js): журнал отправок.
  // Покупке засчитываем SMS, если это первая покупка с того же номера или почты
  // в 30 дней после SMS; более поздние покупки этого человека SMS не приписываем.
  const SPB_SMS_FILE = path.join(DIR, "spb-esim-sms.json");
  let _smsAttr = { ts: 0, ids: new Set(), sends: [] };
  function smsAttr() {
    if (Date.now() - _smsAttr.ts < 60000) return _smsAttr;
    // наши SMS через 14 дней (Питер, Москва) и SMS про eSIM из amoCRM (рассылки Петрова, tools/amoEsimSms.js)
    const ours = (readJson(SPB_SMS_FILE, { sends: [] }).sends || []).map((x) => Object.assign({ campaign: "Питер: заходил на сайт, 14 дней" }, x))
      .concat((readJson(path.join(DIR, "msk-esim-sms.json"), { sends: [] }).sends || []).map((x) => Object.assign({ campaign: "Москва: заходил на сайт, 14 дней" }, x)))
      .filter((x) => x.status === "отправлено");
    const amo = (readJson(path.join(DIR, "amo-esim-sms.json"), { sends: [] }).sends || []).map((x) => Object.assign({}, x, { campaign: /^SMS на статусе/.test(x.campaign || "") ? x.campaign : "amoCRM: " + (x.campaign || "SMS") }));
    const sends = ours.concat(amo).sort((a, b) => a.at - b.at);
    const paidList = readJson(ORDERS_FILE, []).filter((o) => o.status === "done" && o.paidAt && o.priceRub)
      .sort((a, b) => a.paidAt - b.paidAt);
    const ids = new Set(), byOrder = new Map();
    const d10 = (s) => String(s || "").replace(/\D/g, "").slice(-10);
    sends.forEach((s) => {
      const hit = paidList.find((o) => o.paidAt >= s.at && o.paidAt <= s.at + 30 * 864e5 && !ids.has(o.id) &&
        ((s.phone10 && d10(o.phone) === s.phone10) || (o.email && (s.emails || []).indexOf(String(o.email).toLowerCase()) >= 0)));
      if (hit) { ids.add(hit.id); byOrder.set(hit.id, s.campaign); }
    });
    _smsAttr = { ts: Date.now(), ids, sends, byOrder };
    return _smsAttr;
  }
  // Покупка друга по реферальной ссылке или коду (скидка «ref», refBy — кто пригласил)
  function isReferralOrder(o) { return !!(o && o.refBy) && !blogRefOwners().has(normEmail(o.refBy)); }
  function channelOf(o) {
    const base = channelOfBase(o);
    if (smsAttr().ids.has(o.id) && ["direct", "sms", "sms_mass", "email", "lk", "tg"].indexOf(base) >= 0) return "sms";
    return base;
  }
  function channelOfBase(o) {
    const a = (o.ads && (o.ads.first || o.ads)) || null;
    const src = a && String(a.utm_source || "").toLowerCase();
    // рекомендация друга важнее рекламной метки: покупку принесла она, за неё мы и платим бонус
    if (isReferralOrder(o)) return "referral";
    if (isMetaPaid(a)) return "meta";
    if (src === "ig" || src === "insta") return "instagram";
    if (src) return src;
    if (a && a.yclid) return "yandex";
    if (a && a.gclid) return "google";
    const mail = readJson(MAIL_HISTORY_FILE, {})[o.id];
    if (mail) return mail;
    if (o.fromLk || (readJson(LK_HISTORY_FILE, []).indexOf(o.id) >= 0)) return "lk";
    if (o.tgChatId) {
      // Бот — такая же витрина, как сайт, а не рекламный канал (Андрей, 10.10.2026):
      // покупку относим к тому, откуда человек пришёл в бота, а если не знаем — к прямым
      const f = funnelData(), v = "tg" + o.tgChatId;
      if (f.igBot && f.igBot[v] != null) return "instagram";
      if (f.tgchBot && f.tgchBot[v] != null) return "tg_channel";
      const from = (f.botSrc && f.botSrc[v]) || "";
      if (/^ref_/.test(from)) return "referral";
      if (/^(meta|fb)/.test(from)) return "meta";   // ссылка на бота из рекламы Meta: ?start=meta_…
      if (from === "blogger" || from === "blog") return "blogger";
      if (["sms", "sms_mass", "email", "tg"].indexOf(from) >= 0) return from;
      return "direct";
    }
    return "direct";
  }
  const CHANNEL_NAMES = {
    yandex: "Яндекс Директ", google: "Google Ads", telegram_bot: "Телеграм-бот",
    direct: "Прямые заходы", vk: "ВКонтакте", blogger: "Блогеры", lk: "Личный кабинет VOYO",
    sms: "SMS", sms_mass: "SMS-рассылка", email: "Email", tg: "Telegram-рассылка",
    instagram: "Instagram", tg_channel: "Telegram-канал", referral: "Рекомендации (рефералы)", meta: "Meta (реклама FB/Instagram)",
    office: "QR в офисах",   // QR-коды в офисах VSC, ссылка ?utm_source=office (Петров, 16.11.2026)
    main: "Меню сайта visa-sc.ru", gifts: "visa-sc.ru: страница «Подарки»",   // ссылки ?utm_source=main / gifts
  };
  function channelName(k) { return CHANNEL_NAMES[k] || k; }
  const mskDay = (ts) => new Date(ts + 3 * 3600 * 1000).toISOString().slice(0, 10);
  // Доступ к панели: токен админки (вход по коду или Face ID, как в дашборд)
  // либо сам код — для ручных проверок из консоли.
  function isAdm(req) {
    const code = String((req.query && req.query.adm) || (req.body && req.body.adm) || "");
    if (code && code === ADMIN_CODE) return true;
    const token = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
    return !!(token && opts && opts.isAdminToken && opts.isAdminToken(token));
  }
  // Свои проверочные покупки в цифры не пускаем: Андрей смотрит на них как на
  // реальные продажи и злится. Показать их можно галочкой в панели (?test=1).
  // Кто свой: Андрей и Петров (Петров тестил 03.09 и заходил в бота). Узнаём по
  // почте, телефону и чату в боте — так тест не просочится ни через сайт, ни через бот.
  const listEnv = (name, dflt) => String(process.env[name] || dflt).split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  const TEST_EMAILS = listEnv("ESIM_TEST_EMAILS", [OWNER_EMAIL, "probe@example.com,ap@spt1.ru"].filter(Boolean).join(","));
  const TEST_PHONES = listEnv("ESIM_TEST_PHONES", "79959189058,79826404543");
  const TEST_TG = listEnv("ESIM_TEST_TG", "405697446");
  // Не клиенты, а предложения «о партнёрстве» и прочее не по сервису (Андрей 25.11.2026:
  // «это спам, к сервису не относится»): писем «нужен ответ» / «30 минут без ответа» по ним
  // не шлём, в цифры поддержки не берём. Узнаём по чату в боте и по метке посетителя сайта
  // (не по IP: мобильный IP общий у многих людей).
  const MUTE_TG = listEnv("ESIM_SUPPORT_MUTE_TG", "6157337146");
  const MUTE_VID = listEnv("ESIM_SUPPORT_MUTE_VID", "vehkqn40jw38ofj");
  // 14.12.2026 (Андрей): номера из спам-заявок через форму («пишите в WhatsApp», в поле модели — номер).
  // Писем и автоматических SMS по ним нет. Если у номера появится покупка, это уже клиент, и он не глушится;
  // прислал почту — контакт станет почтой, и обращение пойдёт как обычно.
  const MUTE_PHONE = listEnv("ESIM_SUPPORT_MUTE_PHONE", "79006028771,79202740656,79009048634");
  const mutedPhone = (contact) => { const d = String(contact || "").replace(/\D/g, "").replace(/^8(\d{10})$/, "7$1");
    if (!d || MUTE_PHONE.indexOf(d) < 0 || /@/.test(String(contact || ""))) return false;
    return !readJson(ORDERS_FILE, []).some((o) => String(o.phone || "").replace(/\D/g, "").slice(-10) === d.slice(-10) && o.status === "done"); };
  const digits = (p) => String(p || "").replace(/\D/g, "");
  function isTestOrder(o) {
    // 10.12.2026: код владельца переименован OWNER → OWNER989; старые заказы с OWNER тоже служебные
    return ["OWNER", "OWNER989"].indexOf(String(o.promoCode || "").toUpperCase()) >= 0 || (o.promoCode && isTestCode(o.promoCode)) ||
      TEST_EMAILS.indexOf(normEmail(o.email)) >= 0 ||
      (o.phone && TEST_PHONES.indexOf(digits(o.phone)) >= 0) ||
      (o.tgChatId && TEST_TG.indexOf(String(o.tgChatId)) >= 0) ||
      /(^|\s)test\b/i.test(String(o.label || "")) ||
      /@example\.com$|^test-(bot|check)@/i.test(String(o.email || "")) ||   // проверки сайта и бота
      digits(o.phone) === "79990000000";
  }
  function isTestCustomerKey(k) {
    k = String(k || "").toLowerCase();
    return TEST_EMAILS.indexOf(k) >= 0 || (k.indexOf("tg:") === 0 && TEST_TG.indexOf(k.slice(3)) >= 0);
  }

  // ═══ Воронка: сайт и телеграм-бот (с 18.09.2026) ═══
  // Метрика считает то же, но её API у нас нет, поэтому шаги пишем сами:
  // уникальные посетители (или чаты бота) по дням и шагам. Оплаты берём из
  // заказов — это надёжнее любого счётчика в браузере.
  //   сайт:  visit → pack (открыл пакет) → pay (нажал «Оплатить») → оплатил
  //   бот:   start → country (выбрал страну) → pack (открыл пакет) → pay (получил ссылку) → оплатил
  const FUNNEL_FILE = path.join(DIR, "funnel.json");
  const FUNNEL_STEPS = { site: ["visit", "country", "pack", "buy", "pay"], bot: ["start", "country", "pack", "pay"] };
  // История до запуска счётчика, восстановленная по журналу nginx и следам
  // бота (tools/funnelBackfill.py). Живой счётчик этот файл не трогает.
  const FUNNEL_HISTORY_FILE = path.join(DIR, "funnel-history.json");
  let _funnel = null, _funnelDirty = false;
  function funnelData() {
    if (!_funnel) _funnel = readJson(FUNNEL_FILE, null) || { since: Date.now(), days: {} };
    return _funnel;
  }
  function funnelHit(src, step, vid) {
    if (!FUNNEL_STEPS[src] || FUNNEL_STEPS[src].indexOf(step) < 0) return false;
    vid = String(vid || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
    if (vid.length < 6) return false;
    const f = funnelData(), day = mskDay(Date.now());
    const d = f.days[day] || (f.days[day] = {});
    const s = d[src] || (d[src] = {});
    const list = s[step] || (s[step] = []);
    if (list.indexOf(vid) < 0 && list.length < 50000) { list.push(vid); _funnelDirty = true; }
    return true;
  }
  // ── Источник захода для воронки (просьба Петрова 19.10.2026) ──
  // «Сколько перешли из SMS с 16 по 18 октября, сколько выбрали страну, пакет,
  // оплатили». Витрина присылает метку захода, здесь она сводится к каналу
  // (те же ключи, что в «Рекламе и окупаемости») и запоминается за посетителем
  // на день: f.tags[день][vid] = "канал|кампания". Бот — по f.botSrc (?start=).
  const SRC_NAMES = { sms: "SMS", meta: "Meta (реклама)", instagram: "Instagram", yandex: "Яндекс Директ", google: "Google Ads",
    tgch: "Telegram-канал", telegram: "Telegram", search_yandex: "Поиск Яндекса", search_google: "Поиск Google",
    referral: "Рекомендации", email: "Письма", direct: "Прямые заходы", other: "Другие сайты",
    site: "Бот: кнопка на сайте", blogger: "Блогеры", sms_mass: "SMS-рассылка", office: "QR в офисах", main: "Меню сайта visa-sc.ru", gifts: "visa-sc.ru: «Подарки»" };
  function srcOfTag(t) {
    const s = String(t.s || "").toLowerCase(), m = String(t.m || "").toLowerCase(), rh = String(t.rh || "").toLowerCase();
    if (t.r) return "referral";
    if (s) {
      if (s === "sms") return "sms";
      if (/^(facebook|fb|instagram|ig|insta)$/.test(s)) return (m === "paid" || t.k === "f") ? "meta" : "instagram";
      if (s === "tg_channel") return "tgch";
      if (/^(yandex|direct|ya)$/.test(s)) return "yandex";
      if (/^google/.test(s)) return "google";
      if (/^e-?mail$/.test(s)) return "email";
      return s.replace(/[^a-z0-9_-]/g, "").slice(0, 30) || "other";
    }
    if (t.k === "y") return "yandex";
    if (t.k === "g") return "google";
    if (t.k === "f") return "meta";
    if (/(^|\.)yandex\.|(^|\.)ya\.ru$/.test(rh)) return "search_yandex";
    if (/(^|\.)google\./.test(rh)) return "search_google";
    if (/instagram\.com$/.test(rh)) return "instagram";
    if (/(^|\.)(t\.me|telegram\.org)$/.test(rh)) return "telegram";
    return rh ? "other" : "direct";
  }
  function botSrcKey(v) {
    v = String(v || "");
    if (!v) return "direct";
    if (/^ref_/.test(v)) return "referral";
    if (/^tg(ch|_channel)?$/.test(v)) return "tgch";
    return v.slice(0, 30);
  }
  function tagMark(vid, t) {
    vid = String(vid || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
    if (vid.length < 6 || !t || typeof t !== "object") return;
    const f = funnelData(), day = mskDay(Date.now());
    f.tags = f.tags || {};
    const d = f.tags[day] || (f.tags[day] = {});
    if (d[vid] || Object.keys(d).length > 50000) return;
    // метка: utm_campaign, а если её нет — utm_content (так можно пометить каждую SMS своей ссылкой)
    const camp = String(t.c || t.ct || "").replace(/[|]/g, " ").trim().slice(0, 60);
    d[vid] = srcOfTag(t) + (camp ? "|" + camp : "");
    _funnelDirty = true;
  }
  // A/B-тест меню фильтров (18.09.2026): какой вариант достался браузеру. Храним
  // рядом с воронкой, чтобы шаги и оплаты делились по вариантам.
  // key: "ab" — меню сайта (old/new), "abBot" — бот (days — сначала срок, list — сразу список)
  function abMark(vid, v, key) {
    key = key || "ab";
    vid = String(vid || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
    if (vid.length < 6) return;
    const f = funnelData();
    if (!f[key]) { f[key] = {}; f[key + "Since"] = Date.now(); }
    if (!f[key][vid] && Object.keys(f[key]).length < 200000) { f[key][vid] = v; _funnelDirty = true; }
  }
  // Instagram (просьба Петрова 06.10.2026): сколько людей пришло из Instagram,
  // по какой ссылке и сколько дошло до оплаты. Витрина при заходе с меткой
  // utm_source=instagram (или из самого приложения) присылает ig — какая это
  // ссылка: utm_content (link_in_bio — ссылка в профиле, reel_… — свой ролик)
  // или пусто. Пишем переход по дням и запоминаем за браузером первую ссылку:
  // дальше его шаги и оплата делятся по ней.
  function igLink(v) { return String(v || "").toLowerCase().replace(/[^a-z0-9_.-]/g, "").slice(0, 40); }
  // key: "ig" — сайт (vid браузера), "igBot" — телеграм-бот (vid = "tg" + чат)
  function igMark(vid, link, key) {
    key = key || "ig";
    vid = String(vid || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
    if (vid.length < 6) return;
    link = igLink(link);
    const f = funnelData(), day = mskDay(Date.now());
    if (!f[key]) { f[key] = {}; f[key + "Since"] = Date.now(); }
    if (f[key][vid] == null && Object.keys(f[key]).length < 200000) { f[key][vid] = link; _funnelDirty = true; }
    const d = f.days[day] || (f.days[day] = {});
    const g = d[key] || (d[key] = {});
    const list = g[link] || (g[link] = []);
    if (list.indexOf(vid) < 0 && list.length < 50000) { list.push(vid); _funnelDirty = true; }
  }
  // Переходы до запуска счётчика — по журналу nginx (tools/igBackfill.js):
  // только число людей по дням и ссылкам, шагов и оплат там нет.
  const IG_HISTORY_FILE = path.join(DIR, "ig-history.json");
  const isIgTouch = (t) => !!t && !isMetaPaid(t) && (/^(instagram|ig|insta)$/i.test(t.utm_source || "") || (!t.utm_source && /(^|\.)instagram\.com/i.test(t.ref || "")));
  // Telegram-канал (08.10.2026): сайт — utm_source=tg_channel, бот — ?start=tgch(_ссылка)
  const isTgchTouch = (t) => !!t && /^tg_channel$/i.test(t.utm_source || "");
  const SRC_SPECS = {
    ig: { key: "ig", botKey: "igBot", hist: IG_HISTORY_FILE, touch: isIgTouch, channel: "instagram" },
    tgch: { key: "tgch", botKey: "tgchBot", hist: null, touch: isTgchTouch, channel: "tg_channel" },
  };
  function igFor(from, to, withTest, spec) {
    spec = spec || SRC_SPECS.ig;
    const f = funnelData();
    const inR = (day) => (!from || day >= from) && (!to || day <= to);
    const h = (spec.hist && readJson(spec.hist, null)) || { days: {} };
    const liveSince = f[spec.key + "Since"] ? mskDay(f[spec.key + "Since"]) : null;
    const links = {};   // ссылка → { visit, country, pack, buy, pay, paid, revenue }
    const row = (k) => links[k] || (links[k] = { link: k, visit: 0, country: 0, pack: 0, buy: 0, pay: 0, paid: 0, revenue: 0 });
    // переходы до живого счётчика — по журналу
    let histVisits = 0;
    Object.keys(h.days || {}).filter((day) => inR(day) && (!liveSince || day < liveSince)).forEach((day) => {
      Object.keys(h.days[day]).forEach((k) => { row(k).visit += h.days[day][k]; histVisits += h.days[day][k]; });
    });
    // живые: уникальные браузеры за период и их дальнейшие шаги
    const seen = {};
    Object.keys(f.days).filter(inR).forEach((day) => {
      const g = f.days[day][spec.key] || {};
      Object.keys(g).forEach((k) => g[k].forEach((vid) => { if (!seen[vid]) seen[vid] = k; }));
    });
    Object.keys(seen).forEach((vid) => { row(seen[vid]).visit++; });
    ["country", "pack", "buy", "pay"].forEach((step) => {
      const u = {};
      Object.keys(f.days).filter(inR).forEach((day) => {
        (((f.days[day].site || {})[step]) || []).forEach((vid) => { if (seen[vid] != null) u[vid] = 1; });
      });
      Object.keys(u).forEach((vid) => { row(seen[vid])[step]++; });
    });
    // оплаты — из заказов: браузер с пометкой Instagram или метка в самом заказе
    const people = {};
    const orders = readJson(ORDERS_FILE, []).filter((o) => o.status === "done" && o.paidAt && inR(mskDay(o.paidAt)) &&
      (withTest || !isTestOrder(o)) && !o.parentOrderId && !o.groupOf);
    orders.filter((o) => !o.tgChatId && channelOf(o) === spec.channel).forEach((o) => {
      const a = o.ads || {};
      let k = null;
      if (o.vid && f[spec.key] && f[spec.key][o.vid] != null) k = f[spec.key][o.vid];
      else if (spec.touch(a.first) || spec.touch(a.last)) {
        const t = spec.touch(a.last) ? a.last : a.first;
        k = igLink(t.utm_content || t.utm_campaign || "");
      }
      if (k == null) k = "";
      const who = o.vid || o.custKey || o.email || o.id;
      const r = row(k);
      if (!people[k + "|" + who]) { people[k + "|" + who] = 1; r.paid++; }
      r.revenue += Number(o.payTotalRub || o.priceRub || 0);   // payTotalRub — весь платёж, если eSIM несколько
    });
    const rows = Object.values(links).sort((a, b) => b.visit - a.visit || b.paid - a.paid);
    const sum = (k) => rows.reduce((a, r) => a + (r[k] || 0), 0);
    return { liveSince, histSince: h.since ? mskDay(h.since) : null, histVisits,
      total: { visit: sum("visit"), country: sum("country"), pack: sum("pack"), buy: sum("buy"), pay: sum("pay"), paid: sum("paid"), revenue: sum("revenue") },
      rows, bot: igBotFor(f, inR, orders, withTest, spec.botKey) };
  }
  // Instagram → телеграм-бот: чаты, пришедшие по t.me/<бот>?start=ig(_ссылка),
  // и их шаги в боте: старт → страна → пакет → ссылка на оплату → оплата
  function igBotFor(f, inR, orders, withTest, botKey) {
    botKey = botKey || "igBot";
    const links = {};
    const row = (k) => links[k] || (links[k] = { link: k, start: 0, country: 0, pack: 0, pay: 0, paid: 0, revenue: 0 });
    const own = (vid) => !withTest && TEST_TG.indexOf(String(vid).slice(2)) >= 0;
    const seen = {};
    Object.keys(f.days).filter(inR).forEach((day) => {
      const g = f.days[day][botKey] || {};
      Object.keys(g).forEach((k) => g[k].forEach((vid) => { if (seen[vid] == null && !own(vid)) seen[vid] = k; }));
    });
    Object.keys(seen).forEach((vid) => { row(seen[vid]).start++; });
    ["country", "pack", "pay"].forEach((step) => {
      const u = {};
      Object.keys(f.days).filter(inR).forEach((day) => {
        (((f.days[day].bot || {})[step]) || []).forEach((vid) => { if (seen[vid] != null) u[vid] = 1; });
      });
      Object.keys(u).forEach((vid) => { row(seen[vid])[step]++; });
    });
    const people = {};
    orders.filter((o) => o.tgChatId && f[botKey] && f[botKey]["tg" + o.tgChatId] != null).forEach((o) => {
      const k = f[botKey]["tg" + o.tgChatId], r = row(k);
      if (!people[k + "|" + o.tgChatId]) { people[k + "|" + o.tgChatId] = 1; r.paid++; }
      r.revenue += Number(o.payTotalRub || o.priceRub || 0);
    });
    const rows = Object.values(links).sort((a, b) => b.start - a.start || b.paid - a.paid);
    const sum = (k) => rows.reduce((a, r) => a + (r[k] || 0), 0);
    return { since: f[botKey + "Since"] ? mskDay(f[botKey + "Since"]) : null,
      total: { start: sum("start"), country: sum("country"), pack: sum("pack"), pay: sum("pay"), paid: sum("paid"), revenue: sum("revenue") }, rows };
  }

  // Блогеры для панели: переходы по QR, выданные коды, что нам стоили бесплатные
  // eSIM и что принесли рефералки блогеров (люди и деньги). 21.09.2026.
  function blogStatsFor(from, to, withTest, rate) {
    const inR = (day) => (!from || day >= from) && (!to || day <= to);
    const recs = blog.load();
    const all = readJson(ORDERS_FILE, []);
    const cust = loadCustomers();
    const clicks = blog.clicks().filter((c) => inR(mskDay(c.ts)));
    const costOf = (o) => (o.costUsd ? tsimCostRub(o.costUsd, rate || 0) : 0);
    // кто владелец кода: карточка чата (или та, с которой её слили)
    const cardOf = (rec) => {
      let k = rec.chatId ? "tg:" + rec.chatId : (rec.boundEmail || "");
      for (let i = 0; i < 3 && cust[k] && cust[k].aliasOf; i++) k = cust[k].aliasOf;
      return cust[k] || null;
    };
    const rows = recs.map((rec) => {
      const free = all.filter((o) => o.promoCode === rec.code && o.status === "done" && o.paidAt && inR(mskDay(o.paidAt)));
      const card = cardOf(rec);
      const ref = card && card.refCode;
      const invited = ref ? all.filter((o) => o.status === "done" && o.paidAt && inR(mskDay(o.paidAt)) &&
        o.refBy && (o.refBy === card.email || normEmail(o.refBy) === normEmail(card.email)) &&
        (withTest || !isTestOrder(o))) : [];
      return {
        code: rec.code, name: rec.name, nick: rec.nick, network: rec.network,
        from: rec.from, to: rec.to, createdAt: rec.createdAt,
        free: free.length, cost: Math.round(free.reduce((a, o) => a + costOf(o), 0)),
        refCode: ref || null,
        refOrders: invited.length,
        refClients: new Set(invited.map((o) => o.custKey || o.email)).size,
        refRevenue: invited.reduce((a, o) => a + (o.priceRub || 0), 0),
        refPaid: invited.length * REF_BONUS_RUB,          // сколько начислили блогеру
      };
    }).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    const sum = (k) => rows.reduce((a, r) => a + (r[k] || 0), 0);
    return {
      clicks: clicks.length, clickPeople: new Set(clicks.map((c) => c.chat)).size,
      codes: rows.length, month: blog.stats().month, limit: blog.stats().limit, left: blog.stats().left,
      free: sum("free"), cost: sum("cost"),
      refClients: sum("refClients"), refOrders: sum("refOrders"), refRevenue: sum("refRevenue"), refPaid: sum("refPaid"),
      rows,
    };
  }
  function abBotFor(from, to, withTest) {
    const f = funnelData();
    if (!f.abBot) return null;
    const inR = (day) => (!from || day >= from) && (!to || day <= to);
    const out = { since: mskDay(f.abBotSince) };
    const paid = readJson(ORDERS_FILE, []).filter((o) => o.status === "done" && o.paidAt && o.paidAt >= f.abBotSince &&
      inR(mskDay(o.paidAt)) && (withTest || !isTestOrder(o)) && !o.parentOrderId && !o.groupOf && o.tgChatId && f.abBot["tg" + o.tgChatId]);
    ["list", "days"].forEach((v) => {
      const r = {};
      FUNNEL_STEPS.bot.forEach((step) => {
        const u = new Set();
        Object.keys(f.days).filter(inR).forEach((day) => {
          (((f.days[day].bot || {})[step]) || []).forEach((x) => {
            if (f.abBot[x] !== v) return;
            if (!withTest && TEST_TG.indexOf(x.slice(2)) >= 0) return;
            u.add(x);
          });
        });
        r[step] = u.size;
      });
      const mine = paid.filter((o) => f.abBot["tg" + o.tgChatId] === v);
      r.paid = new Set(mine.map((o) => String(o.tgChatId))).size;
      r.revenue = mine.reduce((a, o) => a + Number(o.payTotalRub || o.priceRub || 0), 0);
      out[v] = r;
    });
    return out;
  }
  function abFor(from, to, withTest) {
    const f = funnelData();
    if (!f.ab) return null;
    const inR = (day) => (!from || day >= from) && (!to || day <= to);
    const out = { since: mskDay(f.abSince) };
    const paid = readJson(ORDERS_FILE, []).filter((o) => o.status === "done" && o.paidAt && o.paidAt >= f.abSince &&
      inR(mskDay(o.paidAt)) && (withTest || !isTestOrder(o)) && !o.parentOrderId && !o.groupOf && !o.tgChatId && o.vid && f.ab[o.vid]);
    ["old", "new"].forEach((v) => {
      const r = {};
      FUNNEL_STEPS.site.forEach((step) => {
        const u = new Set();
        Object.keys(f.days).filter(inR).forEach((day) => {
          (((f.days[day].site || {})[step]) || []).forEach((x) => { if (f.ab[x] === v) u.add(x); });
        });
        r[step] = u.size;
      });
      const mine = paid.filter((o) => f.ab[o.vid] === v);
      r.paid = new Set(mine.map((o) => o.vid)).size;
      r.revenue = mine.reduce((a, o) => a + Number(o.payTotalRub || o.priceRub || 0), 0);
      out[v] = r;
    });
    return out;
  }
  // пишем на диск не чаще раза в 15 секунд, старше полугода — выбрасываем
  setInterval(() => {
    if (!_funnelDirty) return;
    _funnelDirty = false;
    const f = funnelData(), cut = mskDay(Date.now() - 183 * 864e5);
    Object.keys(f.days).forEach((k) => { if (k < cut) delete f.days[k]; });
    writeJson(FUNNEL_FILE, f);
  }, 15000);

  // Языки телефонов посетителей витрины (18.09.2026): сколько людей с телефонами
  // на каждом языке зашло всего и сколько из них с рекламы. Отдельный файл,
  // воронку не трогает. Храним только код языка и случайный номер браузера.
  const LANGS_FILE = path.join(DIR, "langs.json");
  let _langs = null, _langsDirty = false;
  function langHit(lang, vid, fromAds) {
    lang = adsource.readLang(null, { lang });
    vid = String(vid || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
    if (!lang || vid.length < 6) return;
    if (!_langs) _langs = readJson(LANGS_FILE, null) || { days: {} };
    const day = mskDay(Date.now());
    const d = _langs.days[day] || (_langs.days[day] = {});
    const l = d[lang] || (d[lang] = { all: [], ads: [] });
    if (l.all.indexOf(vid) < 0 && l.all.length < 20000) { l.all.push(vid); _langsDirty = true; }
    if (fromAds && l.ads.indexOf(vid) < 0 && l.ads.length < 20000) { l.ads.push(vid); _langsDirty = true; }
  }
  setInterval(() => {
    if (!_langsDirty) return;
    _langsDirty = false;
    const cut = mskDay(Date.now() - 183 * 864e5);
    Object.keys(_langs.days).forEach((k) => { if (k < cut) delete _langs.days[k]; });
    writeJson(LANGS_FILE, _langs);
  }, 15000);

  app.post("/esim/api/ev", (req, res) => {
    const b = req.body || {};
    if (b.adm) return res.json({ success: true, skipped: true });   // свои заходы с админ-кодом не считаем
    if (b.step === "visit" && b.lang) { try { langHit(b.lang, b.vid, !!b.ad); } catch (_) {} }
    if (b.step === "visit" && b.ig != null && b.src !== "bot") { try { igMark(b.vid, b.ig); } catch (_) {} }
    if (b.step === "visit" && b.tag && b.src !== "bot") { try { tagMark(b.vid, b.tag); } catch (_) {} }
    if (b.step === "start" && b.ig != null && b.src === "bot") { try { igMark(b.vid, b.ig, "igBot"); } catch (_) {} }
    if (b.step === "visit" && b.tgch != null && b.src !== "bot") { try { igMark(b.vid, b.tgch, "tgch"); } catch (_) {} }
    // заход из рекламы Meta (13.10.2026) — для ежедневного отчёта tools/metaReport.js
    if (b.step === "visit" && b.fb && b.src !== "bot") { try { igMark(b.vid, b.fb, "fb"); } catch (_) {} }
    if (b.step === "start" && b.tgch != null && b.src === "bot") { try { igMark(b.vid, b.tgch, "tgchBot"); } catch (_) {} }
    // откуда открыли бота (?start=sms, email, tg, ref_…): для канала его покупок (10.10.2026)
    if (b.step === "start" && b.from && b.src === "bot") {
      try {
        const v = String(b.vid || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32), f = funnelData();
        if (v.length >= 6) { f.botSrc = f.botSrc || {}; if (!f.botSrc[v]) { f.botSrc[v] = String(b.from).toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 40); _funnelDirty = true; } }
      } catch (_) {}
    }
    if (b.ab === "old" || b.ab === "new") abMark(b.vid, b.ab);
    if ((b.ab === "days" || b.ab === "list") && b.src === "bot") abMark(b.vid, b.ab, "abBot");
    res.json({ success: funnelHit(String(b.src || "site"), String(b.step || ""), b.vid) });
  });

  function funnelFor(from, to, withTest, srcFilter) {
    const f = funnelData();
    const h = readJson(FUNNEL_HISTORY_FILE, null) || { days: {} };
    const since = h.since ? Math.min(h.since, f.since) : f.since;
    const inR = (day) => (!from || day >= from) && (!to || day <= to);
    const out = { since: mskDay(since), liveSince: mskDay(f.since), restored: !!h.since, site: {}, bot: {} };
    // источники за период — для списка в панели; с фильтром считаем только своих посетителей
    const tagDays = Object.keys(f.tags || {}).sort();
    out.tagsSince = tagDays[0] || null;
    const siteSrc = new Map();
    tagDays.filter(inR).forEach((day) => Object.entries(f.tags[day]).forEach(([v, k]) => {
      if (/^audit_test(\||$)/.test(k)) return;   // наши проверочные заходы
      if (!siteSrc.has(v)) siteSrc.set(v, k);
    }));
    const botVisits = new Set();
    Object.keys(f.days).filter(inR).forEach((day) => (((f.days[day].bot || {}).start) || []).forEach((v) => botVisits.add(v)));
    const cnt = {};
    const bump = (key, camp, side) => {
      const c = cnt[key] || (cnt[key] = { key, name: SRC_NAMES[key] || key, site: 0, bot: 0, camps: {} });
      c[side]++;
      if (camp) c.camps[camp] = (c.camps[camp] || 0) + 1;
    };
    siteSrc.forEach((k) => { const i = k.indexOf("|"); bump(i < 0 ? k : k.slice(0, i), i < 0 ? "" : k.slice(i + 1), "site"); });
    botVisits.forEach((v) => bump(botSrcKey((f.botSrc || {})[v]), "", "bot"));
    out.sources = Object.values(cnt).map((c) => Object.assign(c, { camps: Object.entries(c.camps).sort((a, b) => b[1] - a[1]).slice(0, 30) }))
      .sort((a, b) => (b.site + b.bot) - (a.site + a.bot));
    const flt = String(srcFilter || "").slice(0, 100);
    out.filter = flt || null;
    const match = (k) => k === flt || (flt.indexOf("|") < 0 && String(k).split("|")[0] === flt);
    const siteOk = flt ? new Set([...siteSrc].filter(([, k]) => match(k)).map(([v]) => v)) : null;
    const botOk = flt ? new Set([...botVisits].filter((v) => match(botSrcKey((f.botSrc || {})[v])))) : null;
    Object.keys(FUNNEL_STEPS).forEach((src) => {
      FUNNEL_STEPS[src].forEach((step) => {
        const u = new Set();
        [h.days, f.days].forEach((days) => Object.keys(days).filter(inR).forEach((day) => {
          ((days[day][src] || {})[step] || []).forEach((v) => {
            if (!withTest && v.indexOf("tg") === 0 && TEST_TG.indexOf(v.slice(2)) >= 0) return;   // свой чат
            if (flt && !(src === "site" ? siteOk : botOk).has(v)) return;   // не тот источник
            u.add(v);
          });
        }));
        out[src][step] = u.size;
      });
    });
    // оплатившие — из заказов, начиная с первых данных воронки (иначе доля выше 100%)
    const paid = readJson(ORDERS_FILE, []).filter((o) => o.status === "done" && o.paidAt && o.paidAt >= since &&
      inR(mskDay(o.paidAt)) && (withTest || !isTestOrder(o)) && !o.parentOrderId);
    out.site.paid = new Set(paid.filter((o) => !o.tgChatId && (!flt || (o.vid && siteOk.has(o.vid)))).map((o) => o.vid || o.custKey || o.email || o.id)).size;
    out.bot.paid = new Set(paid.filter((o) => o.tgChatId && (!flt || botOk.has("tg" + o.tgChatId))).map((o) => String(o.tgChatId))).size;
    if (flt) {   // выручка отфильтрованных оплат — сразу видно, сколько принёс источник
      const mine = paid.filter((o) => (!o.tgChatId && o.vid && siteOk.has(o.vid)) || (o.tgChatId && botOk.has("tg" + o.tgChatId)));
      out.filterRevenue = mine.reduce((a, o) => a + (o.payTotalRub || o.priceRub || 0), 0);
    }
    return out;
  }

  // Закрытие суток (с 18.09.2026): в 00:00 МСК прошедший день фиксируется —
  // выручка, пакеты, себестоимость и каналы с курсом ЦБ этого дня. Без этого
  // себестоимость прошлых заказов пересчитывалась бы по сегодняшнему курсу и
  // вчерашняя маржа плавала бы вместе с долларом.
  const DAILY_FILE = path.join(DIR, "daily.json");
  async function closeDays() {
    const rate = await usdRate();
    const daily = readJson(DAILY_FILE, {});
    const today = mskDay(Date.now());
    const orders = readJson(ORDERS_FILE, []).filter((o) => o.status === "done" && o.paidAt && o.priceRub && !isTestOrder(o));
    const days = new Set(orders.map((o) => mskDay(o.paidAt)));
    let closed = 0;
    days.forEach((day) => {
      if (day >= today || daily[day]) return;
      const mine = orders.filter((o) => mskDay(o.paidAt) === day);
      const ch = {};
      mine.forEach((o) => {
        const k = channelOf(o), c = o.costUsd ? tsimCostRub(o.costUsd, rate) : 0;
        ch[k] = ch[k] || { orders: 0, revenue: 0, cost: 0 };
        ch[k].orders++; ch[k].revenue += o.priceRub; ch[k].cost += c;
      });
      daily[day] = { rate, closedAt: Date.now(), orders: mine.length,
        revenue: mine.reduce((a, o) => a + o.priceRub, 0),
        cost: Object.values(ch).reduce((a, x) => a + x.cost, 0), channels: ch };
      closed++;
    });
    if (closed) { writeJson(DAILY_FILE, daily); console.log("esim: закрыто суток", closed); }
    return closed;
  }
  // проверяем каждые 10 минут: сразу после полуночи вчерашний день закроется
  setTimeout(() => { closeDays().catch((e) => console.error("esim closeDays:", e.message)); }, 90 * 1000);
  setInterval(() => { closeDays().catch((e) => console.error("esim closeDays:", e.message)); }, 10 * 60 * 1000);

  // Остаток денег у поставщиков — плиткой в панели (просьба Андрея 23.09.2026).
  // У eSIM Access и MobiMatter баланс живой из их API (его раз в полчаса снимает
  // сторож в .esim/balancewatch.json), у TSim кредит считаем сами: внесено минус
  // закупки. Порог — тот же, на котором сторож пишет письмо.
  function supplierBalances(rate) {
    const w = readJson(BAL_WATCH_FILE, {});
    const list = [];
    if (eaMode() !== "0") list.push({ key: "ea", name: "eSIM Access", short: "EA",
      usd: (w.ea && w.ea.usd) != null ? w.ea.usd : null, ts: (w.ea && w.ea.ts) || null, low: EA_LOW_USD });
    if (provider.ready()) list.push({ key: "mm", name: "MobiMatter", short: "MM",
      usd: (w.mm && w.mm.usd) != null ? w.mm.usd : null, ts: (w.mm && w.mm.ts) || null, low: MM_LOW_USD });
    if (tsimOn()) list.push({ key: "ts", name: "TSim", short: "TSim", credit: true,
      usd: tsimLeftUsd(), ts: Date.now(), low: TSIM_RESERVE_USD });
    const known = list.filter((x) => Number.isFinite(x.usd));
    const totalUsd = Math.round(known.reduce((a, x) => a + x.usd, 0) * 100) / 100;
    return { list, totalUsd, totalRub: Math.round(totalUsd * rate),
      // TSim (кредит) в красный не красит: при остатке ниже резерва его пакеты прячутся сами, а с 07.10.2026
      // он на паузе с нулём — плитка баланса горела красным постоянно при полных EA и MM (аудит 16.11.2026)
      low: known.some((x) => !x.credit && x.usd < x.low), stale: known.some((x) => x.ts && Date.now() - x.ts > 3 * 3600e3) };
  }

  function refundsSum(from, to, kind) {
    const inR = (day) => (!from || day >= from) && (!to || day <= to);
    return refundsLoad().filter((x) => x.kind === kind && inR(mskDay(x.ts))).reduce((a, x) => a + (x.rub || 0), 0);
  }
  // Обращение = один человек с вопросом: чат, форма «не получается подключить»,
  // чат на странице обращения — всё это один случай, если контакт тот же.
  // Не решено = закончилось возвратом денег (на карту или на баланс).
  // Причины обращений: размечает робот (doctor.classifyCase), храним по ключу обращения
  const CASE_REASONS_FILE = path.join(DIR, "case-reasons.json");
  function caseText(c, chats, forms) {
    const out = [];
    c.src.forEach((s) => {
      if (s.type === "chat") {
        const ch = chats.find((x) => x.id === s.id);
        if (!ch) return;
        out.push("ЧАТ " + (ch.tgChatId ? "в телеграм-боте" : "на сайте") + ":");
        (ch.messages || []).slice(-40).forEach((m) =>
          out.push((m.from === "client" ? "Клиент" : m.from === "operator" ? "Оператор" : "Робот") + ": " + String(m.text || "").slice(0, 700)));
      } else {
        const h = forms.find((x) => x.id === s.id);
        if (!h) return;
        out.push("ФОРМА «не получается подключить»: телефон " + (h.model || "?") + "; пробовал: " + (h.tried || "—") +
          "; ошибка: " + (h.error || "—") + "; комментарий: " + (h.note || "—") + (h.result ? "; ответ: " + h.result : "") + (h.tag ? "; метка: " + h.tag : ""));
      }
    });
    if (c.refund) out.push("ИТОГ ПО ДЕНЬГАМ: вернули " + (c.refund === "card" ? "на карту" : "на баланс VOYO mobile"));
    return out.join("\n");
  }
  let _reasonsBusy = false;
  async function reasonsTick() {
    if (_reasonsBusy || !doctor.aiOn()) return;
    _reasonsBusy = true;
    try {
      const store = readJson(CASE_REASONS_FILE, {});
      const chats = support.loadChats(), forms = readJson(HELP_FILE, []);
      const list = serviceFor("", "", false, 0).list;
      let n = 0;
      for (const c of list) {
        const have = store[c.key];
        if (have && have.upd >= c.last) continue;
        if (Date.now() - c.last < 15 * 60 * 1000) continue;   // разговор ещё идёт — разметим позже
        if (n++ >= 8) break;
        const r = await doctor.classifyCase(caseText(c, chats, forms)).catch((err) => { console.error("esim причины:", err.message); return null; });
        if (!r) continue;
        store[c.key] = Object.assign(r, { upd: c.last });
        writeJson(CASE_REASONS_FILE, store);
      }
    } finally { _reasonsBusy = false; }
  }
  setTimeout(() => { reasonsTick().catch(() => {}); }, 2 * 60 * 1000);
  setInterval(() => { reasonsTick().catch(() => {}); }, 20 * 60 * 1000);

  function serviceFor(from, to, withTest, rate) {
    const inR = (day) => (!from || day >= from) && (!to || day <= to);
    const norm = (v) => { const s = String(v || "").toLowerCase(); const d = s.replace(/\D/g, "");
      const m = (s.match(/[^\s]+@[^\s]+/) || [])[0]; return d.length >= 10 ? "p:" + d.slice(-10) : (m ? "e:" + normEmail(m) : ""); };
    const cases = new Map();
    const allOrders = readJson(ORDERS_FILE, []);
    const ordersOfChat = (c) => {
      const o = (/[?&]o=([A-Za-z0-9-]+)/.exec(String(c.page || "")) || [])[1];
      return allOrders.filter((x) => x.status === "done" && (
        (o && (x.mmOrderId === o || x.parentOrderId === o)) || (c.vid && x.vid === c.vid)));
    };
    const add = (key, ts, extra, src) => {
      let c = cases.get(key);
      if (!c) { c = { key, ts, last: ts, src: [] }; cases.set(key, c); }
      c.ts = Math.min(c.ts, ts); c.last = Math.max(c.last, src.last || ts);
      if (extra && extra.tg) c.tg = extra.tg;
      if (extra && extra.oids) c.oids = (c.oids || []).concat(extra.oids);
      if (extra && extra.who && !c.who) c.who = extra.who;
      c.src.push(src);
    };
    const forms = readJson(HELP_FILE, []);
    forms.forEach((h) => {
      if (!inR(mskDay(h.ts))) return;
      if (!withTest && isTestChat({ contact: h.contact })) return;
      add(norm(h.contact) || "f:" + h.id, h.ts, { who: h.contact || "" },
        { type: "form", id: h.id, last: h.answeredAt || h.ts, open: !h.answered });
    });
    support.loadChats().forEach((c) => {
      const first = (c.messages || []).find((m) => m.from === "client");
      if (!first || !inR(mskDay(first.ts))) return;
      if (!withTest && isTestChat(c)) return;
      const formId = (/\/esim\/case\/([a-f0-9]+)/.exec(String(c.page || "")) || [])[1];
      const form = formId && forms.find((h) => h.id === formId);
      // Контакта в чате нет — берём его из заказа: человек писал со страницы своей eSIM
      // (/esim/my?o=…) или из того же браузера, где покупал. 02.10.2026 так потерялся
      // возврат 639 ₽: чат был без контакта, и обращение числилось решённым без возврата.
      const mine = ordersOfChat(c);
      const buyer = mine.find((o) => o.email || o.phone) || null;
      const key = norm(c.contact) || (form && norm(form.contact)) || (buyer ? norm(buyer.phone || buyer.email) : "") ||
        (c.tgChatId ? "t:" + c.tgChatId : "") || (formId ? "f:" + formId : "c:" + c.id);
      const msgs = c.messages || [];
      add(key, first.ts, { tg: c.tgChatId || null, oids: mine.map((o) => o.id),
          who: c.contact || (form && form.contact) || (buyer ? buyer.email || buyer.phone : "") || (c.tgChatId ? "Telegram" : "") },
        { type: "chat", id: c.id, tg: !!c.tgChatId, last: (msgs[msgs.length - 1] || first).ts });
    });
    const refunds = refundsLoad();
    let card = 0, balance = 0, open = 0;
    const linked = new Set();   // возвраты, которые пришли из обращений
    const waiting = new Set(supportForPanel().chats.filter((c) => c.waiting).map((c) => c.id));
    cases.forEach((c, key) => {
      const hit = refunds.find((r) => r.ts >= c.ts - 864e5 && (
        (key.indexOf("p:") === 0 && String(r.phone || "").replace(/\D/g, "").slice(-10) === key.slice(2)) ||
        (key.indexOf("e:") === 0 && (normEmail(r.email || "") === key.slice(2) || r.custKey === key.slice(2))) ||
        (key.indexOf("t:") === 0 && String(r.tgChatId || "") === key.slice(2)) ||
        (c.tg && String(r.tgChatId || "") === String(c.tg)) ||
        (c.oids && (r.orderIds || []).some((id) => c.oids.indexOf(id) >= 0))));
      if (hit) { c.refund = hit.kind; linked.add(hit.id); if (hit.kind === "card") card++; else balance++; }
    });
    const total = cases.size, refunded = card + balance;
    const pct = (n) => (total ? Math.round(n / total * 1000) / 10 : 0);
    // список обращений с причиной и итогом (свёрнутая подобласть в панели)
    const store = readJson(CASE_REASONS_FILE, {});
    const list = Array.from(cases.values()).sort((x, y) => y.ts - x.ts);
    const reasons = {};
    const rows = list.map((c) => {
      const r = store[c.key] || null;
      const reason = r ? r.reason : "";
      if (reason) reasons[reason] = (reasons[reason] || 0) + 1;
      const isWait = c.src.some((s) => waiting.has(s.id) || s.open);
      const ch = Array.from(new Set(c.src.map((s) => (s.type === "form" ? "форма" : s.tg ? "бот" : "чат"))));
      return { ts: c.ts, ch: ch.join(", "), who: c.who || "", reason, summary: r ? r.summary : "",
        stale: !!(r && r.upd < c.last), status: c.refund === "card" ? "card" : c.refund ? "balance" : isWait ? "wait" : "ok" };
    });
    // Ответ человека: от момента, когда человек стал ждать оператора (робот позвал или
    // последнее сообщение клиента перед ответом), до первого ответа оператора
    const waits = [];
    let longOpen = 0;
    support.loadChats().forEach((c) => {
      const msgs = c.messages || [];
      const first = msgs.find((m) => m.from === "client");
      if (!first || !inR(mskDay(first.ts))) return;
      if (!withTest && isTestChat(c)) return;
      const op = msgs.find((m) => m.from === "operator" && (!c.escAt || m.ts > c.escAt));
      if (!op) {
        if (c.escAt && Date.now() - c.escAt > 3600e3) longOpen++;
        return;
      }
      const before = msgs.filter((m) => m.from === "client" && m.ts < op.ts).pop();
      const start = c.escAt && c.escAt < op.ts ? c.escAt : (before ? before.ts : first.ts);
      waits.push(Math.max(0, op.ts - start));
    });
    forms.forEach((h) => {
      if (!inR(mskDay(h.ts))) return;
      if (!withTest && isTestChat({ contact: h.contact })) return;
      const at = h.humanAt || (h.answered && h.result !== "ok" ? h.answered : 0);
      if (at) waits.push(Math.max(0, at - h.ts));
    });
    waits.sort((x, y) => x - y);
    const human = { n: waits.length, within1h: waits.filter((w) => w <= 3600e3).length, longOpen,
      medianMin: waits.length ? Math.round(waits[Math.floor((waits.length - 1) / 2)] / 60000) : null };
    human.over1h = human.n - human.within1h;

    const rated = support.loadChats().filter((c) => c.rate && inR(mskDay(c.rate.at)) && (withTest || !isTestChat(c)));
    const rates = { yes: rated.filter((c) => c.rate.v === "yes").length, no: rated.filter((c) => c.rate.v === "no").length };

    // расход на робота-поддержку за период: ответы, разметка причин, сборка базы опыта
    const use = (() => { try { return JSON.parse(fs.readFileSync(path.join(DIR, "doctor-usage.json"), "utf8")) || []; } catch (_) { return []; } })()
      .filter((x) => x && x.ts && inR(mskDay(x.ts)));
    const botUsd = use.reduce((s, x) => s + (x.usd || 0), 0);
    return { list, cases: rows, reasons, botUsd: Math.round(botUsd * 100) / 100, botRub: Math.round(botUsd * (rate || 0)),
      botAnswers: use.filter((x) => !x.kind).length, human, rates,
      total, solved: total - refunded, solvedPct: pct(total - refunded), refunded, refundedPct: pct(refunded),
      refundCard: card, refundBalance: balance, waiting: waiting.size,
      rubCard: refundsSum(from, to, "card"), rubBalance: refundsSum(from, to, "balance"),
      // вернули без обращения в поддержку (например, сами заметили проблему и вернули)
      rubNoCase: refunds.filter((r) => !linked.has(r.id) && inR(mskDay(r.ts))).reduce((a, r) => a + (r.rub || 0), 0),
      agent: agentMoney(from, to, inR, allOrders, botUsd, rate) };
  }
  // Плитка «Поддержка в $» (16.12.2026, Андрей): модель, замены за наш счёт, что поставщики вернули, что вернули клиентам
  function agentMoney(from, to, inR, allOrders, tokensUsd, rate) {
    const f = from ? Date.parse(from + "T00:00:00+03:00") : 0, t = to ? Date.parse(to + "T23:59:59+03:00") : Date.now();
    const st = agent.stats(f, t);
    const gifts = allOrders.filter((o) => o.giftFor && o.status === "done" && inR(mskDay(o.paidAt || o.ts)));
    const back = allOrders.filter((o) => o.supplierRefund && o.supplierRefund.state === "Refunded" && inR(mskDay(o.supplierRefund.refundedAt || o.supplierRefund.asked || 0)));
    const r2 = (x) => Math.round(x * 100) / 100;
    return { on: agent.on(), shadow: agent.shadow(), cases: st.cases, solved: st.solved, escalated: st.escalated, agentUsd: st.agentUsd,
      tokensUsd: r2(tokensUsd), giftsN: gifts.length, giftsUsd: r2(gifts.reduce((a, o) => a + Number(o.costUsd || 0), 0)),
      backN: back.length, backUsd: r2(back.reduce((a, o) => a + Number(o.supplierRefund.refundedUsd || o.costUsd || 0), 0)),
      cardWait: allOrders.filter((o) => o.cardRefund && !o.cardRefund.doneAt).length,
      // 17.12.2026 (Андрей): замены уже в себестоимости и прибыли — в расход поддержки второй раз не берём
      spentUsd: r2(tokensUsd), spentRub: Math.round(tokensUsd * (rate || 0)) };
  }

  // Обращения из чата — чтобы их было видно не только в почте (23.09.2026).
  // «Без ответа» — последнее слово за человеком, а оператор ещё не отвечал.
  function supportForPanel() {
    const chats = support.loadChats().slice(0, 60).map((c) => {
      const msgs = (c.messages || []).slice(-30);
      const last = msgs[msgs.length - 1] || null;
      const lastClient = msgs.filter((m) => m.from === "client").pop() || null;
      const answered = msgs.some((m) => m.from === "operator" &&
        (!lastClient || m.ts > lastClient.ts));
      return { id: c.id, ts: c.ts, lastAt: c.lastAt || c.ts, page: c.page || "", contact: c.contact || "",
        tg: !!c.tgChatId, auto: !!c.autoDiag, answered,
        // 16.12.2026: ждёт — только если после клиента никто не ответил (ни оператор, ни робот), чат не закрыт и это не «спасибо»
        waiting: !!lastClient && !answered && !c.resolvedAt && !(THANKS_RE.test(lastClient.text) && lastClient.text.length < 60) &&
          !msgs.some((m) => m.from === "bot" && m.ts > lastClient.ts && m.text !== support.AUTO_REPLY && !/^Получилось решить вопрос/.test(m.text)),
        last: last ? last.text.slice(0, 160) : "", messages: msgs };
    });
    // обращения с формы «не получается подключить»: те же карточки, что и чаты
    const forms = readJson(HELP_FILE, []).slice(0, 40).map((h) => ({
      id: h.id, ts: h.ts, contact: h.contact || "", model: h.model || "", tried: h.tried || "",
      error: h.error || "", note: h.note || "", answered: !!h.answered, result: h.result || "",
      refundAsked: h.refundAsked || null, tag: h.tag || "",
      shot: h.shot ? "/esim/api/help/shot/" + h.id + "?k=" + shotKey(h.id) : null,
      caseUrl: BASE_URL + "/esim/case/" + h.id,
    }));
    return { windowOpen: support.mailWindowOpen(), chats, forms,
      waiting: chats.filter((c) => c.waiting).length + forms.filter((f) => !f.answered).length };
  }

  app.get("/esim/api/adm/stats", async (req, res) => {
    if (!isAdm(req)) return res.status(403).json({ success: false });
    try {
      const rate = await usdRate();
      const spend = loadSpend();
      const rates = acqRates(spend);
      const from = String(req.query.from || "").slice(0, 10);
      const to = String(req.query.to || "").slice(0, 10);
      const inRange = (day) => (!from || day >= from) && (!to || day <= to);
      const withTest = req.query.test === "1";
      const all = readJson(ORDERS_FILE, []).filter((o) => withTest || !isTestOrder(o));
      const testCount = readJson(ORDERS_FILE, []).filter((o) => o.status === "done" && o.paidAt && isTestOrder(o)).length;
      const paid = all.filter((o) => o.status === "done" && o.paidAt && o.priceRub)
        .filter((o) => inRange(mskDay(o.paidAt)));
      const daily = readJson(DAILY_FILE, {});
      const costOf = (o) => {
        if (!o.costUsd) return 0;
        // поставщик вернул нам деньги за пакет — себестоимости нет (12.10.2026)
        if (o.supplierRefund && o.supplierRefund.state === "Refunded") return 0;
        const d = daily[mskDay(o.paidAt)];
        return tsimCostRub(o.costUsd, (d && d.rate) || rate);   // закрытый день — по курсу того дня
      };

      const days = new Map();
      const chans = new Map();
      let revenue = 0, cost = 0, acqExact = 0, refSpend = 0;
      paid.forEach((o) => {
        const day = mskDay(o.paidAt), c = costOf(o);
        const fee = acqFeeOf(o, rates);
        revenue += o.priceRub; cost += c; acqExact += fee;
        const one = o.groupOf ? 0 : 1;          // заказ = платёж; доп. eSIM из того же платежа — не новый заказ
        const d = days.get(day) || { day, revenue: 0, orders: 0, esims: 0, cost: 0 };
        d.revenue += o.priceRub; d.orders += one; d.esims++; d.cost += c; days.set(day, d);
        const k = channelOf(o);
        const ch = chans.get(k) || { key: k, name: channelName(k), orders: 0, esims: 0, revenue: 0, cost: 0, spend: 0, acq: 0, revSite: 0, revBot: 0 };
        ch.orders += one; ch.esims++; ch.revenue += o.priceRub; ch.cost += c; ch.acq += fee;
        // рекомендация: пригласившему начислили бонус — это наш расход на канал
        if (k === "referral" && o.refBy) { ch.spend += REF_BONUS_RUB; refSpend += REF_BONUS_RUB; }
        if (o.tgChatId) ch.revBot += o.priceRub; else ch.revSite += o.priceRub;
        chans.set(k, ch);
      });
      // Замены за наш счёт (цена 0 ₽) — тоже себестоимость. До 16.11.2026 их в расходах не было вовсе:
      // фильтр оплат требует priceRub, и замена KDDI в Японии за $22,55 прибыль не уменьшала.
      // Отменённая замена (деньги вернулись на баланс) и возвращённая поставщиком — 0, как и у продаж.
      let giftCost = 0;
      all.filter((g) => g.giftFor && g.status === "done" && g.paidAt && !g.priceRub && inRange(mskDay(g.paidAt))).forEach((g) => {
        const c = costOf(g);
        if (!c) return;
        giftCost += c; cost += c;
        const day = mskDay(g.paidAt);
        const d = days.get(day) || { day, revenue: 0, orders: 0, esims: 0, cost: 0 };
        d.cost += c; days.set(day, d);
        const orig = all.find((x) => x.id === g.giftFor);
        const ch = orig && chans.get(channelOf(orig));
        if (ch) ch.cost += c;
      });
      spend.items.filter((x) => inRange(String(x.date || ""))).forEach((x) => {
        const ch = chans.get(x.channel) || { key: x.channel, name: channelName(x.channel), orders: 0, revenue: 0, cost: 0, spend: 0, revSite: 0, revBot: 0 };
        ch.spend += Number(x.rub) || 0; chans.set(x.channel, ch);
      });
      // Наш визовый Telegram-канал (ссылки ?utm_source=tg_channel и t.me/…?start=tgch):
      // строка видна всегда, даже пока оплат по ней нет (Андрей, 13.10.2026)
      const smsSpend = Math.round(smsAttr().sends.filter((x) => inRange(mskDay(x.at))).reduce((a, x) => a + (Number(x.cost) || 0), 0));
      if (smsSpend) {
        const ch = chans.get("sms") || { key: "sms", name: channelName("sms"), orders: 0, esims: 0, revenue: 0, cost: 0, spend: 0, acq: 0, revSite: 0, revBot: 0 };
        ch.spend += smsSpend; chans.set("sms", ch);
      }
      ["tg_channel", "meta", "referral", "office"].forEach((k) => {   // office — QR в офисах, строка видна и без оплат
        if (!chans.has(k)) chans.set(k, { key: k, name: channelName(k), orders: 0, esims: 0, revenue: 0, cost: 0, spend: 0, acq: 0, revSite: 0, revBot: 0 });
      });
      const adSpend = spend.items.filter((x) => inRange(String(x.date || "")))
        .reduce((a, x) => a + (Number(x.rub) || 0), 0) + refSpend +   // плюс бонусы за рекомендации
        Math.round(smsAttr().sends.filter((x) => inRange(mskDay(x.at))).reduce((a, x) => a + (Number(x.cost) || 0), 0));   // и наши SMS
      const acq = Math.round(acqExact);
      const acqPct = revenue ? Math.round(acqExact / revenue * 10000) / 100 : 0;   // средний за период

      // клиенты: считаем только тех, у кого есть оплаченный заказ
      const cust = loadCustomers();
      const byCust = new Map();
      // Ключевое слово из рекламы: utm_term (Директ подставляет его сам, в Google —
      // только если в шаблоне ссылки стоит {keyword}). Берём по первому заказу.
      const termOf = (o) => { const a = (o.ads && (o.ads.first || o.ads)) || {}; return String(a.utm_term || a.keyword || "").slice(0, 80); };
      // В списке все, кто хотя бы пробовал купить: с 20.09.2026 письма об оплатах и
      // сорвавшихся покупках не уходят, поэтому здесь видно и удачные, и неудачные
      // попытки — с пометкой и причиной.
      const whyOf = (o) => {
        const e = String(o.error || "").slice(0, 160);
        if (o.status === "paid_failed") return "Оплата прошла, а выдача не удалась" + (e ? ": " + e : "") + ". Нужно выдать вручную.";
        if (o.status === "fulfilling") return "Выдача идёт" + (Date.now() - (o.ts || 0) > 6 * 60000 ? " дольше обычного — проверить" : "");
        if (o.status === "pending") return "Нажал «Оплатить», но оплата не завершена" + (o.abandonMail > 0 ? " (письмо с напоминанием отправлено)" : "");
        if (o.status === "canceled") return "Заказ отменён" + (o.note ? ": " + String(o.note).slice(0, 80) : "");
        if (o.status === "lead") return "Оставил заявку, до оплаты не дошёл";
        return "";
      };
      // замена за наш счёт — не покупка клиента (16.11.2026: из-за неё считалось 23 «повторных» вместо 21)
      all.filter((o) => !isTestOrder(o) && !o.giftFor).forEach((o) => {
        const key = o.custKey || normEmail(o.email) || (o.tgChatId ? "tg:" + o.tgChatId : "") || (o.phone ? digits(o.phone) : "");
        if (!key) return;
        const c = byCust.get(key) || { key, orders: 0, revenue: 0, first: Infinity, last: 0, channel: null, term: "",
          attempts: 0, failed: 0, problem: "", lastTry: 0, email: null, phone: null, tg: null };
        if (o.email) c.email = normEmail(o.email);
        if (o.phone) c.phone = o.phone;
        if (o.tgChatId) c.tg = String(o.tgChatId);
        c.lastTry = Math.max(c.lastTry, o.paidAt || o.ts || 0);
        if (o.status === "done" && o.paidAt) {
          c.orders += o.groupOf ? 0 : 1; c.revenue += o.priceRub || 0;
          if (o.paidAt < c.first) { c.first = o.paidAt; c.channel = channelOf(o); c.term = termOf(o); }
          c.last = Math.max(c.last, o.paidAt);
        } else if (!o.groupOf) {
          c.attempts++;
          if (o.status === "paid_failed" || o.status === "fulfilling") c.failed++;
          // показываем причину последней неудачи
          if (!c.problemTs || (o.ts || 0) >= c.problemTs) { c.problem = whyOf(o); c.problemTs = o.ts || 0; c.problemLabel = o.label || ""; }
          if (!c.channel) { c.channel = channelOf(o); c.term = termOf(o); }
        }
        byCust.set(key, c);
      });
      const customers = Array.from(byCust.values()).map((c) => {
        const rec = cust[c.key] || cust[normEmail(c.key)] || {};
        // ✅ — покупка состоялась; ❌ — деньги списаны, а eSIM не выдана (разбираться);
        // ⏳ — до оплаты не дошёл (брошенная корзина, напоминание уходит само)
        const mark = c.orders > 0 ? "ok" : (c.failed > 0 ? "fail" : "try");
        return Object.assign({}, c, { mark, refCode: rec.refCode || null, balanceRub: rec.balanceRub || 0,
          invitedBy: rec.invitedBy || null, name: c.key,
          problem: c.orders > 0 && c.failed === 0 ? "" : c.problem });
      }).sort((a, b) => (b.last || b.lastTry) - (a.last || a.lastTry));

      // промокоды: сколько раз вводили и сколько по ним продали
      const promos = readJson(PROMOS_FILE, {});
      const promoRevenue = {}, promoUses = {};
      all.filter((o) => o.status === "done" && o.promoCode).forEach((o) => {
        const k = String(o.promoCode).toUpperCase();
        promoRevenue[k] = (promoRevenue[k] || 0) + (o.priceRub || 0);
        promoUses[k] = (promoUses[k] || 0) + 1;
      });
      // Служебные коды (OWNER — покупки Андрея по себестоимости) в панели не
      // светим вовсе: к ней есть доступ не только у него.
      const HIDDEN = String(process.env.ESIM_PANEL_HIDE_PROMOS || "OWNER,OWNER989").split(",").map((x) => x.trim().toUpperCase());
      const promoList = Object.keys(promos).filter((code) => HIDDEN.indexOf(code.toUpperCase()) < 0)
        .map((code) => Object.assign({ code }, promos[code], { revenue: promoRevenue[code] || 0, usesPaid: promoUses[code] || 0 }));

      res.json({
        success: true, from: from || null, to: to || null, usdRate: rate,
        testShown: withTest, testCount,
        closedThrough: Object.keys(daily).sort().slice(-1)[0] || null,
        funnel: funnelFor(from, to, withTest, String(req.query.fsrc || "")),
        ig: igFor(from, to, withTest, SRC_SPECS.ig),
        tgch: igFor(from, to, withTest, SRC_SPECS.tgch),
        ab: abFor(from, to, withTest),
        abBot: abBotFor(from, to, withTest),
        blog: blogStatsFor(from, to, withTest, rate),
        support: supportForPanel(),
        service: (() => { const s = serviceFor(from, to, withTest, rate); delete s.list; return s; })(),
        balances: supplierBalances(rate),
        totals: {
          revenue, orders: paid.filter((o) => !o.groupOf).length, esims: paid.length, cost: Math.round(cost), acq, acqPct, acqPctIp: rates.ip, adSpend,
          giftCost: Math.round(giftCost),   // из них замены за наш счёт (уже внутри cost)
          refunds: refundsSum(from, to, "card"), refundsBalance: refundsSum(from, to, "balance"),
          refundPct: revenue ? Math.round(refundsSum(from, to, "card") / revenue * 1000) / 10 : 0,
          profit: Math.round(revenue - cost - acq - adSpend - refundsSum(from, to, "card")),
          avgCheck: paid.filter((o) => !o.groupOf).length ? Math.round(revenue / paid.filter((o) => !o.groupOf).length) : 0,
          customers: byCust.size, customersAll: Object.keys(cust).filter((k) => withTest || !isTestCustomerKey(k)).length,
        },
        days: Array.from(days.values()).sort((a, b) => (a.day < b.day ? -1 : 1))
          .map((d) => Object.assign(d, { cost: Math.round(d.cost), margin: Math.round(d.revenue - d.cost) })),
        smsCampaigns: (() => {
          const at = smsAttr(), m = new Map();
          const row = (k) => m.get(k) || m.set(k, { name: k, sent: 0, cost: 0, orders: 0, revenue: 0 }).get(k);
          at.sends.filter((x) => inRange(mskDay(x.at))).forEach((x) => { const r = row(x.campaign); r.sent++; r.cost += Number(x.cost) || 0; });
          paid.forEach((o) => { const k = at.byOrder.get(o.id); if (k && channelOf(o) === "sms") { const r = row(k); r.orders += o.groupOf ? 0 : 1; r.revenue += o.priceRub; } });
          return Array.from(m.values()).map((r) => Object.assign(r, { cost: Math.round(r.cost) })).sort((a, b) => b.sent - a.sent);
        })(),
        channels: Array.from(chans.values()).map((c) => {
          const margin = Math.round(c.revenue - c.cost - (c.acq || 0));
          return Object.assign({}, c, { cost: Math.round(c.cost), margin,
            profit: Math.round(margin - c.spend),
            drr: c.revenue ? Math.round(c.spend / c.revenue * 1000) / 10 : null,
            cpo: c.orders ? Math.round(c.spend / c.orders) : null,   // на оплату, не на eSIM
            roi: c.spend ? Math.round(margin / c.spend * 100) / 100 : null });
        }).sort((a, b) => b.revenue - a.revenue),
        customers, promos: promoList, spend: spend.items.slice().sort((a, b) => (a.date < b.date ? 1 : -1)),
      });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });

  // Расходы на рекламу и процент эквайринга правим руками из панели
  // ── Аналитика только на чтение по личному ключу (15.10.2026, для Петрова и его Claude) ──
  // Ключи в .env: ESIM_RO_KEYS="имя:ключ,имя2:ключ2". Только GET, ничего не пишет; почты,
  // телефоны и чаты клиентов замаскированы. Данные те же, что в панели dev.voyomobile.ru.
  function roWho(req) {
    const k = String(req.headers["x-key"] || req.query.key || "").trim();
    if (k.length < 20) return null;
    for (const pair of String(process.env.ESIM_RO_KEYS || "").split(",")) {
      const i = pair.indexOf(":"); if (i < 1) continue;
      const key = pair.slice(i + 1).trim();
      if (key.length >= 20 && crypto.timingSafeEqual(Buffer.from(crypto.createHash("sha256").update(key).digest()), Buffer.from(crypto.createHash("sha256").update(k).digest()))) return pair.slice(0, i).trim();
    }
    return null;
  }
  const _roHits = {};
  function roGate(req, res) {
    // вход в админку eSIM тоже открывает эти выгрузки — страница админки может строить по ним отчёты (19.10.2026)
    const who = roWho(req) || (isAdm(req) ? "admin" : null);
    if (!who) { res.status(403).json({ success: false, message: "Нет доступа: нужен ключ (заголовок X-Key или ?key=)." }); return null; }
    const m = Math.floor(Date.now() / 60000), h = _roHits[who] = (_roHits[who] && _roHits[who].m === m) ? _roHits[who] : { m, n: 0 };
    if (++h.n > 60) { res.status(429).json({ success: false, message: "Не чаще 60 запросов в минуту." }); return null; }
    console.log("esim ro: " + who + " " + req.path + (req.url.includes("?") ? " " + req.url.split("?")[1].replace(/key=[^&]*/g, "key=…") : ""));
    return who;
  }
  const roMaskEmail = (s) => s.replace(/([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, "$1***@$2");
  // телефон: +7/8 с любыми разделителями или 10–15 цифр подряд; даты «2026-10-17 13:07» не трогаем (19.10.2026)
  const roMaskStr = (s) => roMaskEmail(s)
    .replace(/(?<![\d-])(?:\+7|8|7)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?![\d-])/g, (m) => "***" + m.replace(/\D/g, "").slice(-2))
    .replace(/(?<!\d)\d{10,15}(?!\d)/g, (m) => "***" + m.slice(-2))
    .replace(/\btg:(\d+)/g, (_, d) => "tg:***" + d.slice(-2));
  function roMask(v, k) {
    if (v == null) return v;
    if (typeof v === "string") return /^(text|last|summary|contact)$/.test(k || "") ? (k === "summary" ? roMaskStr(v) : "[скрыто]") : roMaskStr(v);
    if (typeof v === "number" && /^(tg|chatId|tgChatId)$/.test(k || "")) return "***" + String(v).slice(-2);
    if (Array.isArray(v)) return v.map((x) => roMask(x, k));
    if (typeof v === "object") { const o = {}; for (const kk of Object.keys(v)) o[kk] = roMask(v[kk], kk); return o; }
    return v;
  }
  const roPort = () => process.env.PORT || 3000;

  // ═══ Поддержка для Андрея Петрова (20.10.2026, решение Андрея: «поддержку тоже ему передай,
  // пусть через свой Claude решает проблемы с клиентами»). Ключ ESIM_SUP_KEYS="petrov:<ключ>",
  // заголовок X-Sup-Key. Здесь контакты клиентов видны (без них не ответить), но денег и
  // поставщиков эти ручки не трогают: возврат, замена за наш счёт, бонусы — только Андрей.
  // Письма «нужен ответ» уходят на ESIM_SUPPORT_TO (Андрей, Петров, с 16.11.2026 и Зайцева), отвечать можно и
  // обычным ответом на письмо — см. esimchat.js.
  function supWho(req) {
    const k = String(req.headers["x-sup-key"] || "").trim();   // только заголовок: адреса запросов пишутся в журналы
    if (k.length >= 20) {
      for (const pair of String(process.env.ESIM_SUP_KEYS || "").split(",")) {
        const i = pair.indexOf(":"); if (i < 1) continue;
        const key = pair.slice(i + 1).trim();
        if (key.length >= 20 && crypto.timingSafeEqual(crypto.createHash("sha256").update(key).digest(), crypto.createHash("sha256").update(k).digest())) return pair.slice(0, i).trim();
      }
    }
    return isAdm(req) ? "admin" : null;
  }
  const _supHits = {};
  function supGate(req, res) {
    const who = supWho(req);
    if (!who) { res.status(403).json({ success: false, message: "Нет доступа: нужен ключ поддержки (заголовок X-Sup-Key)." }); return null; }
    const m = Math.floor(Date.now() / 60000), h = _supHits[who] = (_supHits[who] && _supHits[who].m === m) ? _supHits[who] : { m, n: 0 };
    if (++h.n > 60) { res.status(429).json({ success: false, message: "Не чаще 60 запросов в минуту." }); return null; }
    console.log("esim sup: " + who + " " + req.method + " " + req.path);
    return who;
  }
  const SUP_NAME = { petrov: "Андрей Петров", kate: "Екатерина Зайцева", admin: "Андрей", agent: "Робот поддержки" };   // kate с 16.11.2026, agent с 16.12.2026
  const supOrder = (o) => ({ id: o.id, paidAt: o.paidAt ? new Date(o.paidAt + 3 * 3600e3).toISOString().slice(0, 16).replace("T", " ") : null,
    label: o.label, email: o.email || null, phone: o.phone || null, priceRub: o.payTotalRub || o.priceRub, promo: o.promoCode || null,
    via: o.tgChatId ? "бот" : "сайт", brand: o.brand || "voyo", supplier: o.src || null, iccid: o.iccid || null,
    qrPage: !!o.myUrl, clientRefundRub: supClientRefund(o), supplierRefund: o.supplierRefund ? { state: o.supplierRefund.state, usd: o.supplierRefund.refundedUsd || null,
      at: o.supplierRefund.refundedAt || o.supplierRefund.asked || null, mailedAt: o.supplierRefund.mailedAt || null } : null, annulled: o.annulledAt ? "АННУЛИРОВАНА, не работает (" + (o.annulResult || "") + ")" : null,
    replacedFrom: (o.replacedFrom || []).length || 0, qrMail: o.qrMailErr ? "не ушло: " + o.qrMailErr : o.qrMailAt ? "ушло" : null,
    providerOrder: o.mmOrderId || null, giftFor: o.giftFor || null, payRub: o.giftFor ? 0 : Number(o.priceRub || 0),
    cardRefund: o.cardRefund ? { rub: o.cardRefund.rub, asked: o.cardRefund.askedAt, sentToKate: o.cardRefund.sentAt || null, done: o.cardRefund.doneAt || null } : null });
  // возвраты клиенту (журнал refunds.json): платёж на несколько eSIM записан на основной заказ, поэтому смотрим и «-2», «-3»
  function supClientRefund(o) {
    const base = String(o.id || "").replace(/-\d+$/, "");
    return readJson(REFUNDS_FILE, []).filter((r) => (r.orderIds || []).some((x) => x === o.id || x === base)).reduce((a, r) => a + Number(r.rub || 0), 0) || 0;
  }
  async function supStates(mine, raw) {
    const st = raw || await orderStates(mine).catch(() => []);
    // 16.12.2026 (Андрей): аннулированную робот назвал «скачана, не начата» — у поставщика профиль ещё виден.
    // Итог для клиента теперь в одном поле forClient, аннулированная никогда не «активна».
    return st.map((x) => {
      const ann = !!x.annulled;
      const forClient = x.forClient || stateForClient(x);
      return { order: x.o.id, label: x.ru || x.o.label, forClient, annulled: ann, installed: ann ? false : x.installed, active: ann ? false : x.active, expired: x.expired, usedUp: !!x.usedUp,
        totalGb: Math.round(x.total / 102.4) / 10, leftGb: Math.round(x.left / 102.4) / 10,
        deleted: !!(x.u && x.u.deleted), profile: (x.u && (x.u.profileStatus || x.u.status)) || null };
    });
  }
  const waitingChat = (c) => {
    const ms = c.messages || [];
    const lastClient = ms.filter((x) => x.from === "client").slice(-1)[0];
    const lastOp = ms.filter((x) => x.from === "operator").slice(-1)[0];
    return !!(lastClient && !c.resolvedAt && (!lastOp || lastOp.ts < lastClient.ts) && (c.mailedAt || 0) >= (lastOp ? lastOp.ts : 0) && c.mailedAt);
  };
  const supChatShort = (c) => ({ id: c.id, started: c.ts, lastAt: c.lastAt || c.ts, contact: c.contact || null,
    where: chatWhere(c), page: c.page || null, waiting: waitingChat(c),
    escalatedAt: c.mailedAt || null, resolvedAt: c.resolvedAt || null,
    last: ((c.messages || []).slice(-1)[0] || {}).text || "" });
  const caseLink = (id) => "https://voyomobile.ru/esim/case/" + id;

  app.get("/esim/api/sup", (req, res) => {
    if (!supGate(req, res)) return;
    res.json({ success: true, about: "Поддержка VOYO mobile / VSC mobile: чаты (сайт и телеграм-бот) и обращения с формы «Не получается подключить». Контакты клиентов видны — никому их не передавать.",
      auth: "Заголовок X-Sup-Key: <ключ>. Не чаще 60 запросов в минуту.",
      endpoints: {
        "GET /esim/api/sup/history?q=&days=60": "ИСТОРИЯ КЛИЕНТОВ — смотреть первым делом: по каждому человеку покупки, обращения, переписка, решения оператора, возвраты, замены и итог (status). q — телефон, почта, номер заказа или слово.",
        "GET /esim/api/sup/inbox": "Что ждёт человека: чаты, где робот не справился и клиенту ещё не ответили, и необработанные обращения.",
        "GET /esim/api/sup/chats?days=14": "Все чаты за период, коротко.",
        "GET /esim/api/sup/chat?id=": "Чат целиком + покупки клиента + живое состояние каждой eSIM у поставщика (установлена, активна, остаток, удалена) + досье, по которому отвечает робот.",
        "POST /esim/api/sup/reply {id, text}": "Ответ клиенту в чат. Из бота ответ уходит человеку в телеграм, на сайте появляется в окне чата. Длинные тире заменяются.",
        "POST /esim/api/sup/done {id}": "Отметить чат или обращение решённым (из «ждёт ответа» уходит).",
        "GET /esim/api/sup/cases?days=30": "Обращения с формы: контакт, модель телефона, текст ошибки, что уже сделано.",
        "GET /esim/api/sup/case?id=": "Обращение целиком + покупки + состояние eSIM + ссылка на личную страницу обращения клиента.",
        "POST /esim/api/sup/case-note {id, text}": "Личный ответ на странице обращения клиента (" + caseLink("<id>") + ").",
        "POST /esim/api/sup/mail {id, text}": "Письмо клиенту по обращению или чату на почту из обращения или из покупки; ответ клиента придёт Андрею и вам.",
        "POST /esim/api/sup/resend {order}": "Ещё раз отправить письмо «eSIM готова» с QR на почту покупки (только на неё). Ссылки на QR в ответах нет нарочно: контакт в чате не проверен.",
        "GET /esim/api/sup/find?q=": "Покупки по почте, телефону, номеру заказа, ICCID или номеру у поставщика + состояние eSIM.",
        "GET /esim/api/sup/kb": "Справочник поддержки: частые проблемы и как их решать (по нему отвечает робот первой линии).",
        "GET /esim/api/sup/replace-options?order=&country=FR": "Подбор замены eSIM: исходный пакет (сколько дней и ГБ осталось, входит ли нужная страна) и подходящие пакеты eSIM Access по себестоимости.",
        "POST /esim/api/sup/replace {order, productId, chat?, reason}": "Выдать замену за наш счёт — на ваше усмотрение. QR уходит клиенту на почту покупки и в чат (если чат его). Андрею и вам приходит письмо с себестоимостью.",
        "POST /esim/api/sup/annul {order, reason, clientAsked}": "clientAsked (только ключ Кати, с 09.12.2026): где клиент попросил вернуть деньги, например «чат cf2d09ca» или «письмо 09.12» — тогда можно аннулировать и без замены и без кнопки в обращении; пакет, которым пользовались (от 10 МБ), так не отключается. Аннулировать eSIM: старую после замены (обязательно после каждой replace), ту, по которой клиент попросил возврат, или ту, за которую клиенту вернули деньги. Правило Андрея 01.12.2026: при возврате СНАЧАЛА annul и возврат от поставщика (supplierRefund.state = Refunded), потом деньги клиенту в Т-Банке. Нетронутую поставщик возвращает на баланс (нескачанную сразу, скачанную — по письму, которое сервер отправит сам); использованную — только отключение. Итог — в find/chat: supplierRefund.state (Asked → Refunded). Список несделанных замен — inbox.annul.",
        "POST /esim/api/sup/supplier-mailed {order}": "Отметить, что поставщику (MobiMatter, TSim) написали о возврате вручную — видно в supplierRefund.mailedAt, чтобы не писать дважды.",
        "POST /esim/api/sup/cancel {order, reason}": "Отменить замену, которую клиент ещё не скачал: деньги возвращаются на баланс поставщика сразу. Покупку клиента так не отменить — это возврат, его решает Андрей Комисаренко.",
      },
      rules: "Замену eSIM за наш счёт выдаёте на своё усмотрение (replace-options → replace). Возврат денег, бонусы и промокоды — только Андрей Комисаренко: напишите ему на director@visa-sc.ru с номером заказа и сутью." });
  });

  // справочник, по которому отвечает робот первой линии (собирается из прошлых обращений)
  app.get("/esim/api/sup/kb", (req, res) => {
    if (!supGate(req, res)) return;
    let kb = ""; try { kb = fs.readFileSync(path.join(DIR, "support-kb.md"), "utf8"); } catch (_) {}
    res.type("text/plain; charset=utf-8").send(kb || "справочника пока нет");
  });
  app.get("/esim/api/sup/inbox", (req, res) => {
    if (!supGate(req, res)) return;
    const since = Date.now() - 14 * 864e5;
    const chats = support.loadChats().filter((c) => (c.lastAt || c.ts) > since && waitingChat(c)).map(supChatShort);
    const cases = readJson(HELP_FILE, []).filter((x) => x.ts > Date.now() - 30 * 864e5 && !x.answered && x.result !== "ok")
      .map((x) => ({ id: x.id, ts: x.ts, contact: x.contact, model: x.model, error: x.error, link: caseLink(x.id) }));
    const ords = readJson(ORDERS_FILE, []);
    const annul = ords.filter((g) => g.giftFor && g.giftBy && g.status === "done").map((g) => ({ g, o: ords.find((x) => x.id === g.giftFor) }))
      .filter((x) => x.o && x.o.status === "done" && !x.o.annulledAt)
      .map((x) => ({ order: x.o.id, old: x.o.mmOrderId, label: x.o.label, replacement: x.g.mmOrderId, by: x.g.giftBy, since: x.g.paidAt }));
    res.json({ success: true, chats, cases, annul });
  });
  app.get("/esim/api/sup/chats", (req, res) => {
    if (!supGate(req, res)) return;
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 14));
    const since = Date.now() - days * 864e5;
    res.json({ success: true, chats: support.loadChats().filter((c) => (c.lastAt || c.ts) > since).map(supChatShort) });
  });
  app.get("/esim/api/sup/chat", async (req, res) => {
    if (!supGate(req, res)) return;
    const c = support.findChat(req.query.id);
    if (!c) return res.status(404).json({ success: false, message: "чат не найден" });
    const mine = await ordersByContact(c.contact, c.page, c.vid).catch(() => []);
    const raw = mine.length ? await orderStates(mine).catch(() => []) : [];
    const states = await supStates(mine, raw);
    let dossier = null;
    try { dossier = doctor.dossier({ messages: c.messages, orders: mine, states: raw, ua: c.ua, ip: c.ip }); } catch (_) {}
    res.json({ success: true, chat: Object.assign(supChatShort(c), { ua: c.ua || null,
      messages: (c.messages || []).map((m) => ({ from: m.from === "client" ? "клиент" : m.from === "operator" ? "оператор" + (m.by ? " (" + m.by + ")" : "") : "робот", text: m.text, ts: m.ts, file: m.file ? { name: m.file.name, img: m.file.img, f: m.file.f } : undefined })) }),
      staffNotes: c.staffNotes || [], orders: mine.slice(0, 10).map(supOrder), states, dossier,
      note: mine.length ? null : "Покупок по контакту не нашли. Попросите почту или телефон, на которые оформляли eSIM, или ссылку со страницы «Мои eSIM»." });
  });
  // Сверка ответа с состоянием eSIM клиента перед отправкой (16.12.2026). Возвращает список противоречий.
  const _styleRefused = new Map();   // чат → когда ответ робота вернули как длинный (второй раз пропускаем)
  async function factGuard(contact, page, vid, text) {
    try {
      const mine = await ordersByContact(contact, page, vid).catch(() => []);
      if (!mine.length) return [];
      return doctor.factProblems(text, await orderStates(mine));
    } catch (_) { return []; }
  }
  app.post("/esim/api/sup/reply", express.json({ limit: "32kb" }), async (req, res) => {
    const who = supGate(req, res); if (!who) return;
    const b = req.body || {};
    let text = doctor.clean(String(b.text || "")).slice(0, 4000);
    if (!text) return res.status(400).json({ success: false, message: "пустой ответ" });
    if (who === "agent") {
      const c0 = support.findChat(String(b.id || ""));
      // без воды (16.12.2026): пустые фразы вырезаем, длинный ответ — один раз обратно на переписку
      text = doctor.stripFiller(text);
      const lng = doctor.styleProblems(text), lk = "len:" + String(b.id || "");
      if (lng.length && !_styleRefused.has(lk)) { _styleRefused.set(lk, Date.now()); return res.json({ success: false, message: "ОТКАЗ, ответ не отправлен. " + lng[0] }); }
      _styleRefused.delete(lk);
      const bad = c0 ? await factGuard(c0.contact, c0.page, c0.vid, text) : [];
      if (bad.length) return res.json({ success: false, message: "ОТКАЗ, ответ не отправлен: он противоречит данным. " + bad.join(" ") + " Перепиши строго по полю forClient (find или history)." });
    }
    const chat = support.operatorMessage(String(b.id || ""), text, SUP_NAME[who] || who);
    if (!chat) return res.status(404).json({ success: false, message: "чат не найден" });
    res.json({ success: true, sentTo: chat.tgChatId ? "телеграм" : "чат на сайте", text });
  });
  app.post("/esim/api/sup/done", express.json({ limit: "8kb" }), (req, res) => {
    const who = supGate(req, res); if (!who) return;
    const id = String((req.body || {}).id || "");
    const list = support.loadChats(), c = list.find((x) => x.id === id);
    if (c) { c.resolvedAt = Date.now(); c.resolvedBy = SUP_NAME[who] || who; support.saveChats(list); return res.json({ success: true, chat: id }); }
    const all = readJson(HELP_FILE, []), one = all.find((x) => x.id === id);
    if (one) { one.answered = one.answered || Date.now(); one.resolvedBy = SUP_NAME[who] || who; writeJson(HELP_FILE, all); return res.json({ success: true, case: id }); }
    res.status(404).json({ success: false, message: "нет такого чата или обращения" });
  });
  app.get("/esim/api/sup/cases", (req, res) => {
    if (!supGate(req, res)) return;
    const days = Math.min(180, Math.max(1, Number(req.query.days) || 30));
    res.json({ success: true, cases: readJson(HELP_FILE, []).filter((x) => x.ts > Date.now() - days * 864e5).map((x) => ({
      id: x.id, ts: x.ts, contact: x.contact, model: x.model, tried: x.tried, error: x.error, answered: !!x.answered,
      result: x.result || null, note: x.note || null, refundAsked: !!x.refundAsked, reissuedAt: x.reissuedAt || null,
      screenshot: !!x.shot, link: caseLink(x.id) })) });
  });
  app.get("/esim/api/sup/case", async (req, res) => {
    if (!supGate(req, res)) return;
    const one = readJson(HELP_FILE, []).find((x) => x.id === String(req.query.id || ""));
    if (!one) return res.status(404).json({ success: false, message: "обращение не найдено" });
    const mine = await ordersByContact(one.contact, "").catch(() => []);
    res.json({ success: true, case: Object.assign({}, one, { ip: undefined, link: caseLink(one.id) }),
      orders: mine.slice(0, 10).map(supOrder), states: mine.length ? await supStates(mine) : [] });
  });
  app.post("/esim/api/sup/case-note", express.json({ limit: "32kb" }), (req, res) => {
    const who = supGate(req, res); if (!who) return;
    const b = req.body || {};
    const all = readJson(HELP_FILE, []), one = all.find((x) => x.id === String(b.id || ""));
    if (!one) return res.status(404).json({ success: false, message: "обращение не найдено" });
    one.note = doctor.clean(String(b.text || "")).slice(0, 2000);
    one.answered = Date.now(); one.humanAt = one.humanAt || one.answered; one.noteBy = SUP_NAME[who] || who;
    writeJson(HELP_FILE, all);
    res.json({ success: true, link: caseLink(one.id), note: one.note });
  });
  app.post("/esim/api/sup/mail", express.json({ limit: "32kb" }), async (req, res) => {
    const who = supGate(req, res); if (!who) return;
    const b = req.body || {};
    const id = String(b.id || ""), text = doctor.clean(String(b.text || "")).slice(0, 4000);
    if (!text) return res.status(400).json({ success: false, message: "пустое письмо" });
    const one = readJson(HELP_FILE, []).find((x) => x.id === id);
    const chat = one ? null : support.findChat(id);
    if (!one && !chat) return res.status(404).json({ success: false, message: "нет такого чата или обращения" });
    const contact = one ? one.contact : chat.contact;
    let to = normEmail((String(contact || "").match(/[^\s]+@[^\s]+/) || [])[0] || "");
    if (!to) {
      const mine = await ordersByContact(contact, one ? "" : chat.page, one ? null : chat.vid).catch(() => []);
      to = normEmail((mine.find((o) => o.email) || {}).email || "");
    }
    if (!to) return res.json({ success: false, message: "почты клиента нет ни в обращении, ни в покупках — ответьте в чат" });
    const body = text + (one ? "\n\nВаше обращение: " + caseLink(one.id) : "") + "\n\nVOYO mobile";
    const viaBox = who === "agent" && process.env.SMTP_USER;
    const r = await opts.sendMail({ to, subject: "VOYO mobile: ответ по вашему вопросу" + (viaBox ? " [#" + id + "]" : ""), text: body,
      replyTo: viaBox ? process.env.SMTP_USER : support.TO }).catch((e) => ({ ok: false, error: e.message }));
    if (!r || r.ok === false) return res.json({ success: false, message: "письмо не ушло: " + ((r && r.error) || "ошибка почты") });
    if (chat) {   // служебная пометка — в staffNotes, клиент в окне чата её не видит
      const list = support.loadChats(), c2 = list.find((x) => x.id === chat.id);
      if (c2) { c2.staffNotes = (c2.staffNotes || []).concat([{ ts: Date.now(), by: SUP_NAME[who] || who, text: "Письмо клиенту на " + to + ": " + text }]).slice(-50); support.saveChats(list); }
    }
    console.log("esim sup: письмо клиенту", to, "от", who);
    res.json({ success: true, to });
  });
  app.post("/esim/api/sup/resend", express.json({ limit: "8kb" }), async (req, res) => {
    const who = supGate(req, res); if (!who) return;
    const id = String((req.body || {}).order || "");
    const o = readJson(ORDERS_FILE, []).find((x) => x.id === id && x.status === "done");
    if (!o || !o.email || !o.myUrl) return res.status(404).json({ success: false, message: "оплаченный заказ с почтой не найден" });
    const cust = getCustomer(o.custKey || o.email, false);
    const L = readyLetter(o, [{ myUrl: o.myUrl }], cust && cust.refCode);
    const r = await opts.sendMail({ to: o.email, subject: L.subject, html: L.html, text: L.text }).catch((e) => ({ ok: false, error: e.message }));
    console.log("esim sup: повтор письма с QR", o.id, "от", who);
    res.json({ success: !!(r && r.ok !== false), to: o.email });
  });
  // ── Замена eSIM за наш счёт — решение человека (21.10.2026, Андрей: «Петров пусть тоже имеет возможность
  // менять сим-карты на своё усмотрение через свой код»). Робот замены больше не выдаёт сам (AUTO_REPLACE),
  // поэтому подбор честный: пакеты «в день» сравниваются с «в день», срок — по оставшимся дням, страны —
  // нужные клиенту (?country=FR). Выдаёт только eSIM Access (там 8000+ пакетов и мгновенная выдача).
  // Нескачанную замену отменяет только оператор (/sup/cancel), сервер сам замены не гасит (с 13.11.2026).
  const supFindOrder = (q) => readJson(ORDERS_FILE, []).find((x) => x.status === "done" && [x.id, x.mmOrderId].indexOf(String(q || "")) >= 0) || null;
  async function supOriginal(o) {
    const cat = await getCatalog(false);
    const found = findProduct(cat, o.productId);
    const item = (found && found.item) || null;
    const u = await providerFor(o.mmOrderId).getUsage(o.mmOrderId).catch(() => null);
    const pk = ((u && u.packages) || [])[0] || {};
    const exp = pk.expiresAt ? Date.parse(pk.expiresAt) : 0;
    const daysLeft = exp ? Math.max(1, Math.ceil((exp - Date.now()) / 864e5)) : Number((item && item.days) || 0);
    const countries = ((u && u.countries) && u.countries.length ? u.countries : (item && item.countries) || []);
    return { cat, item, u, daysLeft, countries, leftGb: pk.totalMb ? Math.round((pk.totalMb - (pk.usedMb || 0)) / 102.4) / 10 : null };
  }
  app.get("/esim/api/sup/replace-options", async (req, res) => {
    if (!supGate(req, res)) return;
    try {
      const o = supFindOrder(req.query.order);
      if (!o) return res.status(404).json({ success: false, message: "оплаченный заказ не найден (order — наш номер или номер у поставщика)" });
      const g = await supOriginal(o);
      const need = String(req.query.country || "").toUpperCase().split(",").map((x) => x.trim()).filter((x) => /^[A-Z]{2}$/.test(x));
      const want = need.length ? need : g.countries;
      const it = g.item || {};
      const perDay = it.daily ? Number(it.dataGb || 0) : 0;
      const rate = await usdRate();
      const list = (g.cat.products || []).filter((p) => isEaId(p.id) && !isTestProduct(p) &&
        want.every((c) => (p.countries || []).indexOf(c) >= 0) && Number(p.days || 0) >= g.daysLeft &&
        (it.daily
          ? (p.unlimited || (p.daily ? Number(p.dataGb || 0) >= perDay : Number(p.dataGb || 0) >= perDay * g.daysLeft))
          : (p.unlimited || Number(p.dataGb || 0) >= Math.max(1, g.leftGb != null ? g.leftGb : Number(it.dataGb || 0)))))
        .sort((a, b) => Number(a.costUsd) - Number(b.costUsd)).slice(0, 12)
        .map((p) => ({ productId: p.id, title: p.title, countries: (p.countries || []).length, without: europeGaps(p),
          daily: !!p.daily, unlimited: !!p.unlimited, dataGb: p.dataGb, days: p.days, costUsd: p.costUsd, priceRub: retailFor(p, rate) }));
      res.json({ success: true,
        original: { order: o.id, label: o.label, paidRub: o.payTotalRub || o.priceRub, daysLeft: g.daysLeft, leftGb: g.leftGb,
          countries: g.countries.length, covers: want.map((c) => ({ country: c, inPackage: g.countries.indexOf(c) >= 0 })),
          installed: !!(g.u && g.u.installed), status: (g.u && g.u.status) || null },
        need: want.length > 12 ? want.length + " стран исходного пакета" : want,
        options: list,
        note: "Выбор за вами (Андрей Петров или Андрей Комисаренко). Дальше: POST /esim/api/sup/replace {order, productId, chat?, reason}. " +
          "Если страны клиента нет в исходном пакете — это не поломка: можно предложить купить пакет на эту страну или подарить его." });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });
  app.post("/esim/api/sup/replace", express.json({ limit: "16kb" }), async (req, res) => {
    const who = supGate(req, res); if (!who) return;
    const b = req.body || {}, by = SUP_NAME[who] || who;
    try {
      const o = supFindOrder(b.order);
      if (!o) return res.status(404).json({ success: false, message: "оплаченный заказ не найден" });
      const cat = await getCatalog(false);
      const found = findProduct(cat, String(b.productId || ""));
      const plan = found && found.item;
      if (!plan || !isEaId(plan.id) || isTestProduct(plan)) return res.status(400).json({ success: false, message: "productId — пакет eSIM Access из replace-options" });
      const reason = String(b.reason || "").slice(0, 300) || "замена по решению оператора";
      const fresh = await esimaccess.createOrder(plan.id);
      const orders = readJson(ORDERS_FILE, []);
      const gift = {
        id: crypto.randomBytes(6).toString("hex"), ts: Date.now(), status: "done",
        productId: plan.id, label: "eSIM " + (plan.title || "") + " · замена",
        priceRub: 0, listPriceRub: 0, email: o.email || null, phone: o.phone || null, lkPhone: o.lkPhone || undefined,
        custKey: o.custKey || normEmail(o.email) || null, tgChatId: o.tgChatId || null,
        base: o.base || BASE_URL, paidAt: Date.now(), src: "esimaccess",
        mmOrderId: fresh.orderId, iccid: fresh.iccid || null, costUsd: plan.costUsd || null,
        giftFor: o.id, giftReason: reason, giftBy: by, brand: o.brand,
      };
      gift.myUrl = myUrlFor(gift, fresh.orderId);
      orders.unshift(gift); writeJson(ORDERS_FILE, orders);
      console.log("esim sup: " + by + " выдал замену", gift.mmOrderId, "к заказу", o.id);
      const howTo = "Установите её по Wi-Fi: Настройки, Сотовая связь, Добавить eSIM, отсканируйте QR со страницы. " +
        "Выберите новую линию в «Сотовые данные» и включите для неё «Роуминг данных».";
      if (gift.email && opts && opts.sendMail) {
        opts.sendMail({ to: gift.email, subject: "VOYO mobile: ваша новая eSIM", replyTo: support.TO,
          text: "Здравствуйте! Выдали вам новую eSIM за наш счёт: " + (plan.title || "") + ".\n\nQR и остаток: " + gift.myUrl + "\n\n" + howTo + "\n\nVOYO mobile" })
          .catch((e) => console.error("esim sup replace mail:", e.message));
      }
      // в чат ссылку кладём, только если чат точно этого покупателя (открыт со страницы его eSIM или его почта)
      const chat = b.chat ? support.findChat(b.chat) : null;
      let toChat = false;
      if (chat && ((chat.page && chat.page.indexOf(o.mmOrderId) >= 0) || (chat.contact && o.email && normEmail(chat.contact) === normEmail(o.email)) || (chat.tgChatId && chat.tgChatId === o.tgChatId))) {
        support.operatorMessage(chat.id, "Выдали вам новую eSIM за наш счёт: " + (plan.title || "") + ".\n\nQR: " + gift.myUrl + "\n\n" + howTo, by);
        toChat = true;
      }
      if (who === "agent") {
        // 16.12.2026: робот поддержки сам и аннулирует старую (agent.tick), людям не пишем — итог в понедельничной сводке
        agent.note("replace", "Выдана замена " + gift.mmOrderId + " к " + o.mmOrderId, "Клиент: " + (o.email || o.phone || "—") + ". Себестоимость $" + (plan.costUsd || "?") + ". Причина: " + reason);
      } else {
      support.queueMail({
        subject: "VOYO eSIM: " + by + " выдал замену клиенту",
        text: by + " выдал замену за наш счёт.\n\nКлиент: " + (o.email || "—") + "\nБыло: " + (o.label || "—") + " (" + o.mmOrderId + ")\n" +
          "Выдали: " + (plan.title || "") + " (" + gift.mmOrderId + "), себестоимость $" + (plan.costUsd || "?") + "\nПричина: " + reason +
          (chat ? "\nЧат: " + chat.id : ""),
      });
      // Андрей 21.10.2026: «если Петров выдаёт за наш счёт симку — автоматически письмо ему, что надо другую аннулировать»
      const ME = { petrov: "ap@spt1.ru", kate: "ekaterina.z@visa-sc.ru", admin: "director@visa-sc.ru" }[who] || "director@visa-sc.ru";
      if (opts && opts.sendMail) {
        opts.sendMail({ to: ME, subject: "VOYO eSIM: замена выдана — аннулируйте старую eSIM " + o.mmOrderId,
          text: "Вы выдали замену клиенту " + (o.email || "—") + ".\n\nНовая: " + (plan.title || "") + " (" + gift.mmOrderId + ")\n" +
            "Старая: " + (o.label || "—") + " (" + o.mmOrderId + ") — её нужно аннулировать, когда клиент поставит новую.\n\n" +
            "Команда для Claude: POST /esim/api/sup/annul {\"order\":\"" + o.id + "\",\"reason\":\"выдана замена " + gift.mmOrderId + "\"}\n" +
            "Нескачанная старая отменится с возвратом денег на баланс сразу; скачанная отключится (неиспользованную поставщик вернёт по письму).\n" +
            "Невыполненные аннуляции видны в GET /esim/api/sup/inbox (annul)." }).catch((e) => console.error("esim sup annul mail:", e.message));
      }
      }
      res.json({ success: true, order: gift.id, providerOrder: gift.mmOrderId, page: gift.myUrl, costUsd: plan.costUsd, sentTo: { email: !!gift.email, chat: toChat },
        next: "Аннулируйте старую: POST /esim/api/sup/annul {order: \"" + o.id + "\"} — письмо с этим напоминанием уже ушло вам." });
    } catch (e) { console.error("esim sup replace:", e.message); res.status(500).json({ success: false, message: e.message }); }
  });
  // Аннулировать старую eSIM после замены (21.10.2026, Андрей). Только если к ней уже выдана замена —
  // иначе это отключение оплаченной услуги, его решает Андрей. Нескачанную/нетронутую — отмена с возвратом
  // (refundFromSupplier), скачанную и использованную — отзыв у eSIM Access, без возврата.
  app.post("/esim/api/sup/annul", express.json({ limit: "8kb" }), async (req, res) => {
    const who = supGate(req, res); if (!who) return;
    const by = SUP_NAME[who] || who, b = req.body || {};
    try {
      const all = readJson(ORDERS_FILE, []);
      const o = all.find((x) => x.status === "done" && [x.id, x.mmOrderId].indexOf(String(b.order || "")) >= 0);
      if (!o) return res.status(404).json({ success: false, message: "оплаченный заказ не найден" });
      const gift = all.find((x) => x.giftFor === o.id && x.status === "done");
      // 26.10.2026, Андрей: аннулировать можно и eSIM, за которую клиенту уже вернули деньги, — возврат у поставщика Петров доводит сам
      const refunded = supClientRefund(o) > 0;
      // 01.12.2026, Андрей: «клиенту возвращаем только после возврата от поставщика» — значит, аннулировать можно и до
      // возврата клиенту, если клиент сам попросил возврат (кнопка на странице обращения, help.json refundOrder)
      const asked = readJson(HELP_FILE, []).some((h) => h && h.refundOrder === o.id);
      // 09.12.2026, Андрей: Кате те же права, что у него, — аннулировать и запросить возврат у поставщика, когда клиент
      // просил вернуть деньги в чате, письмом или по телефону (не только кнопкой в обращении). Обязательно указать
      // clientAsked — где и как просил (чат cf2d09ca, письмо от …). Пакет, которым пользовались, так не отключаем:
      // поставщик за него не вернёт, а клиент останется без интернета — это решает Андрей.
      const askedHere = !!(b.clientAsked && String(b.clientAsked).trim().length >= 3 && (who === "kate" || who === "admin" || who === "agent"));
      if (askedHere && !gift && !refunded && !asked) {
        const u = await providerFor(o.mmOrderId).getUsage(o.mmOrderId).catch(() => null);
        const usedMb = ((u && u.packages) || []).reduce((a, x) => a + (x.usedMb || 0), 0);
        if (usedMb >= 10) return res.json({ success: false, message: "пакетом пользовались (" + Math.round(usedMb) + " МБ): поставщик деньги не вернёт, отключать не будем — решает Андрей Комисаренко" });
      }
      if (!gift && !refunded && !asked && !askedHere) return res.json({ success: false, message: "к этому заказу не выдавалась замена и клиенту не возвращали деньги — аннулировать нельзя (это отключение оплаченной услуги, решает Андрей Комисаренко)" });
      if (o.annulledAt) return res.json({ success: true, already: true, result: o.annulResult });
      const reason = String(b.reason || (gift ? "выдана замена " + gift.mmOrderId : "клиенту вернули деньги, eSIM не нужна")).slice(0, 200);
      let result = await refundFromSupplier(o, reason);
      if (/использован/.test(String(result))) {
        if (!isEaId(o.mmOrderId)) return res.json({ success: false, message: "пакет использован, отключить можно только у eSIM Access — напишите Андрею Комисаренко" });
        await esimaccess.revoke(o.mmOrderId);
        result = "eSIM Access: отозван (пакетом пользовались — деньги поставщик не вернёт)";
      }
      const fresh = readJson(ORDERS_FILE, []), rec = fresh.find((x) => x.id === o.id);
      if (rec) {
        rec.annulledAt = Date.now(); rec.annulledBy = by; rec.annulResult = result;
        if (askedHere) { rec.clientAsked = String(b.clientAsked).slice(0, 200); if (rec.supplierRefund) rec.supplierRefund.forClient = by; }
        writeJson(ORDERS_FILE, fresh);
      }
      console.log("esim sup: " + by + " аннулировал", o.mmOrderId, "—", result);
      res.json({ success: true, annulled: o.mmOrderId, result });
    } catch (e) { console.error("esim sup annul:", e.message); res.json({ success: false, message: e.message }); }
  });
  // Отметка «письмо поставщику о возврате отправлено» (MobiMatter, TSim пишут вручную), чтобы не писать дважды (12.11.2026)
  app.post("/esim/api/sup/supplier-mailed", express.json({ limit: "8kb" }), (req, res) => {
    const who = supGate(req, res); if (!who) return;
    const all = readJson(ORDERS_FILE, []);
    const o = all.find((x) => [x.id, x.mmOrderId].indexOf(String((req.body || {}).order || "")) >= 0);
    if (!o) return res.status(404).json({ success: false, message: "заказ не найден" });
    o.supplierRefund = Object.assign({ asked: Date.now(), state: "Asked" }, o.supplierRefund || {}, { mailedAt: Date.now(), mailedBy: SUP_NAME[who] || who });
    writeJson(ORDERS_FILE, all);
    res.json({ success: true, order: o.id, supplierRefund: o.supplierRefund });
  });
  // Отмена eSIM, которую ещё не скачали на телефон: eSIM Access сразу возвращает деньги на баланс.
  app.post("/esim/api/sup/cancel", express.json({ limit: "8kb" }), async (req, res) => {
    const who = supGate(req, res); if (!who) return;
    const by = SUP_NAME[who] || who;
    try {
      const all = readJson(ORDERS_FILE, []);
      const o = all.find((x) => x.status === "done" && [x.id, x.mmOrderId].indexOf(String((req.body || {}).order || "")) >= 0);
      if (!o) return res.status(404).json({ success: false, message: "оплаченный заказ не найден" });
      if (!isEaId(o.mmOrderId)) return res.json({ success: false, message: "отмена через ручку — только eSIM Access; остальное — Андрею" });
      if (!o.giftFor && Number(o.payTotalRub || o.priceRub || 0) > 0)
        return res.json({ success: false, message: "это покупка клиента за деньги: её отмена — это возврат, решает Андрей Комисаренко" });
      await esimaccess.cancel(o.mmOrderId);   // откажет, если профиль уже скачан
      o.status = "canceled"; o.canceledAt = Date.now(); o.cancelNote = "отменил " + by + ": " + String((req.body || {}).reason || "").slice(0, 200);
      writeJson(ORDERS_FILE, all);
      console.log("esim sup: " + by + " отменил", o.mmOrderId);
      res.json({ success: true, canceled: o.mmOrderId, refund: "eSIM Access возвращает себестоимость на баланс сразу" });
    } catch (e) { res.json({ success: false, message: e.installed ? "профиль уже скачан на телефон — отменить нельзя" : e.message }); }
  });
  // ── История клиента (26.10.2026): Claude Петрова отвечал «ничего не знаю» по клиенту, с которым всё решили
  // 13.10. Здесь всё по человеку в одном месте: покупки, обращения, переписка, решения оператора (планы),
  // возвраты на карту, замены, аннулирования, итог. Человек склеивается по телефону, почте и телеграму.
  app.get("/esim/api/sup/history", async (req, res) => {
    if (!supGate(req, res)) return;
    try {
      const days = Math.min(365, Math.max(1, Number(req.query.days) || 60));
      const since = Date.now() - days * 864e5;
      const q = String(req.query.q || "").trim().toLowerCase();
      const ph = (s) => { const d = String(s || "").replace(/\D/g, ""); return d.length >= 10 ? d.slice(-10) : ""; };
      const em = (s) => normEmail((String(s || "").match(/[^\s,;<>()]+@[^\s,;<>()]+\.[a-z]{2,}/i) || [])[0] || "");
      const people = [];
      const idx = new Map();   // "p:телефон" | "e:почта" | "t:телеграм" → человек
      const person = (keys) => {
        keys = keys.filter((k) => k && !/^[pet]:$/.test(k));
        let p = null;
        for (const k of keys) if (idx.has(k)) { const x = idx.get(k); if (!p) p = x; else if (x !== p) { // склеиваем двоих в одного
          for (const kk of x.keys) { p.keys.add(kk); idx.set(kk, p); }
          ["orders", "cases", "chats", "plans", "refunds"].forEach((f) => { p[f] = p[f].concat(x[f]); });
          x.merged = true;
        } }
        if (!p) { p = { keys: new Set(), orders: [], cases: [], chats: [], plans: [], refunds: [] }; people.push(p); }
        for (const k of keys) { p.keys.add(k); idx.set(k, p); }
        return p;
      };
      const ordKeys = (o) => ["p:" + ph(o.phone), "e:" + normEmail(o.email || ""), "t:" + (o.tgChatId || "")];
      const all = readJson(ORDERS_FILE, []);
      const byMm = new Map(all.map((o) => [String(o.mmOrderId || ""), o]));
      // обращения, чаты, планы, возвраты — за период; покупки — все этих людей
      for (const c of readJson(HELP_FILE, []).filter((x) => x.ts > since))
        person(["p:" + ph(c.contact), "e:" + em(c.contact)]).cases.push(c);
      for (const c of support.loadChats().filter((x) => (x.lastAt || x.ts) > since)) {
        const mm = (/[?&]o=([A-Za-z0-9_-]+)/.exec(String(c.page || "")) || [])[1];
        const o = mm ? byMm.get(mm) : null;
        const keys = ["p:" + ph(c.contact), "e:" + em(c.contact), "t:" + (c.tgChatId || "")].concat(o ? ordKeys(o) : []);
        if (keys.every((k) => /^[pet]:$/.test(k))) keys.push("chat:" + c.id);
        person(keys).chats.push(c);
      }
      for (const p of readJson(path.join(DIR, "caseplans.json"), []).filter((x) => (x.created || 0) > since))
        person(["p:" + ph(p.phone), "t:" + (p.tg || "")]).plans.push(p);
      for (const r of readJson(REFUNDS_FILE, []).filter((x) => x.ts > since))
        person(["p:" + ph(r.phone), "e:" + normEmail(r.email || ""), "t:" + (r.tgChatId || "")]).refunds.push(r);
      for (const o of all.filter((x) => x.status === "done" || x.status === "canceled")) {
        const keys = ordKeys(o).filter((k) => !/^[pet]:$/.test(k));
        if (keys.some((k) => idx.has(k))) person(keys).orders.push(o);
      }
      const t = (ms) => ms ? new Date(ms + 3 * 3600e3).toISOString().slice(0, 16).replace("T", " ") : null;
      const out = people.filter((p) => !p.merged).map((p) => {
        const openChat = p.chats.some((c) => waitingChat(c));
        const openCase = p.cases.some((c) => !c.answered && c.result !== "ok");
        const pendingAnnul = p.orders.some((g) => g.giftFor && g.giftBy && g.status === "done" && !(all.find((x) => x.id === g.giftFor) || {}).annulledAt);
        return {
          who: Array.from(p.keys).filter((k) => !/^chat:/.test(k)).map((k) => k.replace(/^p:/, "тел. …").replace(/^e:/, "").replace(/^t:/, "телеграм ")),
          status: openChat || openCase ? "ждёт ответа" : pendingAnnul ? "не аннулирована старая eSIM после замены" : "закрыто",
          orders: p.orders.sort((a, b) => (a.paidAt || 0) - (b.paidAt || 0)).map((o) => Object.assign(supOrder(o), { status: o.status, giftFor: o.giftFor || null, giftBy: o.giftBy || null, cancelNote: o.cancelNote || null })),
          cases: p.cases.map((c) => ({ id: c.id, at: t(c.ts), problem: c.error, phone: c.model, tried: c.tried, refundAsked: !!c.refundAsked,
            reissuedAt: t(c.reissuedAt), operatorNote: c.note || null, internalNote: c.answeredNote || null, closed: !!c.answered || c.result === "ok", link: caseLink(c.id) })),
          chats: p.chats.map((c) => ({ id: c.id, where: chatWhere(c), from: t(c.ts), last: t(c.lastAt || c.ts), waiting: waitingChat(c),
            resolved: c.resolvedAt ? (c.resolvedBy || "") + " " + t(c.resolvedAt) : null, staffNotes: (c.staffNotes || []).map((n) => t(n.ts) + " " + n.by + ": " + n.text),
            messages: (c.messages || []).filter((m) => !(m.from === "bot" && m.text === support.AUTO_REPLY))
              .map((m) => t(m.ts) + " " + (m.from === "client" ? "клиент" : m.from === "operator" ? "оператор" + (m.by ? " (" + m.by + ")" : "") : "робот") + ": " + String(m.text || "").slice(0, 600)) })),
          decisions: p.plans.map((x) => ({ plan: x.id, kind: x.kind, created: t(x.created), done: t(x.done), result: x.result || null, note: x.note || x.refundNote || null })),
          refunds: p.refunds.map((r) => ({ at: t(r.ts), rub: r.rub, to: r.kind === "card" ? "на карту" : "на баланс", orders: r.orderIds, note: r.note || null })),
        };
      }).filter((x) => !q || JSON.stringify(x).toLowerCase().includes(q))
        .sort((a, b) => (a.status === "закрыто") - (b.status === "закрыто"));
      res.json({ success: true, days, count: out.length, people: out,
        how: "Перед ответом клиенту всегда смотрите его историю: что уже обещали и решили. status «закрыто» — вопрос решён; если пишет снова, сначала прочитайте решения (decisions, refunds, staffNotes)." });
    } catch (e) { res.status(500).json({ success: false, message: e.message }); }
  });
  app.get("/esim/api/sup/find", async (req, res) => {
    if (!supGate(req, res)) return;
    const q = String(req.query.q || "").trim();
    if (q.length < 4) return res.status(400).json({ success: false, message: "q — почта, телефон, номер заказа, ICCID" });
    const all = readJson(ORDERS_FILE, []).filter((o) => o.status === "done" && o.mmOrderId);
    let mine = all.filter((o) => [o.id, o.mmOrderId, o.iccid, o.parentOrderId].some((v) => v && String(v) === q));
    if (!mine.length) mine = await ordersByContact(q, "").catch(() => []);
    // 16.12.2026: «оплатил, а eSIM нет» — робот должен видеть и неоплаченные попытки, и оплаченные без выдачи.
    // Раньше find отдавал только выданные заказы, и на такой вопрос выходило «покупок не нашли».
    let notDelivered = [], payAttempts = [];
    try {
      const ql = q.toLowerCase(), qph = q.replace(/\D/g, "").length >= 10 ? q.replace(/\D/g, "").slice(-10) : "";
      const near = (o) => [o.id, o.mmOrderId, o.tgChatId].some((v) => v && String(v) === q) ||
        (o.email && normEmail(o.email) === normEmail(ql)) || (qph && String(o.phone || "").replace(/\D/g, "").slice(-10) === qph) ||
        mine.some((m) => (m.email && normEmail(m.email) === normEmail(o.email || "")) || (m.tgChatId && m.tgChatId === o.tgChatId));
      const tt = (ms) => ms ? new Date(ms + 3 * 3600e3).toISOString().slice(0, 16).replace("T", " ") + " МСК" : null;
      const rest = readJson(ORDERS_FILE, []).filter((o) => o.status !== "done" && o.status !== "canceled" && (Date.now() - (o.ts || 0)) < 14 * 864e5 && near(o));
      notDelivered = rest.filter((o) => o.status === "paid_failed" || o.status === "fulfilling")
        .map((o) => ({ order: o.id, label: o.label, rub: o.payTotalRub || o.priceRub, status: o.status === "fulfilling" ? "выдаётся сейчас" : "оплачен, выдача не удалась",
          error: o.error || null, paidAt: tt(o.paidAt || o.ts) }));
      const fails = readJson(PAYFAILS_FILE, []);
      for (const o of rest.filter((x) => x.status === "pending").sort((a, b) => (b.ts || 0) - (a.ts || 0)).slice(0, 3)) {
        let bank = null;
        if (o.paymentId) { try { const s = await tbank.getState(o.paymentId, o.terminal); bank = (s && (s.Status || s.status)) || null; } catch (_) {} }
        const pf = fails.find((f) => f.orderId === o.id);
        payAttempts.push({ order: o.id, label: o.label, rub: o.payTotalRub || o.priceRub, startedAt: tt(o.ts), bankStatus: bank,
          why: (o.payFail && o.payFail.why) || (pf && pf.why) || null,
          meaning: bank === "CONFIRMED" || bank === "AUTHORIZED" ? "БАНК ПРИНЯЛ ОПЛАТУ, А eSIM НЕ ВЫДАНА: критично, escalate" :
            "оплата не завершена: деньги не списаны (если банк временно заблокировал сумму, он снимет блокировку сам); можно оплатить заново" });
      }
    } catch (e) { console.error("sup/find попытки:", e.message); }
    res.json({ success: true, orders: mine.slice(0, 20).map(supOrder), states: mine.length ? await supStates(mine) : [],
      notDelivered, payAttempts });
  });

  app.get("/esim/api/ro", (req, res) => {
    if (!roGate(req, res)) return;
    res.json({ success: true, about: "Аналитика eSIM (VOYO mobile и VSC mobile: voyomobile.ru/.com, voyotravel.ru/esim, телеграм-бот @esimvoyo_bot). Только чтение. Деньги в рублях, даты по МСК (ГГГГ-ММ-ДД).",
      auth: "Заголовок X-Key: <ключ> (или ?key=). Не чаще 60 запросов в минуту.",
      endpoints: {
        "/esim/api/ro/stats?from=&to=&test=1&fsrc=": "fsrc — воронка только по источнику (sms, meta, yandex, google, direct… или канал|кампания), список источников за период — в funnel.sources. Всё, что видно в панели: итоги (выручка, себестоимость, комиссия, реклама, прибыль), по дням, каналы и их окупаемость, воронка сайта и бота, промокоды, SMS-рассылки, сервис и поддержка, клиенты (почты и телефоны скрыты), балансы поставщиков. from/to — период, без них за всё время; test=1 — вместе с тестовыми покупками.",
        "/esim/api/ro/orders?from=&to=": "Список оплат: дата, пакет, сумма, себестоимость, промокод, скидка, канал, сайт или бот, бренд, количество eSIM. Возвраты — в stats.service.",
        "/esim/api/ro/raw/orders?from=&to=": "Все заказы любых статусов (done — оплачен, pending/failed — «корзины»: начали оплату и не завершили) с метками перехода, vid посетителя, каналом и полем sms: засчитана по ссылке или по номеру/почте.",
        "/esim/api/ro/raw/funnel?from=&to=": "Воронка как есть: по дням списки посетителей на каждом шаге, метки заходов (канал|метка) и источники бота — для любых своих разрезов.",
        "/esim/api/ro/raw/sms?from=&to=": "Каждая отправленная SMS: кампания (статус сделки и текст), стоимость, статус доставки.",
        "/esim/api/ro/raw/visits?from=&to=": "Открытия витрины по журналу сервера (14 дней) с метками из адреса — переходы до 19.10.",
        "/esim/api/ro/raw/promos | raw/spend | raw/daily": "Промокоды, расходы на рекламу, закрытые дни.",
        "/esim/api/ro/seo": "51 страница под поиск (/esim/турция и т.д.): заходы людей и переходы из Яндекса/Google по журналу сервера (хранится 14 дней), покупки с посадкой на странице.",
      } });
  });

  app.get("/esim/api/ro/stats", async (req, res) => {
    if (!roGate(req, res)) return;
    try {
      const q = new URLSearchParams({ adm: ADMIN_CODE });
      for (const k of ["from", "to", "test"]) if (req.query[k]) q.set(k, String(req.query[k]).slice(0, 10));
      if (req.query.fsrc) q.set("fsrc", String(req.query.fsrc).slice(0, 100));   // воронка по источнику (19.10.2026)
      const r = await axios.get("http://127.0.0.1:" + roPort() + "/esim/api/adm/stats?" + q.toString(), { timeout: 60000 });
      res.json(roMask(r.data));
    } catch (er) { res.status(500).json({ success: false, message: er.message }); }
  });

  app.get("/esim/api/ro/orders", async (req, res) => {
    if (!roGate(req, res)) return;
    try {
      const from = String(req.query.from || "").slice(0, 10), to = String(req.query.to || "").slice(0, 10);
      const rate = await usdRate();
      const list = readJson(ORDERS_FILE, []).filter((o) => o.status === "done" && o.paidAt && !o.groupOf && !isTestOrder(o))
        .filter((o) => { const d = mskDay(o.paidAt); return (!from || d >= from) && (!to || d <= to); })
        .sort((a, b) => a.paidAt - b.paidAt)
        .map((o) => ({ id: o.id, paidAt: new Date(o.paidAt + 3 * 3600e3).toISOString().slice(0, 16).replace("T", " "),
          package: o.label || "", qty: o.qty || 1, renewal: !!o.parentOrderId,
          listPriceRub: o.listPriceRub || null, paidRub: o.payTotalRub || o.priceRub || 0, balanceUsedRub: o.balanceUsed || 0,
          costRub: o.costUsd ? Math.round(tsimCostRub(o.costUsd, rate)) : null,
          promo: o.promoCode || null, discountKind: o.discountKind || null, channel: channelOf(o),
          via: o.tgChatId ? "бот" : "сайт", brand: o.brand || "voyo",
          utm: o.ads && o.ads.first ? { source: o.ads.first.utm_source || null, campaign: o.ads.first.utm_campaign || null, landing: o.ads.first.landing ? String(o.ads.first.landing).split("?")[0] : null } : null }));
      res.json({ success: true, count: list.length, orders: list });
    } catch (er) { res.status(500).json({ success: false, message: er.message }); }
  });

  // ── Сырые данные (19.10.2026): всё, из чего строятся отчёты, — только чтение ──
  // Почты и телефоны клиентов замаскированы; посетители — случайные id браузера (vid), без личных данных.
  // чат бота (vid «tg123…») — постоянный обезличенный код: одинаковый в воронке и в заказах
  const roTgSalt = crypto.createHash("sha256").update(String(process.env.ESIM_RO_KEYS || "") + ":tg").digest("hex").slice(0, 16);
  const roTg = (v) => { const m = /^tg:?(\d+)$/.exec(String(v || "")); return m ? "tg_" + crypto.createHash("sha256").update(roTgSalt + m[1]).digest("hex").slice(0, 10) : v; };
  const roRange = (req) => {
    const from = String(req.query.from || "").slice(0, 10), to = String(req.query.to || "").slice(0, 10);
    return { from, to, inR: (day) => (!from || day >= from) && (!to || day <= to) };
  };
  // Заказы всех статусов: оплаченные, «корзины» (начали оплату и бросили — pending/failed), с метками
  // перехода (ads.first/last), vid посетителя, каналом и тем, как засчитана SMS (по ссылке или по номеру/почте).
  app.get("/esim/api/ro/raw/orders", async (req, res) => {
    if (!roGate(req, res)) return;
    try {
      const { inR } = roRange(req);
      const rate = await usdRate();
      const attr = smsAttr();
      const list = readJson(ORDERS_FILE, []).filter((o) => !o.groupOf && inR(mskDay(o.paidAt || o.ts)))
        .map((o) => {
          const a = o.ads || {};
          const viaLink = [a.first, a.last].some((x) => x && String(x.utm_source || "").toLowerCase() === "sms");
          return {
            id: o.id, status: o.status, createdAt: o.ts ? new Date(o.ts + 3 * 3600e3).toISOString().slice(0, 16).replace("T", " ") : null,
            paidAt: o.paidAt ? new Date(o.paidAt + 3 * 3600e3).toISOString().slice(0, 16).replace("T", " ") : null,
            test: isTestOrder(o), package: o.label || "", productId: o.productId, qty: o.qty || 1, renewal: !!o.parentOrderId,
            listPriceRub: o.listPriceRub || null, priceRub: o.priceRub || null, paidRub: o.payTotalRub || o.priceRub || 0,
            balanceUsedRub: o.balanceUsed || 0, costRub: o.costUsd ? Math.round(tsimCostRub(o.costUsd, rate)) : null,
            promo: o.promoCode || null, discountKind: o.discountKind || null, ref: o.refBy ? "есть" : null,
            channel: o.paidAt ? channelOf(o) : channelOfBase(o), via: o.tgChatId ? "бот" : "сайт", brand: o.brand || "voyo",
            vid: o.vid || (o.tgChatId ? roTg("tg" + o.tgChatId) : null), buyer: o.custKey || o.email || o.phone || (o.tgChatId ? "tg:" + o.tgChatId : null),
            sms: viaLink ? "по ссылке" : attr.byOrder.has(o.id) ? "по номеру/почте: " + attr.byOrder.get(o.id) : null,
            ads: { first: a.first || null, last: a.last || null },
          };
        });
      res.json(roMask({ success: true, count: list.length, statuses: { done: "оплачен", pending: "начал оплату и не завершил", failed: "оплата не прошла" }, orders: list }));
    } catch (er) { res.status(500).json({ success: false, message: er.message }); }
  });
  // Воронка как есть: по дням — какие посетители (vid) дошли до каждого шага, метка захода (канал|метка), источник бота.
  app.get("/esim/api/ro/raw/funnel", (req, res) => {
    if (!roGate(req, res)) return;
    const { inR } = roRange(req);
    const f = funnelData(), h = readJson(FUNNEL_HISTORY_FILE, null) || { days: {} };
    const anonDay = (d) => { const o = {}; for (const [src, steps] of Object.entries(d || {})) { o[src] = {}; for (const [st, list] of Object.entries(steps || {})) o[src][st] = Array.isArray(list) ? list.map(roTg) : list; } return o; };
    const pick = (days) => Object.fromEntries(Object.keys(days || {}).filter(inR).map((d) => [d, anonDay(days[d])]));
    res.json({ success: true, steps: FUNNEL_STEPS, liveSince: mskDay(f.since),
      note: "days[день][site|bot][шаг] — список vid; tags[день][vid] — «канал|метка» захода сайта (с 19.10.2026); botSrc[vid] — откуда открыли бота; restored — дни, восстановленные по журналу сервера (до счётчика)",
      days: pick(f.days), restored: pick(h.days), tags: Object.fromEntries(Object.keys(f.tags || {}).filter(inR).map((d) => [d, f.tags[d]])),
      botSrc: Object.fromEntries(Object.entries(f.botSrc || {}).map(([k, v]) => [roTg(k), v])) });
  });
  // SMS: наши (Питер/Москва, 14 дней после захода) и из amoCRM — каждая отправка с кампанией, стоимостью и статусом.
  app.get("/esim/api/ro/raw/sms", (req, res) => {
    if (!roGate(req, res)) return;
    const { inR } = roRange(req);
    const strip = (x) => ({ at: new Date(x.at + 3 * 3600e3).toISOString().slice(0, 16).replace("T", " "), campaign: x.campaign, text: x.text || null,
      cost: x.cost != null ? Number(x.cost) : null, status: x.status || null, seg: x.seg || null,
      phone: x.phone10 ? "***" + String(x.phone10).slice(-2) : null, hasEmail: !!(x.emails && x.emails.length), link: x.link || null });
    const attr = smsAttr();
    const sends = attr.sends.filter((x) => inR(mskDay(x.at))).map(strip);
    res.json({ success: true, note: "покупка засчитывается SMS, если тот же номер или почта оплатили в течение 30 дней после отправки (или перешли по ссылке с utm_source=sms — см. raw/orders, поле sms)",
      count: sends.length, sends });
  });
  // Заходы на витрину по журналу nginx (хранится 14 дней) — с метками из адреса. Нужны для дат до 19.10, когда
  // метка захода ещё не писалась в воронку. ip — обезличенный хеш.
  // Журнал nginx за 14 дней — это ~860 МБ: разбирать его целиком на каждый запрос значило держать весь
  // сервер секунды (20.10.2026: блок «SMS: от отправки до оплаты» грузился дольше остальных). Теперь:
  // каждый файл журнала разбирается один раз и запоминается по inode (ротация лишь переименовывает файл,
  // .gz появляется один раз в сутки), из текущего access.log дочитываются только новые строки, а разбор
  // идёт в фоне каждые 5 минут, кусками, с паузами — запросы отдают готовое сразу.
  const VIS_DIR = "/var/log/nginx/";
  const VIS_BOT = /bot|crawl|spider|slurp|bing|ahrefs|semrush|mj12|petal|python|curl|wget|go-http|headless|lighthouse|preview|facebookexternalhit|telegram|whatsapp|vkshare|deno|node/i;
  const VIS_RE = /^(\S+) \S+ \S+ \[(\d+)\/(\w+)\/(\d+):(\d+:\d+):\d+[^\]]*\] "GET (\S+) [^"]*" (\d{3}) \S+ "([^"]*)" "([^"]*)"/;
  const VIS_MON = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };
  const VIS_PAGE = /^\/(esim\/?|vsc\/?|turkey\/?|67\/?|esim\/[a-z-]+)?(\?|$)/;
  const visSalt = () => crypto.createHash("sha256").update(String(process.env.ESIM_RO_KEYS || "") + ":visits").digest("hex").slice(0, 16);
  function visParse(text, rows, salt) {
    for (const line of text.split("\n")) {
      if (line.indexOf("GET /") < 0) continue;
      const m = VIS_RE.exec(line); if (!m || m[7] !== "200") continue;
      const url = m[6];
      if (!VIS_PAGE.test(url) || /^\/esim\/(api|my|account|pay|help|case)/.test(url) || VIS_BOT.test(m[9])) continue;
      const q = url.indexOf("?") >= 0 ? url.slice(url.indexOf("?") + 1) : "";
      let rh = ""; try { rh = m[8] && m[8] !== "-" ? new URL(m[8]).hostname : ""; } catch (_) {}
      rows.push({ day: m[4] + "-" + VIS_MON[m[3]] + "-" + m[2], time: m[5], ip: crypto.createHash("sha256").update(salt + m[1]).digest("hex").slice(0, 12),
        path: url.split("?")[0], query: q.slice(0, 300), referer: rh, mobile: /Mobile|Android|iPhone/i.test(m[9]) });
    }
  }
  const _visFiles = new Map();   // inode → { gz, off, rest, rows }
  let _roVisits = null, _visBusy = null;
  const visYield = () => new Promise((r) => setImmediate(r));
  async function roVisitsBuild() {
    const zlib = require("zlib"), salt = visSalt(), seen = new Set();
    const CHUNK = 8 * 1024 * 1024;
    for (const f of fs.readdirSync(VIS_DIR).filter((x) => /^access\.log(\.\d+)?(\.gz)?$/.test(x))) {
      let st; try { st = fs.statSync(VIS_DIR + f); } catch (_) { continue; }
      const gz = f.endsWith(".gz"), key = st.ino + (gz ? ":gz" : "");
      seen.add(key);
      let e = _visFiles.get(key);
      if (gz) {
        if (e && e.off === st.size) continue;                          // этот архив уже разобран
        await visYield();
        const text = zlib.gunzipSync(fs.readFileSync(VIS_DIR + f)).toString("utf8"), rows = [];
        for (let i = 0; i < text.length;) {                             // кусками по ~4 МБ, с паузами
          let j = text.indexOf("\n", i + 4e6); if (j < 0) j = text.length;
          visParse(text.slice(i, j), rows, salt); i = j + 1;
          await visYield();
        }
        _visFiles.set(key, { gz: true, off: st.size, rest: "", rows });
        continue;
      }
      if (!e || st.size < e.off) { e = { gz: false, off: 0, rest: "", rows: [] }; _visFiles.set(key, e); }   // новый файл или обрезан
      if (st.size === e.off) continue;
      const fd = fs.openSync(VIS_DIR + f, "r");
      try {
        while (e.off < st.size) {
          const len = Math.min(CHUNK, st.size - e.off), buf = Buffer.alloc(len);
          const got = fs.readSync(fd, buf, 0, len, e.off); if (!got) break;
          e.off += got;
          const text = e.rest + buf.subarray(0, got).toString("utf8");
          const cut = text.lastIndexOf("\n");
          e.rest = cut >= 0 ? text.slice(cut + 1) : text;           // недописанная строка — до следующего раза
          if (cut >= 0) visParse(text.slice(0, cut), e.rows, salt);
          await visYield();                                           // не держим сервер: между кусками отвечаем другим
        }
      } finally { fs.closeSync(fd); }
    }
    for (const k of Array.from(_visFiles.keys())) if (!seen.has(k)) _visFiles.delete(k);   // ушедшие из журнала дни
    const rows = [];
    for (const e of _visFiles.values()) for (const r of e.rows) rows.push(r);
    return rows.sort((a, b) => (a.day + a.time < b.day + b.time ? -1 : 1));
  }
  function visRefresh() {
    if (!_visBusy) _visBusy = roVisitsBuild().then((rows) => { _roVisits = { at: Date.now(), rows }; })
      .catch((e) => console.error("esim ro visits:", e.message)).finally(() => { _visBusy = null; });
    return _visBusy;
  }
  setTimeout(visRefresh, 20 * 1000);              // первый разбор — сразу после старта, в фоне
  setInterval(visRefresh, 5 * 60 * 1000);
  app.get("/esim/api/ro/raw/visits", async (req, res) => {
    if (!roGate(req, res)) return;
    try {
      if (!_roVisits) await visRefresh();          // только самый первый запрос после перезапуска ждёт разбора
      else if (Date.now() - _roVisits.at > 5 * 60 * 1000) visRefresh();
      const { inR } = roRange(req);
      const rows = (_roVisits ? _roVisits.rows : []).filter((r) => inR(r.day));
      res.json(roMask({ success: true, note: "одна строка — открытие страницы витрины человеком (роботы отсеяны); ip — хеш; query — метки из адреса",
        count: rows.length, rows }));
    } catch (er) { res.status(500).json({ success: false, message: er.message }); }
  });
  // Справочники и учёт: промокоды, ручные расходы на рекламу, закрытые дни (выручка/себестоимость по курсу дня).
  const RO_FILES = { promos: PROMOS_FILE, spend: ADSPEND_FILE, daily: path.join(DIR, "daily.json") };
  Object.keys(RO_FILES).forEach((name) => app.get("/esim/api/ro/raw/" + name, (req, res) => {
    if (!roGate(req, res)) return;
    res.json(roMask({ success: true, data: readJson(RO_FILES[name], {}) }));
  }));

  // SEO: журнал nginx читается не чаще раза в час
  let _roSeo = null;
  app.get("/esim/api/ro/seo", async (req, res) => {
    if (!roGate(req, res)) return;
    try {
      if (!_roSeo || Date.now() - _roSeo.at > 3600e3) _roSeo = { at: Date.now(), data: await roSeoBuild() };
      res.json(Object.assign({ success: true, builtAt: new Date(_roSeo.at + 3 * 3600e3).toISOString().slice(0, 16).replace("T", " ") }, _roSeo.data));
    } catch (er) { res.status(500).json({ success: false, message: er.message }); }
  });
  async function roSeoBuild() {
    const zlib = require("zlib");
    const sm = (await axios.get("http://127.0.0.1:" + roPort() + "/sitemap.xml", { headers: { host: "voyomobile.ru" }, timeout: 20000 })).data;
    const pages = [...String(sm).matchAll(/<loc>https:\/\/voyomobile\.ru(\/esim\/[^<]+)<\/loc>/g)].map((m) => m[1]);
    const st = {}; pages.forEach((p) => (st[p] = { visits: 0, people: new Set(), fromYandex: 0, fromGoogle: 0, yandexBot: 0, googleBot: 0 }));
    const D = "/var/log/nginx/";
    const BOT = /bot|crawl|spider|slurp|bing|ahrefs|semrush|mj12|petal|python|curl|wget|go-http|headless|lighthouse|preview|facebookexternalhit|telegram|whatsapp|vkshare/i;
    const re = /^(\S+) \S+ \S+ \[([^\]]+)\] "GET (\S+) [^"]*" (\d{3}) \S+ "([^"]*)" "([^"]*)"/;
    for (const f of fs.readdirSync(D).filter((x) => /^access\.log(\.\d+)?(\.gz)?$/.test(x))) {
      let buf = fs.readFileSync(D + f); if (f.endsWith(".gz")) buf = zlib.gunzipSync(buf);
      for (const line of buf.toString("utf8").split("\n")) {
        if (line.indexOf("/esim/") < 0) continue;
        const m = re.exec(line); if (!m || m[4] !== "200") continue;
        const p = m[3].split("?")[0].replace(/\/$/, ""); const s = st[p]; if (!s) continue;
        if (/YandexBot|YandexMobileBot/.test(m[6])) { s.yandexBot++; continue; }
        if (/Googlebot/.test(m[6])) { s.googleBot++; continue; }
        if (BOT.test(m[6])) continue;
        s.visits++; s.people.add(m[1]);
        if (/yandex\.|ya\.ru/.test(m[5]) && !/yclid/.test(m[3])) s.fromYandex++;
        else if (/google\./.test(m[5]) && !/gclid/.test(m[3])) s.fromGoogle++;
      }
    }
    const orders = readJson(ORDERS_FILE, []).filter((o) => o.status === "done" && o.paidAt && !o.groupOf && !isTestOrder(o));
    const land = (o) => [o.ads && o.ads.first, o.ads && o.ads.last].filter(Boolean).map((a) => String(a.landing || "").split("?")[0].replace(/\/$/, ""));
    return { note: "Заходы и переходы из поиска — по журналу сервера, он хранится 14 дней. Счётчика Метрики на этих страницах нет. Позиции в поиске API не знает: их смотреть в Яндекс.Вебмастере и Google Search Console.",
      pages: pages.map((p) => ({ url: "https://voyomobile.ru" + p, visits: st[p].visits, people: st[p].people.size, fromYandex: st[p].fromYandex, fromGoogle: st[p].fromGoogle,
        yandexBot: st[p].yandexBot, googleBot: st[p].googleBot, purchases: orders.filter((o) => land(o).indexOf(p) >= 0).length })) };
  }

  app.post("/esim/api/adm/spend", (req, res) => {
    const b = req.body || {};
    if (!isAdm(req)) return res.status(403).json({ success: false });
    const d = loadSpend();
    if (b.acqPct != null) d.acqPct = Math.max(0, Math.min(20, Number(b.acqPct) || 0));
    if (b.del) d.items = d.items.filter((x) => x.id !== String(b.del));
    // Скриншот кабинета показывает расход за всё время. Такую сумму не
    // прибавляем, а ставим вместо прежних записей этого канала.
    if (b.setTotal) {
      const t = b.setTotal, channel = String(t.channel || "").trim().toLowerCase().slice(0, 40);
      const rub = Math.round(Number(t.rub) || 0), date = String(t.date || "").slice(0, 10);
      if (!channel || !rub || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return res.status(400).json({ success: false, message: "Нужны канал, дата и сумма." });
      }
      d.items = d.items.filter((x) => x.channel !== channel);
      d.items.push({ id: crypto.randomBytes(4).toString("hex"), channel, date, rub, total: true,
        note: String(t.note || "").slice(0, 160), ts: Date.now() });
    }
    if (b.add) {
      const a = b.add;
      const rub = Math.round(Number(a.rub) || 0);
      const date = String(a.date || "").slice(0, 10);
      const channel = String(a.channel || "").trim().toLowerCase().slice(0, 40);
      if (!rub || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !channel) {
        return res.status(400).json({ success: false, message: "Нужны канал, дата и сумма." });
      }
      d.items.push({ id: crypto.randomBytes(4).toString("hex"), channel, date, rub,
        note: String(a.note || "").slice(0, 120), ts: Date.now() });
    }
    writeJson(ADSPEND_FILE, d);
    res.json({ success: true, acqPct: d.acqPct, items: d.items.length });
  });

  // Сама страница панели. Отдаём и по адресу /esim/adm, и в корне dev-домена.
  app.get(["/esim/adm", "/esim/adm/"], (req, res) => {
    res.set("Cache-Control", "no-store");
    res.sendFile(esimPage(req, "esim-adm.html"));
  });

  // ═══ Приглашение друзей: письмо через сутки после первой оплаты ═══
  // Клиент уже съездил или хотя бы поставил eSIM и убедился, что всё работает,
  // поэтому предложение позвать друга выглядит уместно, а не как спам вдогонку
  // к оплате. Одному клиенту письмо уходит один раз.
  function refInviteLetter(c) {
    const link = REF_SITE + "/?ref=" + c.refCode;
    const acc = BASE_URL + "/esim/account?e=" + encodeURIComponent(c.email) + "&t=" + signEmail(c.email);
    const b = REF_BONUS_RUB;
    return {
      subject: "VOYO mobile: " + b + " ₽ вам и " + b + " ₽ другу",
      html: '<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;max-width:520px;margin:0 auto;color:#16202e">' +
        '<p style="font-size:19px;font-weight:700;letter-spacing:-.02em;margin:0 0 10px">Приглашайте друзей в VOYO mobile</p>' +
        '<p style="font-size:14.5px;line-height:1.6;color:#3a4356;margin:0 0 10px">Спасибо за покупку!</p>' +
        '<p style="font-size:14.5px;line-height:1.6;color:#3a4356;margin:0 0 18px">Если кому-либо из ваших друзей и близких ' +
        'понадобится eSIM в любой стране мира, поделитесь своим промокодом или ссылкой: друг сразу получит скидку ' +
        b + ' ₽, а вы получите ' + b + ' ₽ на свой баланс сразу после оплаты друга.</p>' +
        '<p style="font-size:13px;color:#8b93a5;margin:0 0 6px">Ваш личный промокод</p>' +
        '<p style="margin:0 0 14px"><span style="display:inline-block;font-family:SFMono-Regular,Consolas,monospace;' +
        'font-size:22px;font-weight:700;letter-spacing:.12em;background:#f2f7fb;border:1px solid #e0e9f2;' +
        'border-radius:12px;padding:12px 20px">' + c.refCode + '</span></p>' +
        '<p style="font-size:14.5px;line-height:1.6;color:#3a4356;margin:0 0 14px">Вводите в поле «Промокод» при оплате.<br/>' +
        'Также можно отправить вашу персональную ссылку, и бонус применится автоматически:</p>' +
        '<p style="margin:0 0 18px;font-size:14px;word-break:break-all"><a href="' + link + '" style="color:#3589bd">' + link + '</a></p>' +
        '<p style="margin:0 0 18px"><a href="' + acc + '" style="display:inline-block;background:#3589bd;color:#fff;' +
        'text-decoration:none;font-weight:700;font-size:15px;padding:13px 22px;border-radius:12px">Мой кабинет и баланс</a></p>' +
        '<p style="font-size:13px;line-height:1.6;color:#8b93a5;margin:0 0 6px">Бонусами можно оплатить до половины ' +
        'стоимости eSIM, они не сгорают. Приглашать можно сколько угодно друзей.</p>' +
        '<p style="font-size:12px;color:#a6adbd;margin:18px 0 0">VOYO mobile · выгодный интернет в 209 странах мира</p></div>',
      text: "Приглашайте друзей в VOYO mobile\n\nСпасибо за покупку!\n\n" +
        "Если кому-либо из ваших друзей и близких понадобится eSIM в любой стране мира, поделитесь своим промокодом " +
        "или ссылкой: друг сразу получит скидку " + b + " ₽, а вы получите " + b + " ₽ на свой баланс сразу после оплаты друга.\n\n" +
        "Ваш личный промокод: " + c.refCode + "\nВводите в поле «Промокод» при оплате.\n" +
        "Также можно отправить вашу персональную ссылку, и бонус применится автоматически:\n" + link + "\n\n" +
        "Бонусами можно оплатить до половины стоимости eSIM, они не сгорают. Приглашать можно сколько угодно друзей.\n" +
        "Кабинет и баланс: " + acc,
    };
  }

  // Кому и когда: у клиента есть оплаченный заказ, с первой оплаты прошли сутки,
  // письма ещё не было. backfill=1 отправляет и тем, кто купил раньше.
  function refInviteTargets({ backfill }) {
    const orders = readJson(ORDERS_FILE, []).filter((o) => o.status === "done" && o.paidAt);
    const firstPaid = new Map();
    orders.forEach((o) => {
      const key = o.custKey || normEmail(o.email) || (o.tgChatId ? "tg:" + o.tgChatId : "");
      if (!key) return;
      if (!firstPaid.has(key) || o.paidAt < firstPaid.get(key)) firstPaid.set(key, o.paidAt);
    });
    const sent = readJson(REFINVITE_FILE, {});
    const all = loadCustomers();
    const out = [];
    firstPaid.forEach((ts, key) => {
      if (sent[key]) return;
      if (!backfill && Date.now() - ts < REFINVITE_AFTER_MS) return;
      const c = all[key] || all[normEmail(key)];
      if (!c || !c.refCode) return;
      const tg = String(key).indexOf("tg:") === 0 ? String(key).slice(3) : null;
      if (!tg && !validEmail(c.email)) return;
      // проверочные адреса (probe@example.com и т.п.): почта их не принимает, и письмо уходило
      // в повтор каждый час (аудит 16.11.2026: 38 ошибок за сутки)
      if (!tg && (/@example\.(com|org|net)$/i.test(c.email) || TEST_EMAILS.indexOf(normEmail(c.email)) >= 0)) return;
      out.push({ key, email: c.email, refCode: c.refCode, tgChatId: tg, firstPaid: ts });
    });
    return out.sort((a, b) => a.firstPaid - b.firstPaid);
  }

  async function runRefInvites({ backfill, dry } = {}) {
    const targets = refInviteTargets({ backfill });
    const done = [];
    for (const t of targets) {
      if (dry) { done.push({ key: t.key, how: t.tgChatId ? "телеграм" : "почта", dry: true }); continue; }
      let ok = false;
      if (t.tgChatId && opts && opts.notifyTelegram) {
        await opts.notifyTelegram({ chatId: t.tgChatId, kind: "refInvite", refCode: t.refCode,
          bonusRub: REF_BONUS_RUB }).then(() => { ok = true; }).catch((e) => console.error("esim refinvite tg:", e.message));
      } else if (opts && opts.sendMail) {
        const L = refInviteLetter(t);
        const r = await opts.sendMail({ to: t.email, subject: L.subject, html: L.html, text: L.text })
          .catch((e) => ({ ok: false, error: e.message }));
        ok = !r || r.ok !== false;
        if (!ok) console.error("esim refinvite mail:", t.email, (r && r.error) || "");
        // адрес не существует (почта ответила 5xx) — больше не пробуем, иначе повтор каждый час
        if (!ok && /\b5\d\d\b|rejected/i.test(String((r && r.error) || ""))) {
          const sent = readJson(REFINVITE_FILE, {});
          sent[t.key] = -Date.now();
          writeJson(REFINVITE_FILE, sent);
        }
      }
      if (ok) {
        const sent = readJson(REFINVITE_FILE, {});
        sent[t.key] = Date.now();
        writeJson(REFINVITE_FILE, sent);
        done.push({ key: t.key, how: t.tgChatId ? "телеграм" : "почта" });
      }
      await new Promise((r) => setTimeout(r, 700));      // не долбим SMTP пачкой
    }
    if (done.length) console.log("esim: приглашений отправлено", done.length);
    return { targets: targets.length, sent: done };
  }

  // Раз в час смотрим, кому пора. Ручной прогон и предпросмотр — по админ-коду:
  //   ?adm=КОД            — кто в очереди (ничего не отправляет)
  //   ?adm=КОД&test=почта — прислать письмо на указанный адрес, для проверки
  //   ?adm=КОД&run=1      — отправить тем, у кого срок подошёл
  //   ?adm=КОД&run=1&backfill=1 — отправить всем, кто уже покупал
  setTimeout(() => { runRefInvites({}).catch((e) => console.error("esim refinvite:", e.message)); }, 6 * 60 * 1000);
  setInterval(() => { runRefInvites({}).catch((e) => console.error("esim refinvite:", e.message)); }, 60 * 60 * 1000);

  app.get("/esim/api/ref/invite", async (req, res) => {
    if (String(req.query.adm || "") !== ADMIN_CODE) return res.status(403).json({ success: false });
    const test = String(req.query.test || "").trim();
    if (test) {
      if (!validEmail(test)) return res.status(400).json({ success: false, message: "Нужен корректный адрес." });
      const me = getCustomer(test, true);
      const L = refInviteLetter({ email: test, refCode: me.refCode });
      const r = opts && opts.sendMail ? await opts.sendMail({ to: test, subject: L.subject, html: L.html, text: L.text }) : null;
      return res.json({ success: true, test: test, refCode: me.refCode, mail: r });
    }
    const backfill = req.query.backfill === "1";
    if (req.query.run !== "1") {
      return res.json({ success: true, dry: true, afterHours: REFINVITE_AFTER_MS / 3600000,
        queue: (await runRefInvites({ backfill, dry: true })).sent, already: readJson(REFINVITE_FILE, {}) });
    }
    const r = await runRefInvites({ backfill });
    res.json(Object.assign({ success: true, backfill }, r));
  });

  // Прогрев кэша каталога после старта (не блокируем запуск)
  if (provider.ready()) setTimeout(() => { getCatalog(true).catch(() => {}); }, 15000);
}

// _tsim — для ручной проверки заказа со скрипта на сервере (tools/ не нужен)
// Название пакета по-русски для бота: «Китай (+3 страны) · 3 ГБ · 7 дней» (29.11.2026)
function planOfOrders(list) {
  const cat = catalogNow(), exp = readJson(EXPIRY_FILE, {});
  return (list || []).map((o) => {
    const r = planRu((cat.products || []).find((x) => x.id === o.productId), o.label);
    const x = exp[o.parentOrderId || o.mmOrderId] || null;
    // 09.12.2026: аннулированная у нас (annulledAt) и «трафик закончился» — как в кабинете на сайте
    const base = o.parentOrderId ? readJson(ORDERS_FILE, []).find((y) => y.mmOrderId === o.parentOrderId && !y.parentOrderId) : o;
    const cancelled = !!(x && x.cancelled) || !!(base && base.annulledAt);
    return { text: r.text, cc: r.cc, cancelled, expired: cancelled || expiredOf(o.parentOrderId || o.mmOrderId, exp), usedUp: !cancelled && !!(x && x.usedUp) };
  });
}
module.exports = { mount, planOfOrders, _tsim: tsim, _ea: esimaccess };
