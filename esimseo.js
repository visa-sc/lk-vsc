// ═══════════════════════════════════════════════════════════════════════════
// Страницы направлений под поиск: /esim/turkey, /esim/uae и так далее.
//
// Зачем: у Airalo под каждую страну своя посадочная, и они собирают весь
// трафик по запросам «eSIM Турция». Нам нужно то же самое, только по-русски
// и с живыми ценами.
//
// Как устроено: текст статьи лежит в esim-articles.json (пишется руками —
// штампованные тексты поиск не любит), а цены, число пакетов и покрытие
// подставляются из боевого каталога. Страница рендерится на сервере целиком,
// чтобы робот видел текст без выполнения скриптов.
// ═══════════════════════════════════════════════════════════════════════════
const fs = require("fs");
const path = require("path");
const axios = require("axios");

// Статьи разложены по файлам, чтобы каждый оставался обозримым при правке. С 20.10.2026 их
// правит и выкладывает Андрей Петров (esimdeploy) — файлы перечитываются на лету, без перезапуска.
const { jsonWatch } = require("./esim-content");
const ART_FILES = ["esim-articles.json", "esim-articles-2.json", "esim-articles-3.json"]
  .map((f) => jsonWatch(path.join(__dirname, f), {}));
// Инструкции и сравнения: другой шаблон, другие запросы, но тот же раздел
const GUIDES_FILE = jsonWatch(path.join(__dirname, "esim-guides.json"), {});
let ARTICLES = {}, GUIDES = {};
function freshContent() {
  ARTICLES = Object.assign({}, ...ART_FILES.map((g) => g()));
  GUIDES = GUIDES_FILE();
}
freshContent();
const SELF = process.env.ESIM_SELF_BASE || "http://127.0.0.1:3000";
const BASE_URL = process.env.ESIM_BASE_URL || "https://voyotravel.ru";
// С 18.09.2026 статьи живут на voyomobile.ru — там бренд eSIM и вся реклама
// (решение Андрея: «перенеси все статьи, с voyotravel убери»). На остальных
// доменах (voyotravel.ru, esim.voyotravel.ru, voyomobile.com) адрес статьи
// отдаёт 301 сюда — позиции в поиске переезжают вместе с внешними ссылками.
const SEO_BASE = process.env.ESIM_SEO_BASE || "https://voyomobile.ru";
const SEO_HOST = SEO_BASE.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
function onSeoHost(req) { return String((req && req.hostname) || "").toLowerCase() === SEO_HOST; }
const BOT = "https://t.me/" + (process.env.ESIM_TG_USERNAME || "esimvoyo_bot");

