/*
 * Нижнее меню eSIM на телефоне (16.12.2026, Андрей: «сделай как в клиентском ЛК —
 * сжимающееся и парящее»). Вид и поведение — как у меню кабинета voyotravel.ru
 * (cabinet.html, .lkl-nav): «пилюля» над нижним краем, подпись только у открытого
 * раздела, при прокрутке ужимается до иконок.
 *
 * Разделы: Витрина, Мои eSIM, Помощь, Профиль. «Помощь» и «Профиль» открываются
 * листом снизу, без перехода: чат, форма «не получается подключить», инструкция,
 * Telegram-бот; почта, бонусы, выход с вопросом «Точно выйти?».
 *
 * Подключение: <script src="/esim-nav.js" data-page="shop|my|help" defer></script>
 * Не показывается: на экранах шире 760 px (там шапка со ссылками), внутри кабинета
 * voyotravel (?embed=1 или страница в рамке — там своё меню кабинета).
 * Откат: убрать строку подключения со страниц (или удалить этот файл — 404 ничего не ломает).
 */
(function () {
  "use strict";
  var me = document.currentScript;
  var PAGE = (me && me.getAttribute("data-page")) || "";
  var qs = new URLSearchParams(location.search);
  if (qs.get("embed") === "1") return;
  try { if (window.top !== window.self) return; } catch (e) { return; }

  var host = location.hostname.toLowerCase();
  var esimHost = /^(voyomobile\.(ru|com)|esim\.voyotravel\.ru)$/.test(host);
  var vsc = window.VOYO_BRAND === "vsc";
  var SKEY = "voyo_nav_shop";
  // Витрина: последняя открытая (страна, партнёр, /vsc), иначе главная витрина бренда
  if (PAGE === "shop") {
    // только путь и метки бренда/реферала: без ?p= (снова открыл бы окно покупки) и рекламных меток
    try {
      var keep = new URLSearchParams(), cur = new URLSearchParams(location.search);
      ["ref", "b"].forEach(function (k) { if (cur.get(k) !== null) keep.set(k, cur.get(k)); });
      var qs2 = keep.toString();
      sessionStorage.setItem(SKEY, location.pathname + (qs2 ? "?" + qs2 : ""));
    } catch (e) {}
  }
  var shopHref = vsc && esimHost ? "/vsc" : "/esim";
  try { shopHref = sessionStorage.getItem(SKEY) || shopHref; } catch (e) {}
  var BOT = "https://t.me/esimvoyo_bot?start=site";

  var I = {
    shop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M5 8h14l-1.1 11.2a1.6 1.6 0 0 1-1.6 1.4H7.7a1.6 1.6 0 0 1-1.6-1.4z"/><path d="M9 10.5V6.8a3 3 0 0 1 6 0v3.7"/></svg>',
    my: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8.6 3h4.8L17 6.6V19.4A1.6 1.6 0 0 1 15.4 21H8.6A1.6 1.6 0 0 1 7 19.4V4.6A1.6 1.6 0 0 1 8.6 3Z"/><rect x="9.4" y="10.9" width="5.2" height="5.4" rx="1.2"/><path d="M12 10.9v5.4M9.4 13.6h5.2" stroke-width="1.2"/></svg>',
    help: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5c4.7 0 8.5 3.2 8.5 7.2s-3.8 7.2-8.5 7.2c-.9 0-1.8-.1-2.6-.4L5 19.6l1.1-3.6C4.4 14.7 3.5 12.8 3.5 10.7c0-4 3.8-7.2 8.5-7.2Z"/><path d="M10.1 8.9a2 2 0 0 1 3.9.6c0 1.3-2 1.7-2 2.9"/><path d="M12 14.6h.01" stroke-width="2.2"/></svg>',
    me: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8.3" r="3.8"/><path d="M4.8 20c.9-3.6 3.8-5.7 7.2-5.7s6.3 2.1 7.2 5.7"/></svg>',
    chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5c4.7 0 8.5 3.2 8.5 7.2s-3.8 7.2-8.5 7.2c-.9 0-1.8-.1-2.6-.4L5 19.6l1.1-3.6C4.4 14.7 3.5 12.8 3.5 10.7c0-4 3.8-7.2 8.5-7.2Z"/></svg>',
    warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.8v5"/><path d="M12 16.2h.01" stroke-width="2.4"/></svg>',
    book: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 5.5A2 2 0 0 1 6.5 3.5H19v15H6.5a2 2 0 0 0-2 2z"/><path d="M4.5 20.5v-15M8.5 8h6.5M8.5 11.5h6.5"/></svg>',
    tg: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 4.2 3.6 10.8c-.8.3-.8 1.4 0 1.7l4 1.4 1.6 5c.2.7 1.1.9 1.6.4l2.3-2.2 4.2 3.1c.6.4 1.4.1 1.6-.6l2.9-14.3c.2-.8-.6-1.4-1.3-1.1Z"/><path d="m7.6 13.9 9.6-6.3"/></svg>',
    gift: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="8" width="17" height="4" rx="1"/><path d="M5 12v7.5a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V12M12 8v12.5"/><path d="M12 8C10.5 4.5 7 4.6 7 6.4 7 8 12 8 12 8Zm0 0c1.5-3.5 5-3.4 5-1.6C17 8 12 8 12 8Z"/></svg>',
    out: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4.5h3.5a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H14"/><path d="M10 8l-4 4 4 4M6 12h9"/></svg>',
    mail: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5.5" width="17" height="13" rx="2"/><path d="m4 7 8 6 8-6"/></svg>',
    go: '<svg class="vn-go" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>',
  };

  var css = document.createElement("style");
  css.id = "vn-style";
  css.textContent = [
    // Меню — копия .lkl-nav из кабинета (те же размеры, тени, кривые анимации)
    ".vn{position:fixed;left:50%;transform:translateX(-50%);z-index:99;bottom:calc(20px + env(safe-area-inset-bottom));",
    "width:min(430px,calc(100% - 18px));height:60px;display:none;align-items:center;padding:0 6px;box-sizing:border-box;",
    // цвета спокойнее, по образцу Instagram (16.12.2026, Андрей): белая пилюля, мягкая тень, тёмные иконки
    "background:rgba(255,255,255,.95);",
    "border:1px solid rgba(16,24,40,.07);border-radius:34px;",
    "box-shadow:0 10px 30px -12px rgba(16,24,40,.22),0 1px 3px rgba(16,24,40,.05);",
    "-webkit-backdrop-filter:saturate(1.7) blur(18px);backdrop-filter:saturate(1.7) blur(18px);",
    "font-family:inherit;-webkit-font-smoothing:antialiased;",
    "transition:height .3s cubic-bezier(.34,1.2,.5,1),width .3s cubic-bezier(.34,1.2,.5,1),box-shadow .25s ease,opacity .22s ease,transform .26s cubic-bezier(.34,1.2,.5,1);}",
    "@media(max-width:760px){.vn{display:flex;}}",
    ".vn.away{opacity:0;pointer-events:none;transform:translate(-50%,26px);}",
    ".vn.min{height:50px;width:min(286px,calc(100% - 34px));box-shadow:0 6px 18px -8px rgba(16,24,40,.24),0 1px 3px rgba(16,24,40,.05);}",
    ".vn.min .lb{display:none!important;}.vn.min .nit{padding:8px 13px;}.vn.min svg{width:21px;height:21px;}",
    ".vn a,.vn button{flex:1;border:0;background:transparent;cursor:pointer;color:#2a3342;display:flex;align-items:center;",
    "justify-content:center;padding:0 3px;font:inherit;text-decoration:none;transition:color .18s ease;-webkit-tap-highlight-color:transparent;min-width:0;}",
    ".vn .nit{display:flex;align-items:center;gap:6px;padding:9px 10px;border-radius:999px;background:transparent;",
    "transition:background .2s ease,transform .24s cubic-bezier(.34,1.4,.5,1);}",
    ".vn .act{color:#1c5f8a;}.vn .act .nit{background:#e8f1f8;}.vn .act svg{stroke-width:2.1;}",
    ".brand-vsc .vn .act{color:#007aa6;}.brand-vsc .vn .act .nit{background:#e3f4fb;}",
    ".vn a:active .nit,.vn button:active .nit{transform:scale(.94);}",
    ".vn svg{width:22px;height:22px;display:block;flex:none;}",
    ".vn .lb{font-size:12px;font-weight:600;letter-spacing:-.01em;white-space:nowrap;display:none;}",
    ".vn .act .lb{display:block;}",
    ".vn-sp{height:calc(96px + env(safe-area-inset-bottom));display:none;}@media(max-width:760px){.vn-sp{display:block;}}",
    // всё, что прибито к низу экрана на страницах, поднимаем над меню
    "@media(max-width:760px){body.vn-on .vc-fab{bottom:calc(96px + env(safe-area-inset-bottom,0px))!important;}",
    "body.vn-on .vc-tip{bottom:calc(107px + env(safe-area-inset-bottom,0px))!important;}",
    "body.vn-on .toast{bottom:calc(100px + env(safe-area-inset-bottom))!important;}",
    // на телефоне «Мои eSIM», Tg-бот и почта в шапке дублируют нижнее меню и «Профиль» (16.12.2026, Андрей)
    "body.vn-on a.mine.my,body.vn-on a.mine.tgb,body.vn-on .hdr a.tgl,body.vn-on .hdr a.shop.my,body.vn-on #who{display:none!important;}",
    // «Нужна помощь?» и «Выйти из кабинета» внизу страниц — то же, что «Помощь» и «Профиль → Выйти» в меню (16.12.2026, Андрей)
    "body.vn-on .helpblk,body.vn-on .outrow{display:none!important;}",
    // логотип одного размера на всех страницах (был 16–20 px по-разному, 16.12.2026, Андрей)
    "body.vn-on .hdr .brand{min-height:0!important;}body.vn-on .brand img{height:18px!important;width:auto!important;}body.vn-on .brand .wm,body.vn-on .brand .wm2{font-size:19px!important;}}",
    // лист снизу для «Помощи» и «Профиля»
    ".vn-ovl{position:fixed;inset:0;z-index:97;background:rgba(18,28,42,.42);-webkit-backdrop-filter:blur(6px);backdrop-filter:blur(6px);",
    "opacity:0;pointer-events:none;transition:opacity .24s ease;}",
    ".vn-ovl.on{opacity:1;pointer-events:auto;}",
    ".vn-sh{position:fixed;left:0;right:0;bottom:0;z-index:98;margin:0 auto;max-width:520px;box-sizing:border-box;",
    "background:#fff;border-radius:24px 24px 0 0;padding:10px 16px calc(18px + env(safe-area-inset-bottom));",
    "box-shadow:0 -12px 40px -12px rgba(16,32,64,.35);transform:translateY(105%);transition:transform .32s cubic-bezier(.32,1.1,.5,1);",
    "font-family:inherit;color:#1b2433;-webkit-font-smoothing:antialiased;max-height:86vh;overflow-y:auto;}",
    ".vn-sh.on{transform:none;}",
    "@media(max-width:760px){.vn-sh{padding-bottom:calc(104px + env(safe-area-inset-bottom));}}",
    ".vn-grab{width:38px;height:5px;border-radius:9px;background:#dfe5ee;margin:0 auto 12px;}",
    ".vn-sh h3{margin:0 4px 4px;font-size:19px;font-weight:700;letter-spacing:-.02em;}",
    ".vn-sh .sub{margin:0 4px 12px;font-size:13.5px;line-height:1.45;color:#67728a;}",
    ".vn-it{display:flex;align-items:center;gap:12px;width:100%;box-sizing:border-box;padding:13px 12px;margin:0 0 8px;border-radius:15px;",
    "border:1px solid #e6edf5;background:#f6f9fc;color:#1b2433;font:inherit;font-size:15px;font-weight:600;text-align:left;",
    "text-decoration:none;cursor:pointer;-webkit-tap-highlight-color:transparent;transition:background .15s ease,transform .15s ease;}",
    ".vn-it:active{transform:scale(.985);background:#eef4fa;}",
    ".vn-it .ic{flex:none;width:36px;height:36px;border-radius:11px;display:flex;align-items:center;justify-content:center;",
    "background:#e7f2fa;color:#2f7fb2;}.vn-it .ic svg{width:20px;height:20px;}",
    ".brand-vsc .vn-it .ic{background:#e3f5fc;color:#0089b8;}",
    ".vn-it .tx{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px;}",
    ".vn-it .tx small{font-size:12.5px;font-weight:500;color:#7b8494;line-height:1.35;}",
    ".vn-it .vn-go{width:16px;height:16px;color:#a9b2c1;flex:none;}",
    ".vn-it.red{color:#b4322c;}.vn-it.red .ic{background:#fbecea;color:#b4322c;}",
    ".vn-who{display:flex;align-items:center;gap:12px;padding:12px;margin:0 0 10px;border-radius:15px;background:linear-gradient(160deg,#fff 0%,#eaf3fa 100%);",
    "border:1px solid rgba(53,137,189,.18);}",
    ".vn-who .ic{flex:none;width:36px;height:36px;border-radius:11px;display:flex;align-items:center;justify-content:center;background:#fff;color:#2f7fb2;box-shadow:0 1px 3px rgba(16,24,40,.08);}.vn-who .ic svg{width:20px;height:20px;}",
    ".vn-who .tx{min-width:0;}.vn-who b{display:block;font-size:15px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
    ".vn-who small{font-size:12.5px;color:#67728a;}",
    ".vn-row{display:flex;gap:8px;margin-top:4px;}",
    ".vn-btn{flex:1;border:0;border-radius:14px;padding:14px;font:inherit;font-size:15px;font-weight:700;cursor:pointer;-webkit-tap-highlight-color:transparent;}",
    ".vn-btn.pri{background:linear-gradient(140deg,#4aa3d8,#3589BD);color:#fff;}",
    ".vn-btn.sec{background:#eef2f8;color:#38445a;}.vn-btn.dng{background:#b4322c;color:#fff;}",
    "@media (prefers-reduced-motion:reduce){.vn,.vn-sh,.vn-ovl,.vn .nit{transition:none!important;}}",
  ].join("");
  document.head.appendChild(css);

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function item(tag, attrs, ic, title, sub, cls) {
    return "<" + tag + ' class="vn-it' + (cls ? " " + cls : "") + '" ' + attrs + '><span class="ic">' + I[ic] + '</span><span class="tx">' +
      esc(title) + (sub ? "<small>" + esc(sub) + "</small>" : "") + "</span>" + I.go + "</" + tag + ">";
  }

  function build() {
    if (document.getElementById("vnNav")) return;
    var nav = document.createElement("nav");
    nav.className = "vn";
    nav.id = "vnNav";
    nav.setAttribute("aria-label", "Разделы VOYO mobile");
    var tabs = [
      ["shop", "a", 'href="' + esc(shopHref) + '"', "Витрина"],
      ["my", "a", 'href="/esim/account"', "Мои eSIM"],
      ["help", "button", 'type="button"', "Помощь"],
      ["me", "button", 'type="button"', "Профиль"],
    ];
    nav.innerHTML = tabs.map(function (t) {
      return "<" + t[1] + " " + t[2] + ' data-vn="' + t[0] + '"' + (t[0] === PAGE ? ' class="act" aria-current="page"' : "") +
        '><span class="nit">' + I[t[0]] + '<span class="lb">' + t[3] + "</span></span></" + t[1] + ">";
    }).join("");
    var sp = document.createElement("div");
    sp.className = "vn-sp";
    var ovl = document.createElement("div");
    ovl.className = "vn-ovl";
    var sh = document.createElement("div");
    sh.className = "vn-sh";
    sh.setAttribute("role", "dialog");
    sh.setAttribute("aria-modal", "true");
    document.body.appendChild(sp);
    document.body.appendChild(ovl);
    document.body.appendChild(sh);
    document.body.appendChild(nav);
    document.body.classList.add("vn-on");

    // Подпись внизу страницы («VOYO mobile · сервис компании…») стоит на одинаковом расстоянии от блока
    // над ней и от нижнего меню (16.12.2026, Андрей). Было 18 px сверху и 96 px снизу: под меню оставлен
    // запас и на отступ страницы, и на само меню. Меряем после отрисовки и подрезаем пустоту под подписью.
    function fitFoot() {
      sp.style.height = "";
      if (window.innerWidth > 760 || getComputedStyle(sp).display === "none") return;
      var feet = [].filter.call(document.querySelectorAll(".foot"), function (e) { return e.offsetParent !== null && e.getBoundingClientRect().height > 0; });
      var f = feet[feet.length - 1];
      if (!f) return;
      var prev = f.previousElementSibling;
      while (prev && (prev.offsetParent === null || !prev.getBoundingClientRect().height)) prev = prev.previousElementSibling;
      var fr = f.getBoundingClientRect();
      var above = prev ? fr.top - prev.getBoundingClientRect().bottom : parseFloat(getComputedStyle(f).marginTop) || 18;
      if (!(above > 0)) return;
      var docH = document.documentElement.scrollHeight;
      var footBottom = fr.bottom + window.scrollY;
      // внизу страницы меню всегда ужато до 50 px (.min), в коротких страницах — полное, 60 px; низ у меню неподвижен
      var navTop = nav.getBoundingClientRect().bottom - (docH - window.innerHeight > 24 ? 50 : 60);
      var gap = navTop - window.innerHeight + (docH - footBottom);   // зазор «подпись → меню», когда страница докручена до конца
      var cut = gap - above;
      if (cut <= 1) return;
      sp.style.height = Math.max(0, sp.offsetHeight - cut) + "px";
    }
    var _ff = null;
    function fitSoon() { clearTimeout(_ff); _ff = setTimeout(fitFoot, 120); }
    window.addEventListener("load", fitSoon);
    window.addEventListener("resize", fitSoon);
    setTimeout(fitFoot, 50);
    if (window.ResizeObserver) { try { new ResizeObserver(fitSoon).observe(document.body); } catch (e) {} }

    var openNow = "";
    function setAct(k) {
      [].forEach.call(nav.children, function (b) {
        var on = b.getAttribute("data-vn") === k;
        b.classList.toggle("act", on);
        if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
      });
    }
    function close() {
      if (!openNow) return;
      openNow = "";
      sh.classList.remove("on");
      ovl.classList.remove("on");
      setAct(PAGE);
    }
    function show(k, html) {
      sh.innerHTML = '<div class="vn-grab"></div>' + html;
      openNow = k;
      setAct(k);
      ovl.classList.add("on");
      // кадр на отрисовку, иначе лист появляется без анимации
      setTimeout(function () { sh.classList.add("on"); }, 16);
    }
    ovl.addEventListener("click", close);
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") close(); });
    // смахнуть лист вниз
    var y0 = null;
    sh.addEventListener("touchstart", function (e) { y0 = sh.scrollTop <= 0 ? e.touches[0].clientY : null; }, { passive: true });
    sh.addEventListener("touchmove", function (e) {
      if (y0 == null) return;
      var d = e.touches[0].clientY - y0;
      if (d > 0) sh.style.transform = "translateY(" + d + "px)";
    }, { passive: true });
    sh.addEventListener("touchend", function (e) {
      if (y0 == null) return;
      var d = (e.changedTouches[0] || {}).clientY - y0;
      sh.style.transform = "";
      y0 = null;
      if (d > 70) close();
    });

    function helpSheet() {
      var h = "<h3>Помощь</h3><p class=\"sub\">Отвечаем в чате, обычно за несколько минут.</p>";
      h += item("button", 'type="button" data-a="chat"', "chat", "Написать в чат", "Ответим здесь же, на сайте");
      h += item("button", 'type="button" data-a="form"', "warn", "Не получается подключить", "Расскажите, что не так, и приложите скриншот");
      h += item("a", 'href="/esim/help#install"', "book", "Как установить eSIM", "iPhone и Android по шагам");
      if (!vsc) h += item("a", 'href="' + BOT + '" target="_blank" rel="noopener"', "tg", "Telegram-бот", "Покупка, eSIM и поддержка в Telegram");
      show("help", h);
    }
    function profileSheet() {
      show("me", "<h3>Профиль</h3><p class=\"sub\">Загружаем…</p>");
      fetch("/esim/api/session", { credentials: "same-origin" }).then(function (r) { return r.json(); }).catch(function () { return {}; })
        .then(function (j) {
          if (openNow !== "me") return;
          var h = "<h3>Профиль</h3>";
          if (j && j.email) {
            // продления идут отдельными строками с тем же url: считаем eSIM, а не строки (16.12.2026)
            var seen = {}, n = 0;
            (j.esims || []).forEach(function (x) { if (x && x.topup) return; var k = (x && x.url) || Math.random(); if (!seen[k]) { seen[k] = 1; n++; } });
            h += '<div class="vn-who"><span class="ic">' + I.mail + '</span><span class="tx"><b>' + esc(j.email) + "</b><small>" +
              (n ? "eSIM в кабинете: " + n : "Вход по этой почте") + "</small></span></div>";
            h += item("a", 'href="/esim/account"', "my", "Мои eSIM", "Остаток, QR-код и продление");
            h += item("a", 'href="/esim/account#bonus"', "gift", "Бонусы и приглашения", "Скидка друзьям, бонусы вам");
            if (!vsc) h += item("a", 'href="' + BOT + '" target="_blank" rel="noopener"', "tg", "Telegram-бот", "Уведомления об остатке и поддержка");
            h += item("button", 'type="button" data-a="out"', "out", "Выйти из кабинета", "", "red");
          } else {
            h += '<p class="sub">Войдите по почте, на которую оформляли eSIM: пришлём код, пароль не нужен.</p>';
            h += item("a", 'href="/esim/account"', "mail", "Войти по почте", "Все ваши eSIM, остаток трафика и продление");
            if (!vsc) h += item("a", 'href="' + BOT + '" target="_blank" rel="noopener"', "tg", "Telegram-бот", "Покупка и eSIM прямо в Telegram");
          }
          sh.innerHTML = '<div class="vn-grab"></div>' + h;
        });
    }
    function logoutAsk() {
      sh.innerHTML = '<div class="vn-grab"></div><h3>Выйти из кабинета?</h3>' +
        '<p class="sub">eSIM на телефоне продолжит работать. Чтобы войти снова, пришлём код на почту.</p>' +
        '<div class="vn-row"><button type="button" class="vn-btn sec" data-a="stay">Остаться</button>' +
        '<button type="button" class="vn-btn dng" data-a="bye">Выйти</button></div>';
    }
    sh.addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("[data-a]") : null;
      if (!b) return;
      var a = b.getAttribute("data-a");
      if (a === "chat" || a === "form") {
        e.preventDefault();
        close();
        if (window.voyoSupport && window.voyoSupport[a]) window.voyoSupport[a]();
        else location.href = "/esim/help";
      } else if (a === "out") logoutAsk();
      else if (a === "stay") profileSheet();
      else if (a === "bye") { try { sessionStorage.setItem("vn_out", "1"); } catch (_) {} location.href = "/esim/logout"; }
    });

    // Любая ссылка «Выйти» на странице (внизу кабинета) — сначала вопрос «Точно выйти?»
    document.addEventListener("click", function (e) {
      var a = e.target.closest ? e.target.closest('a[href$="/esim/logout"]') : null;
      if (!a || sh.contains(a)) return;
      e.preventDefault();
      show("me", "");
      logoutAsk();
    }, true);

    nav.addEventListener("click", function (e) {
      var b = e.target.closest ? e.target.closest("[data-vn]") : null;
      if (!b) return;
      var k = b.getAttribute("data-vn");
      if (k === "help" || k === "me") {
        e.preventDefault();
        if (openNow === k) { close(); return; }
        if (k === "help") helpSheet(); else profileSheet();
        return;
      }
      close();
      // уже на этой странице — наверх, без перезагрузки
      if (k === PAGE && !(k === "my" && location.pathname !== "/esim/account")) {
        e.preventDefault();
        try { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); } catch (_) {}
        try { window.scrollTo({ top: 0, behavior: "smooth" }); } catch (_) { window.scrollTo(0, 0); }
      }
    });

    // Прокрутка: меню ужимается до иконок (как в кабинете — порог 24 px, без rAF)
    function watch() {
      var y = window.scrollY || document.documentElement.scrollTop || 0;
      var min = y > 24;
      if (min !== nav.classList.contains("min")) nav.classList.toggle("min", min);
    }
    window.addEventListener("scroll", watch, { passive: true });
    watch();
    // Safari после перехода по меню сам ставит фокус в поле поиска (восстановление
    // страницы) — выскакивает клавиатура и страница уезжает к полю. Первые 2 с после
    // открытия снимаем фокус с полей, если человек не нажимал на них сам.
    var bornAt = Date.now(), pressed = null;
    window.__vnGuard = 1;
    // 16.12.2026: blur срабатывал, но клавиатура успевала мигнуть. Надёжнее не дать ей открыться:
    // первые 2,5 с поля страницы «только чтение» (на iOS клавиатура к ним не выезжает).
    // Любое касание экрана снимает защиту сразу — человек печатает как обычно.
    var roTimer = null;
    function roOff() {
      clearTimeout(roTimer);
      var l = document.querySelectorAll("[data-vnro]");
      for (var i = 0; i < l.length; i++) { l[i].removeAttribute("readonly"); l[i].removeAttribute("data-vnro"); }
    }
    function roOn() {
      if (!window.matchMedia || !window.matchMedia("(max-width:760px)").matches) return;
      var l = document.querySelectorAll("input,textarea");
      for (var i = 0; i < l.length; i++) {
        var t = l[i];
        if (t.readOnly || t.disabled || sh.contains(t) || /^(checkbox|radio|button|submit|hidden|range|file)$/i.test(t.type || "")) continue;
        t.setAttribute("readonly", ""); t.setAttribute("data-vnro", "1");
      }
      clearTimeout(roTimer); roTimer = setTimeout(roOff, 2500);
    }
    roOn();
    // Переходы по меню быстрее: Chrome и Android заранее подгружают страницы меню,
    // когда палец или мышь на пункте (Safari это правило просто пропускает). 16.12.2026
    try {
      if (HTMLScriptElement.supports && HTMLScriptElement.supports("speculationrules")) {
        var sr = document.createElement("script"); sr.type = "speculationrules";
        sr.textContent = JSON.stringify({ prefetch: [{ source: "document", where: { selector_matches: ".vn a[href]" }, eagerness: "moderate" }] });
        document.head.appendChild(sr);
      }
    } catch (_) {}
    // Страницы с eSIM теперь могут вернуться из памяти по «назад». Если за это время
    // вышли из кабинета — не показываем старый список, перечитываем страницу.
    window.addEventListener("pageshow", function (e) {
      try { if (e.persisted && PAGE === "my" && sessionStorage.getItem("vn_out") === "1") { sessionStorage.removeItem("vn_out"); location.reload(); } } catch (_) {}
    });
    document.addEventListener("pointerdown", function (e) { pressed = e.target; roOff(); }, true);
    document.addEventListener("touchstart", function (e) { pressed = e.target; roOff(); }, { capture: true, passive: true });
    document.addEventListener("keydown", roOff, true);
    function unfocusIfAuto(t) {
      if (!t || !/^(INPUT|TEXTAREA)$/.test(t.tagName) || sh.contains(t)) return false;
      // человек уже касался страницы (открыл чат, форму) — фокус ставим не мы, не мешаем
      if (pressed) return false;
      if (!window.matchMedia || !window.matchMedia("(max-width:760px)").matches) return false;
      // blur прямо внутри focusin браузер может проигнорировать — снимаем следующим тиком
      try { t.blur(); } catch (_) {}
      setTimeout(function () { if (document.activeElement === t && !pressed) { try { t.blur(); } catch (_) {} window.scrollTo(0, 0); } }, 0);
      return true;
    }
    document.addEventListener("focusin", function (e) {
      if (Date.now() - bornAt < 2000 && unfocusIfAuto(e.target)) window.scrollTo(0, 0);
    }, true);
    window.addEventListener("pageshow", function (e) {
      if (!e.persisted) return;
      bornAt = Date.now(); pressed = null; roOn();
      if (unfocusIfAuto(document.activeElement)) window.scrollTo(0, 0);
    });
    if (unfocusIfAuto(document.activeElement)) window.scrollTo(0, 0);

    // Клавиатура на телефоне: пока печатают, меню не мешает полю ввода
    document.addEventListener("focusin", function (e) {
      var t = e.target;
      if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && !sh.contains(t) && !/^(checkbox|radio|button|submit)$/i.test(t.type || "")) nav.classList.add("away");
    });
    document.addEventListener("focusout", function () { setTimeout(function () {
      var t = document.activeElement;
      if (!t || !/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) nav.classList.remove("away");
    }, 60); });
  }

  if (document.body) build(); else document.addEventListener("DOMContentLoaded", build);
})();
