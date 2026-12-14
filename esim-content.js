// Содержимое eSIM, которое правит Андрей Петров через esimdeploy (20.10.2026): статьи, список
// стран, тексты бота. Файлы перечитываются на лету, когда меняются: выкладка не требует
// перезапуска сервера. Битый или недописанный файл не подхватывается — остаётся прежняя версия.
"use strict";
const fs = require("fs");

function jsonWatch(file, fallback) {
  let cache = null, mtime = 0, checked = 0;
  return function get() {
    const now = Date.now();
    if (cache && now - checked < 3000) return cache;
    checked = now;
    let st = null;
    try {
      st = fs.statSync(file);
      if (!cache || st.mtimeMs !== mtime) {
        mtime = st.mtimeMs;                       // битую версию не перечитываем каждые 3 с — ждём следующую
        cache = JSON.parse(fs.readFileSync(file, "utf8"));
      }
    } catch (e) {
      // файл дописывается прямо сейчас — попробуем ещё раз через 3 с
      if (st && e instanceof SyntaxError && Date.now() - st.mtimeMs < 5000) mtime = 0;
      if (!cache) cache = fallback;
      if (e.code !== "ENOENT") console.error("esim content " + file + ":", e.message);
    }
    return cache;
  };
}

// Страницы и скрипты eSIM в правке Петрова лежат отдельно — esim-site/ — и отдаются ТОЛЬКО на
// доменах eSIM. На voyotravel.ru (и в разделе eSIM внутри ЛК, и во вкладке eSIM панели руководителей)
// остаются копии из public/, которые выкладывает Андрей. Зачем (аудит 20.10.2026): в браузере на
// voyotravel.ru лежат токены входа в админку, /vsc и сессии клиентов ЛК; скрипт, который правит
// сотрудник, не должен исполняться на этом домене.
const path = require("path");
const SITE_DIR = path.join(__dirname, "esim-site");
const PUBLIC_DIR = path.join(__dirname, "public");
const OWN_HOSTS = new Set(["voyomobile.ru", "voyomobile.com", "esim.voyotravel.ru", "dev.voyomobile.ru", "dev.voyomobile.com"]);
function onEsimHost(req) { return OWN_HOSTS.has(String((req && req.hostname) || "").toLowerCase()); }
function pageFile(req, name) {
  if (onEsimHost(req)) { const p = path.join(SITE_DIR, name); if (fs.existsSync(p)) return p; }
  return path.join(PUBLIC_DIR, name);
}
// список стран — данные, а не код: читаем версию Петрова (по ней работают адреса voyomobile.ru/<страна>)
const landsFile = () => (fs.existsSync(path.join(SITE_DIR, "esim-lands.json")) ? path.join(SITE_DIR, "esim-lands.json") : path.join(PUBLIC_DIR, "esim-lands.json"));

// ── Поисковые настройки витрины (14.12.2026, Андрей: «дай Петрову доступ к canonical»).
// Файл esim-site/esim-seo.json выкладывает Петров через esimdeploy — это данные, не код:
//   canonical   — главный адрес витрины для поисковиков ("" = как было: voyotravel.ru/esim);
//                 подставляется в НАШУ копию витрины (public/esim.html: voyotravel.ru/esim, visa-sc.ru/esim);
//                 в своей esim-site/esim.html (voyomobile.ru и т.п.) он ставит canonical сам;
//   indexVisaSc — true: страница visa-sc.ru/esim открыта для индексации; false (было): noindex.
// Остальные адреса eSIM на visa-sc.ru (/esim/my, /esim/pay/… и т.д.) всегда noindex.
const SEO_FILE = path.join(SITE_DIR, "esim-seo.json");
const seo = jsonWatch(SEO_FILE, {});
const SEO_URL = /^https:\/\/(visa-sc\.ru|voyomobile\.ru|voyomobile\.com|voyotravel\.ru|esim\.voyotravel\.ru)(\/[a-z0-9_\/-]*)?$/;
const VSC_SITE_HOSTS = new Set(["visa-sc.ru", "www.visa-sc.ru"]);
function seoCanonical() { const c = String((seo() || {}).canonical || ""); return SEO_URL.test(c) ? c : ""; }
// заголовок X-Robots-Tag для запроса (раньше его ставил nginx на всё /esim* у visa-sc.ru)
function robotsHeader(req) {
  if (!VSC_SITE_HOSTS.has(String((req && req.hostname) || "").toLowerCase())) return null;
  if ((seo() || {}).indexVisaSc === true && /^\/esim\/?$/.test(req.path || "")) return null;
  return "noindex, follow";
}
// отдать страницу eSIM; в нашу копию витрины подставить canonical из настроек Петрова
function sendPage(req, res, name) {
  const f = pageFile(req, name), c = seoCanonical();
  if (!c || name !== "esim.html" || f.startsWith(SITE_DIR + path.sep)) return res.sendFile(f);
  let html;
  try { html = fs.readFileSync(f, "utf8"); } catch (_) { return res.sendFile(f); }
  res.type("html").send(html.replace(/<link rel="canonical" href="[^"]*"\s*\/?>/, '<link rel="canonical" href="' + c + '" />'));
}

module.exports = { jsonWatch, pageFile, onEsimHost, landsFile, SITE_DIR, seo, seoCanonical, robotsHeader, sendPage, SEO_URL };