const STYLE = `<style>
  :root{--bg:#f5f7fb;--card:#fff;--line:#e6eaf2;--ink:#16202e;--mut:#8b93a5;--accent:#3589bd;
    --grad:linear-gradient(135deg,#2c6f96 0%,#3d95c7 55%,#5ac8fa 120%);
    --sh:0 1px 2px rgba(16,24,40,.04),0 18px 44px -22px rgba(22,48,80,.22);}
  *{box-sizing:border-box}
  body{margin:0;background:var(--bg);color:var(--ink);
    font-family:-apple-system,BlinkMacSystemFont,"SF Pro Display","SF Pro Text","Segoe UI",Roboto,Helvetica,Arial,sans-serif;
    -webkit-font-smoothing:antialiased;line-height:1.62;font-size:16.5px;}
  .wrap{max-width:760px;margin:0 auto;padding:0 18px 70px;}
  .hdr{display:flex;align-items:center;justify-content:space-between;padding:22px 0 8px;}
  .brand{display:flex;flex-direction:column;text-decoration:none;line-height:1;}
  .brandrow{display:flex;align-items:center;gap:9px;}
  .brandrow img{height:19px;display:block;}
  .wm{font-size:20px;font-weight:300;letter-spacing:.01em;background:var(--grad);
    -webkit-background-clip:text;background-clip:text;color:transparent;}
  .byvsc{font-size:10.5px;color:var(--mut);letter-spacing:.02em;margin-top:3px;align-self:flex-end;margin-right:2px;}
  .byvsc b{color:var(--accent);font-weight:700;}
  .hdr{gap:12px;}
  .hbtns{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px;}
  .mine.tgb{display:inline-flex;align-items:center;gap:7px;color:#1b7fb3;}
  .tgl-s{display:none;}
  @media (max-width:600px){ .tgl-l{display:none;} .tgl-s{display:inline;} .hbtns{flex-wrap:nowrap;} }
  .mine{white-space:nowrap;}
  @media (max-width:430px){ .hdr{gap:8px;} .mine{font-size:12px;padding:7px 9px;gap:5px;} .mine svg{width:14px;height:14px;} .hbtns{gap:5px;} .brand img{height:16px;} .brand .wm{font-size:16px;} .brandrow{gap:7px;} }
  .mine{font-size:13.5px;color:var(--mut);text-decoration:none;border:1px solid var(--line);
    border-radius:999px;padding:8px 14px;background:rgba(255,255,255,.7);}
  h1{font-size:clamp(28px,6vw,40px);line-height:1.1;letter-spacing:-.03em;margin:18px 0 10px;}
  .lead{font-size:18px;color:#41506a;margin:0 0 22px;}
  h2{font-size:clamp(21px,3.6vw,26px);letter-spacing:-.02em;margin:34px 0 10px;}
  h3{font-size:17px;margin:20px 0 6px;}
  p{margin:0 0 14px;}
  .cta{display:flex;gap:10px;flex-wrap:wrap;margin:22px 0 8px;}
  .btn{display:inline-block;text-decoration:none;font-weight:700;font-size:16px;padding:15px 26px;
    border-radius:15px;background:var(--grad);color:#fff;box-shadow:0 12px 28px -12px rgba(53,137,189,.85);}
  .btn.sec{background:#fff;color:var(--accent);border:1px solid var(--line);box-shadow:var(--sh);}
  .price{background:var(--card);border:1px solid var(--line);border-radius:22px;box-shadow:var(--sh);
    padding:8px 20px 6px;margin:22px 0 10px;overflow-x:auto;}
  table{width:100%;border-collapse:collapse;font-size:15.5px;}
  th{text-align:left;font-size:11.5px;text-transform:uppercase;letter-spacing:.05em;color:var(--mut);
    padding:14px 10px 8px 0;font-weight:700;border-bottom:1px solid var(--line);white-space:nowrap;}
  td{padding:12px 10px 12px 0;border-bottom:1px solid #f0f3f8;white-space:nowrap;}
  tr:last-child td{border-bottom:0;}
  td.p,th.p{text-align:right;padding-right:0;font-weight:700;}
  /* 09.12.2026 (аудит): на iPhone SE таблица цен уезжала вбок и прятала цену, шапка вылезала на 28 px */
  @media (max-width:400px){ .price{padding:6px 14px 4px;} table{font-size:13.5px;} th{font-size:10px;padding:12px 6px 7px 0;}
    td{padding:10px 6px 10px 0;} td:nth-child(3){white-space:normal;line-height:1.3;} }
  @media (max-width:360px){ .hbtns .tgl-s{display:none;} .mine.tgb{padding:7px 8px;} }
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px;margin:16px 0 6px;}
  .c{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:16px 18px;box-shadow:var(--sh);}
  .c b{display:block;margin-bottom:5px;font-size:15.5px;}
  .c span{font-size:14px;color:#54607a;}
  details{background:var(--card);border:1px solid var(--line);border-radius:16px;padding:14px 18px;margin-bottom:9px;box-shadow:var(--sh);}
  summary{cursor:pointer;font-weight:600;font-size:16px;list-style:none;}
  summary::-webkit-details-marker{display:none}
  summary::after{content:"+";float:right;color:var(--mut);font-weight:400;}
  details[open] summary::after{content:"–";}
  .a{margin-top:9px;font-size:15.5px;color:#41506a;}
  .steps{counter-reset:s;padding:0;margin:14px 0 6px;list-style:none;}
  .steps li{counter-increment:s;position:relative;padding-left:40px;margin-bottom:12px;}
  .steps li::before{content:counter(s);position:absolute;left:0;top:0;width:27px;height:27px;border-radius:9px;
    background:var(--grad);color:#fff;font-weight:700;font-size:14px;display:flex;align-items:center;justify-content:center;}
  .others{display:flex;flex-wrap:wrap;gap:8px;margin:14px 0 0;}
  .others a{text-decoration:none;font-size:14.5px;color:#41506a;background:var(--card);border:1px solid var(--line);
    border-radius:999px;padding:8px 14px;box-shadow:var(--sh);}
  .foot{margin-top:44px;padding-top:18px;border-top:1px solid var(--line);font-size:13px;color:var(--mut);}
  .foot a{color:var(--accent);}
</style>`;

const RU = (n) => Math.round(Number(n) || 0).toLocaleString("ru-RU");
function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}
function plural(n, forms) {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return forms[2];
  if (b > 1 && b < 5) return forms[1];
  if (b === 1) return forms[0];
  return forms[2];
}

// Каталог тянем у себя же и держим полчаса: цены меняются раз в сутки, а
// страницы должны отдаваться мгновенно.
let _cat = { ts: 0, products: [] };
async function catalog() {
  if (Date.now() - _cat.ts < 30 * 60 * 1000 && _cat.products.length) return _cat.products;
  try {
    const r = await axios.get(SELF + "/esim/api/catalog", { timeout: 30000 });
    if (r.data && r.data.success) _cat = { ts: Date.now(), products: r.data.products };
  } catch (e) { console.error("esimseo каталог:", e.message); }
  return _cat.products;
}

// Витрина страны: самые дешёвые пакеты на 1/3/5/10/20 ГБ — по одному на объём,
// чтобы таблица была короткой и понятной, а не списком из 80 строк.
function pickPackages(products, iso) {
  const mine = products.filter((p) => (p.countries || []).indexOf(iso) >= 0);
  const byVol = new Map();
  mine.forEach((p) => {
    const key = p.unlimited ? "inf" : Math.round(Number(p.dataGb) || 0);
    const prev = byVol.get(key);
    if (!prev || p.priceRub < prev.priceRub) byVol.set(key, p);
  });
  const rows = Array.from(byVol.values())
    .sort((a, b) => (a.unlimited ? 1e6 : a.dataGb) - (b.unlimited ? 1e6 : b.dataGb))
    .filter((p) => p.unlimited || p.dataGb >= 1);
  const want = [1, 3, 5, 10, 20, 50];
  const out = [];
  want.forEach((v) => {
    const hit = rows.find((p) => !p.unlimited && Math.round(p.dataGb) === v);
    if (hit) out.push(hit);
  });
  const inf = rows.find((p) => p.unlimited);
  if (inf) out.push(inf);
  return { all: mine, rows: out.slice(0, 6), min: mine.length ? Math.min(...mine.map((p) => p.priceRub)) : 0 };
}

// К «информационным» запросам обязательно добавляем коммерческие: купить,
// цена, оформить, онлайн. Именно по ним приходит человек с деньгами, а не
// с любопытством.
function commercialKeys(a) {
  const n = a.nameNom.toLowerCase();
  return [
    "купить esim " + n, "esim " + n + " цена", "оформить esim " + n,
    "esim " + n + " купить онлайн", "есим " + n + " купить", "esim " + n + " стоимость",
  ].join(", ");
}

function page(slug, a, data) {
  const url = SEO_BASE + "/esim/" + slug;
  const title = a.title.replace("{minPrice}", RU(data.min));
  const desc = a.description.replace("{minPrice}", RU(data.min));
  const rows = data.rows.map((p) => {
    const vol = p.unlimited ? "Безлимит" : RU(p.dataGb) + " ГБ";
    const extra = p.countries.length > 1 ? p.countries.length + " " + plural(p.countries.length, ["страна", "страны", "стран"]) : "только " + a.nameNom;
    return '<tr><td><b>' + vol + "</b></td><td>" + RU(p.days) + " дн.</td><td>" + esc(extra) +
      "</td><td class=\"p\">" + RU(p.priceRub) + " ₽</td></tr>";
  }).join("");

  const faq = a.faq.map(([q, ans]) =>
    '<details><summary>' + esc(q) + "</summary><div class=\"a\">" + esc(ans) + "</div></details>").join("");

  const faqLd = {
    "@context": "https://schema.org", "@type": "FAQPage",
    mainEntity: a.faq.map(([q, ans]) => ({
      "@type": "Question", name: q,
      acceptedAnswer: { "@type": "Answer", text: ans },
    })),
  };
  const productLd = {
    "@context": "https://schema.org", "@type": "Product",
    name: "eSIM для " + a.name, description: desc,
    brand: { "@type": "Brand", name: "VOYO mobile" },
    offers: { "@type": "AggregateOffer", priceCurrency: "RUB", lowPrice: data.min,
      offerCount: data.all.length, availability: "https://schema.org/InStock", url },
  };

  const others = Object.keys(ARTICLES).filter((s) => s !== slug)
    .map((s) => '<a href="/esim/' + s + '">' + ARTICLES[s].flag + " " + esc(ARTICLES[s].nameNom) + "</a>").join("");

  return `<!DOCTYPE html>
<html lang="ru"><head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}" />
<meta name="keywords" content="${esc(a.keywords + ", " + commercialKeys(a))}" />
<link rel="canonical" href="${url}" />
<meta property="og:type" content="article" />
<meta property="og:title" content="${esc(title)}" />
<meta property="og:description" content="${esc(desc)}" />
<meta property="og:url" content="${url}" />
<meta property="og:site_name" content="VOYO mobile" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<link rel="icon" href="/favicon.ico" sizes="any" />
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<link rel="icon" type="image/png" sizes="48x48" href="/favicon-48.png" />
<link rel="icon" type="image/png" sizes="96x96" href="/favicon-96.png" />
<link rel="icon" type="image/png" sizes="192x192" href="/favicon-192.png" />
<script type="application/ld+json">${JSON.stringify(faqLd)}</script>
<script type="application/ld+json">${JSON.stringify(productLd)}</script>
${STYLE}</head><body>
<div class="wrap">

  <div class="hdr">
    <a class="brand" href="/esim">
      <span class="brandrow"><img src="/voyo-logo.png" alt="VOYO" /><span class="wm">mobile</span></span>
      <span class="byvsc">by <b>VSC</b></span>
    </a>
    <span class="hbtns"><a class="mine tgb" href="${BOT}?start=site" target="_blank" rel="noopener"><svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" style="flex:none"><circle cx="12" cy="12" r="12" fill="#27A6E5"/><path d="M5.4 11.7l11.3-4.4c.5-.2 1 .1.8.9l-1.9 9c-.1.6-.5.8-1 .5l-2.9-2.1-1.4 1.3c-.2.2-.3.3-.6.3l.2-2.9 5.3-4.8c.2-.2 0-.3-.3-.1l-6.6 4.1-2.8-.9c-.6-.2-.6-.6.1-.9z" fill="#fff"/></svg><span class="tgl-l">Оформить в Tg-боте</span><span class="tgl-s">Tg-бот</span></a><a class="mine" href="/esim/account">Мои eSIM</a></span>
  </div>

  <h1>${a.flag} ${esc(a.h1)}</h1>
  <p class="lead">${esc(a.lead)}</p>

  <div class="cta">
    <a class="btn" href="/esim?c=${a.iso}">Выбрать пакет от ${RU(data.min)} ₽</a>
    <a class="btn sec" href="${BOT}">Купить в телеграме</a>
  </div>

  ${a.intro.map((t) => "<p>" + esc(t) + "</p>").join("\n  ")}

  <h2>Сколько стоит eSIM для ${esc(a.name)}</h2>
  <div class="price">
    <table>
      <tr><th>Интернет</th><th>Срок</th><th>Покрытие</th><th class="p">Цена</th></tr>
      ${rows}
    </table>
  </div>
  <p style="font-size:14px;color:#54607a">Всего доступно ${data.all.length} ${plural(data.all.length, ["пакет", "пакета", "пакетов"])} для ${esc(a.name)}.
  Цены окончательные, в рублях, комиссий сверху нет. Обновляются вместе с курсом ЦБ.</p>

  <h2>Почему eSIM, а не роуминг и не местная симка</h2>
  <div class="grid">
    ${a.whyBlocks.map(([t, d]) => '<div class="c"><b>' + esc(t) + "</b><span>" + esc(d) + "</span></div>").join("\n    ")}
  </div>

  <h2>Сколько гигабайтов брать</h2>
  <p>${esc(a.howMuch)}</p>

  <h2>Какие сети ловит</h2>
  <p>${esc(a.coverage)}</p>

  <h2>Как установить eSIM</h2>
  <ol class="steps">
    <li><b>Выберите пакет и оплатите</b> картой российского банка или через СБП. QR-код придёт сразу после оплаты — на страницу и на почту.</li>
    <li><b>Отсканируйте QR дома по Wi-Fi:</b> Настройки → Сотовая связь → Добавить eSIM → сканировать код. Занимает минуту.</li>
    <li><b>В поездке включите «Роуминг данных»</b> для линии eSIM. Это обязательный шаг: без него пакет не активируется.</li>
    <li><b>Готово.</b> Основная симка остаётся для звонков и SMS, интернет идёт через eSIM.</li>
  </ol>

  <div class="cta">
    <a class="btn" href="/esim?c=${a.iso}">Купить eSIM для ${esc(a.name)}</a>
    <a class="btn sec" href="${BOT}">Оформить в телеграме</a>
  </div>

  <h2>Частые вопросы</h2>
  ${faq}

  <h2>eSIM для других направлений</h2>
  <div class="others">${others}</div>

  <h2>Полезное перед поездкой</h2>
  <div class="others">${guideLinks(slug)}</div>

  <div class="foot">
    VOYO mobile — сервис компании VOYO (ООО «ЭЙ КЕЙ ГРУПП»). Интернет в поездке без роуминга:
    <a href="/esim">все страны и пакеты</a> · <a href="/esim/account">мои eSIM</a> · <a href="${BOT}">телеграм-бот</a>
  </div>
</div>
<script src="/esim-support.js" defer></script>
</body></html>`;
}

function guideLinks(skip) {
  return Object.keys(GUIDES).filter((g) => g !== skip)
    .map((g) => '<a href="/esim/' + g + '">' + esc(GUIDES[g].h1) + "</a>").join("");
}

function guidePage(slug, g, minPrice) {
  const url = SEO_BASE + "/esim/" + slug;
  const body = g.blocks.map((b) => {
    let h = "<h2>" + esc(b.h2) + "</h2>";
    if (b.p) h += b.p.map((t) => "<p>" + esc(t) + "</p>").join("");
    if (b.list) h += "<ul>" + b.list.map((t) => "<li>" + esc(t) + "</li>").join("") + "</ul>";
    if (b.steps) h += '<ol class="steps">' + b.steps.map((t) => "<li>" + esc(t) + "</li>").join("") + "</ol>";
    return h;
  }).join("\n  ");

  const faq = g.faq.map(([q, ans]) =>
    "<details><summary>" + esc(q) + '</summary><div class="a">' + esc(ans) + "</div></details>").join("");
  const faqLd = {
    "@context": "https://schema.org", "@type": "FAQPage",
    mainEntity: g.faq.map(([q, ans]) => ({ "@type": "Question", name: q,
      acceptedAnswer: { "@type": "Answer", text: ans } })),
  };
  const howLd = {
    "@context": "https://schema.org", "@type": "Article", headline: g.h1,
    description: g.description, inLanguage: "ru-RU",
    publisher: { "@type": "Organization", name: "VOYO mobile" }, mainEntityOfPage: url,
  };
  const countries = Object.keys(ARTICLES).slice(0, 12)
    .map((s) => '<a href="/esim/' + s + '">' + ARTICLES[s].flag + " " + esc(ARTICLES[s].nameNom) + "</a>").join("");

  return `<!DOCTYPE html>
<html lang="ru"><head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${esc(g.title)}</title>
<meta name="description" content="${esc(g.description)}" />
<meta name="keywords" content="${esc(g.keywords)}" />
<link rel="canonical" href="${url}" />
<meta property="og:type" content="article" />
<meta property="og:title" content="${esc(g.title)}" />
<meta property="og:description" content="${esc(g.description)}" />
<meta property="og:url" content="${url}" />
<meta property="og:site_name" content="VOYO mobile" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
<link rel="icon" href="/favicon.ico" sizes="any" />
<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
<link rel="icon" type="image/png" sizes="48x48" href="/favicon-48.png" />
<link rel="icon" type="image/png" sizes="96x96" href="/favicon-96.png" />
<link rel="icon" type="image/png" sizes="192x192" href="/favicon-192.png" />
<script type="application/ld+json">${JSON.stringify(faqLd)}</script>
<script type="application/ld+json">${JSON.stringify(howLd)}</script>
${STYLE}
</head><body>
<div class="wrap">
  <div class="hdr">
    <a class="brand" href="/esim">
      <span class="brandrow"><img src="/voyo-logo.png" alt="VOYO" /><span class="wm">mobile</span></span>
      <span class="byvsc">by <b>VSC</b></span>
    </a>
    <span class="hbtns"><a class="mine tgb" href="${BOT}?start=site" target="_blank" rel="noopener"><svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" style="flex:none"><circle cx="12" cy="12" r="12" fill="#27A6E5"/><path d="M5.4 11.7l11.3-4.4c.5-.2 1 .1.8.9l-1.9 9c-.1.6-.5.8-1 .5l-2.9-2.1-1.4 1.3c-.2.2-.3.3-.6.3l.2-2.9 5.3-4.8c.2-.2 0-.3-.3-.1l-6.6 4.1-2.8-.9c-.6-.2-.6-.6.1-.9z" fill="#fff"/></svg><span class="tgl-l">Оформить в Tg-боте</span><span class="tgl-s">Tg-бот</span></a><a class="mine" href="/esim/account">Мои eSIM</a></span>
  </div>

  <h1>${esc(g.h1)}</h1>
  <p class="lead">${esc(g.lead)}</p>

  <div class="cta">
    <a class="btn" href="/esim">Купить eSIM от ${RU(minPrice)} ₽</a>
    <a class="btn sec" href="${BOT}">Оформить в телеграме</a>
  </div>

  ${body}

  <div class="cta">
    <a class="btn" href="/esim">Выбрать пакет от ${RU(minPrice)} ₽</a>
  </div>

  <h2>Частые вопросы</h2>
  ${faq}

  <h2>Популярные направления</h2>
  <div class="others">${countries}</div>

  <h2>Другие инструкции</h2>
  <div class="others">${guideLinks(slug)}</div>

  <div class="foot">
    VOYO mobile — сервис компании VOYO (ООО «ЭЙ КЕЙ ГРУПП»).
    <a href="/esim">Все страны и пакеты</a> · <a href="/esim/account">мои eSIM</a> · <a href="${BOT}">телеграм-бот</a>
  </div>
</div>
<script src="/esim-support.js" defer></script>
</body></html>`;
}

function mount(app) {
  // Один маршрут на все статьи: новая статья из выкладки открывается сразу. Чужие адреса
  // (/esim/my, /esim/account …) идут дальше — выкладка не пускает статьи с такими именами.
  app.get("/esim/:slug", async (req, res, next) => {
    freshContent();
    const slug = String(req.params.slug || "");
    const own = Object.prototype.hasOwnProperty;
    if (own.call(GUIDES, slug)) {
      if (!onSeoHost(req)) return res.redirect(301, SEO_BASE + req.originalUrl);
      const products = await catalog();
      const min = products.length ? Math.min(...products.map((p) => p.priceRub)) : 590;
      res.set("Cache-Control", "public, max-age=1800");
      return res.type("html").send(guidePage(slug, GUIDES[slug], min));
    }
    if (own.call(ARTICLES, slug)) {
      // витрина VSC mobile внутри сайта визового центра (visa-sc.ru/esim, 16.11.2026): страна открывается
      // в той же витрине на том же сайте, а не уводит на voyomobile.ru
      if (/(^|\.)(visa-sc|visa-gum)\.ru$/i.test(String(req.hostname || "")) && ARTICLES[slug].iso)
        return res.redirect(302, "/esim?c=" + encodeURIComponent(ARTICLES[slug].iso));
      if (!onSeoHost(req)) return res.redirect(301, SEO_BASE + req.originalUrl);
      const a = ARTICLES[slug];
      const products = await catalog();
      const data = pickPackages(products, a.iso);
      if (!data.all.length) return res.redirect(302, "/esim");
      res.set("Cache-Control", "public, max-age=1800");
      return res.type("html").send(page(slug, a, data));
    }
    return next();
  });

  // Карта сайта и роботы: без них робот про эти страницы просто не узнает
  app.get("/sitemap.xml", async (req, res) => {
    // В карту не попадают страны, по которым у поставщика нет пакетов:
    // такая ссылка уводила бы робота на редирект
    freshContent();
    const slugs = Object.keys(ARTICLES), guideSlugs = Object.keys(GUIDES);
    const products = await catalog();
    const live = slugs.filter((s) => products.some((p) => (p.countries || []).indexOf(ARTICLES[s].iso) >= 0));
    // Статьи — только в карте voyomobile.ru. Сама витрина закрыта от индекса
    // (noindex в esim.html), поэтому её в карте voyomobile нет; на прочих
    // доменах карта осталась прежней, но уже без статей.
    const seo = onSeoHost(req);
    const base = seo ? SEO_BASE : BASE_URL;
    const urls = seo ? live.map((s) => "/esim/" + s).concat(guideSlugs.map((s) => "/esim/" + s)) : ["/esim"];
    const today = new Date().toISOString().slice(0, 10);
    res.type("application/xml").send(
      '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
      urls.map((u) => "  <url><loc>" + base + u + "</loc><lastmod>" + today +
        "</lastmod><changefreq>weekly</changefreq><priority>" + (u === "/esim" ? "1.0" : "0.8") + "</priority></url>").join("\n") +
      "\n</urlset>");
  });

  app.get("/robots.txt", (req, res) => {
    res.type("text/plain").send(
      "User-agent: *\n" +
      "Disallow: /admin\nDisallow: /vsc\nDisallow: /cabinet\nDisallow: /esim/my\nDisallow: /esim/account\n" +
      "Allow: /esim\n\nSitemap: " + (onSeoHost(req) ? SEO_BASE : BASE_URL) + "/sitemap.xml\n");
  });

  console.log("esimseo: страниц направлений " + Object.keys(ARTICLES).length + ", инструкций " + Object.keys(GUIDES).length);
}

module.exports = { mount };
