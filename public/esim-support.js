/* Поддержка VOYO mobile: всплывающая форма обращения и чат.
   Подключается одной строкой на всех страницах eSIM:
   <script src="/esim-support.js" defer></script>
   Кнопки на странице зовут window.voyoSupport.form() и window.voyoSupport.chat().
   Чат опрашивает сервер раз в 5 секунд, ответ оператора приходит из письма. */
(function () {
  "use strict";
  if (window.voyoSupport) return;

  var CSS = '' +
'.vsup-ovl{position:fixed;inset:0;background:rgba(16,24,40,.45);backdrop-filter:blur(3px);display:none;' +
  'align-items:center;justify-content:center;padding:16px;z-index:99999;}' +
'.vsup-ovl.on{display:flex;}' +
'.vsup-box{background:#fff;width:100%;max-width:520px;max-height:min(86vh,720px);display:flex;flex-direction:column;' +
  'overflow:auto;border-radius:22px;padding:20px;' +
  'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:#16202e;' +
  '-webkit-overflow-scrolling:touch;}' +
'.vsup-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:6px;}' +
'.vsup-head h3{margin:0;font-size:19px;letter-spacing:-.02em;}' +
'.vsup-x{border:0;background:#f1f5f9;color:#6e7c91;width:32px;height:32px;border-radius:50%;font-size:18px;cursor:pointer;flex:none;}' +
'.vsup-sub{color:#6e7c91;font-size:13.5px;line-height:1.45;margin:0 0 14px;}' +
'.vsup-box label{display:block;font-size:13px;font-weight:600;margin:14px 0 6px;}' +
'.vsup-box input,.vsup-box textarea{width:100%;box-sizing:border-box;font:inherit;font-size:16px;color:#16202e;' +
  'background:#f7fafd;border:1px solid #e6ebf2;border-radius:13px;padding:11px 13px;outline:none;}' +
'.vsup-box textarea{min-height:86px;resize:vertical;}' +
'.vsup-box input:focus,.vsup-box textarea:focus{border-color:#aed3ea;background:#fff;}' +
'.vsup-pills{display:flex;gap:8px;flex-wrap:wrap;}' +
'.vsup-pill{font:inherit;font-size:14px;border:1px solid #e6ebf2;background:#fff;color:#16202e;border-radius:12px;' +
  'padding:9px 15px;cursor:pointer;}' +
'.vsup-pill.on{background:linear-gradient(135deg,#4aa3d4,#2c6f96);color:#fff;border-color:transparent;}' +
'.vsup-file{font:inherit;font-size:13.5px;border:1px dashed #b9d5e8;background:#f7fafd;color:#2c6f96;border-radius:12px;' +
  'padding:10px 14px;cursor:pointer;}' +
'.vsup-send{width:100%;margin-top:18px;border:0;border-radius:14px;background:linear-gradient(135deg,#4aa3d4,#2c6f96);' +
  'color:#fff;font:inherit;font-size:16px;font-weight:700;padding:14px;cursor:pointer;}' +
'.vsup-send:disabled{opacity:.6;cursor:default;}' +
'.vsup-note{font-size:12.5px;color:#6e7c91;margin-top:8px;line-height:1.4;}' +
'.vsup-err{color:#b4322c;font-size:13.5px;margin-top:10px;display:none;}' +
'.vsup-err.on{display:block;}' +
'.vsup-ok{text-align:center;padding:8px 0;}' +
'.vsup-ok b{display:block;font-size:18px;margin-bottom:6px;}' +
'.vsup-ok p{color:#6e7c91;font-size:14.5px;line-height:1.5;margin:0;}' +
'.vsup-log{display:flex;flex-direction:column;gap:8px;margin:6px 0 12px;flex:1 1 auto;min-height:120px;overflow:auto;padding-right:2px;}' +
'.vsup-row{flex:none;}' +
'.vsup-m{max-width:86%;padding:10px 13px;border-radius:15px;font-size:14.5px;line-height:1.45;white-space:pre-wrap;word-break:break-word;}' +
'.vsup-m.me{align-self:flex-end;background:linear-gradient(135deg,#4aa3d4,#2c6f96);color:#fff;border-bottom-right-radius:5px;}' +
'.vsup-m.they{align-self:flex-start;background:#f1f5f9;color:#16202e;border-bottom-left-radius:5px;}' +
'.vsup-m .who{display:block;font-size:11.5px;opacity:.75;margin-bottom:3px;}' +
'.vsup-rate{display:flex;gap:6px;margin-top:8px;}' +
'.vsup-rate button{font:inherit;font-size:13px;font-weight:600;border:1px solid #d6e3ee;background:#fff;color:#2c6f96;border-radius:10px;padding:6px 16px;cursor:pointer;}' +
'.vsup-row{display:flex;gap:8px;align-items:flex-end;}' +
'.vsup-m a{color:inherit;text-decoration:underline;word-break:break-all;overflow-wrap:anywhere;}' +
  '.vsup-row textarea{min-height:48px;height:48px;max-height:120px;padding:13px 14px;line-height:20px;}' +
'.vsup-row button{flex:none;border:0;border-radius:13px;background:linear-gradient(135deg,#4aa3d4,#2c6f96);color:#fff;' +
  'font:inherit;font-weight:700;height:48px;padding:0 18px;cursor:pointer;}';

  function el(html) { var t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstChild; }
  function style() {
    if (document.getElementById("vsup-css")) return;
    var s = document.createElement("style"); s.id = "vsup-css"; s.textContent = CSS; document.head.appendChild(s);
  }
  var ovl = null;
  function open(inner) {
    style();
    if (!ovl) {
      ovl = el('<div class="vsup-ovl"><div class="vsup-box"></div></div>');
      ovl.addEventListener("click", function (e) { if (e.target === ovl) close(); });
      document.body.appendChild(ovl);
    }
    unfit();
    ovl.querySelector(".vsup-box").innerHTML = inner;
    ovl.classList.add("on");
    document.body.style.overflow = "hidden";
    lkMenu(true);
    return ovl.querySelector(".vsup-box");
  }
  function close() {
    if (!ovl) return;
    ovl.classList.remove("on");
    document.body.style.overflow = "";
    stopPoll();
    unfit();
    lkMenu(false);
  }
  // Внутри клиентского ЛК (рамка) меню кабинета перекрывало поле чата и кнопку
  // «Отправить» — прячем его на время окна, как у карточки пакета (16.12.2026)
  function lkMenu(on) {
    try { if (window.parent !== window) window.parent.postMessage({ voyoEsim: "modal", open: !!on }, location.origin); } catch (_) {}
  }

  /* ── обращение: та же форма, что на /esim/help ── */
  function formHtml() {
    return '' +
'<div class="vsup-head"><h3>Оставить обращение</h3><button class="vsup-x" type="button">×</button></div>' +
'<p class="vsup-sub">Расскажите, что не получилось — разберёмся и ответим вам.</p>' +
'<div id="vsupForm">' +
  '<label>Как с вами связаться</label>' +
  '<input type="text" id="vsupContact" placeholder="Телефон, почта или ник в телеграме" />' +
  '<label>Модель телефона</label>' +
  '<input type="text" id="vsupModel" placeholder="Например: iPhone 13, Samsung S23" />' +
  '<label>Пробовали подключить eSIM?</label>' +
  '<div class="vsup-pills" id="vsupTried">' +
    '<button type="button" class="vsup-pill" data-v="yes">Да, пробовал</button>' +
    '<button type="button" class="vsup-pill" data-v="no">Ещё нет</button></div>' +
  '<label>Что происходит и какая ошибка</label>' +
  '<textarea id="vsupErr" placeholder="Например: сканирую QR-код, пишет «Не удалось добавить сотовый тариф»"></textarea>' +
  '<label>Скриншот ошибки</label>' +
  '<button type="button" class="vsup-file" id="vsupPick">Прикрепить скриншот</button> ' +
  '<span class="vsup-note" id="vsupFname" style="display:inline">файл не выбран</span>' +
  '<input type="file" id="vsupShot" accept="image/*" hidden />' +
  '<button type="button" class="vsup-send" id="vsupSend">Отправить</button>' +
  '<div class="vsup-err" id="vsupMsg"></div>' +
  '<div class="vsup-note">Инструкция по установке eSIM — на странице <a href="/esim/help" target="_blank" rel="noopener">помощи</a>.</div>' +
'</div>';
  }
  function showForm() {
    var box = open(formHtml());
    box.querySelector(".vsup-x").addEventListener("click", close);
    var tried = "", shot = null;
    box.querySelector("#vsupTried").addEventListener("click", function (e) {
      var b = e.target.closest(".vsup-pill"); if (!b) return;
      tried = b.dataset.v;
      [].forEach.call(this.querySelectorAll(".vsup-pill"), function (x) { x.classList.toggle("on", x === b); });
    });
    var file = box.querySelector("#vsupShot");
    box.querySelector("#vsupPick").addEventListener("click", function () { file.click(); });
    file.addEventListener("change", function () {
      var f = file.files && file.files[0]; if (!f) return;
      if (f.size > 5 * 1024 * 1024) { box.querySelector("#vsupFname").textContent = "файл больше 5 МБ"; return; }
      var r = new FileReader();
      r.onload = function () { shot = String(r.result); box.querySelector("#vsupFname").textContent = f.name; };
      r.readAsDataURL(f);
    });
    box.querySelector("#vsupSend").addEventListener("click", async function () {
      var msg = box.querySelector("#vsupMsg");
      var contact = box.querySelector("#vsupContact").value.trim();
      var err = box.querySelector("#vsupErr").value.trim();
      if (contact.length < 5) { msg.textContent = "Напишите, как с вами связаться."; msg.classList.add("on"); return; }
      if (!err && !shot) { msg.textContent = "Опишите, что происходит, или приложите скриншот."; msg.classList.add("on"); return; }
      this.disabled = true; this.textContent = "Отправляем…";
      try {
        var r = await fetch("/esim/api/help", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ c: "widget", contact: contact, model: box.querySelector("#vsupModel").value.trim(),
            tried: tried, error: err, shot: shot, ua: navigator.userAgent }) });
        var j = await r.json();
        if (!j || !j.success) throw new Error("fail");
        box.innerHTML = '<div class="vsup-head"><h3>Обращение отправлено</h3><button class="vsup-x" type="button">×</button></div>' +
          '<div class="vsup-ok"><b>Ваше обращение получено</b><p>Мы уже собрали разбор вашей ситуации: пошаговое решение, ваши eSIM и QR-код.</p>' +
          (j.caseUrl ? '<p style="margin-top:10px"><a href="' + j.caseUrl + '" style="display:inline-block;background:#3589bd;color:#fff;' +
            'text-decoration:none;font-weight:700;padding:11px 18px;border-radius:12px">Открыть разбор</a></p>' +
            '<p style="margin-top:8px">Ссылку продублировали тем способом, который вы указали. Если не поможет, напишите нам в чат.</p>' : '') +
          '</div>';
        box.querySelector(".vsup-x").addEventListener("click", close);
      } catch (e) {
        msg.textContent = "Не отправилось. Попробуйте ещё раз или напишите в чат."; msg.classList.add("on");
        this.disabled = false; this.textContent = "Отправить";
      }
    });
  }

  /* ── чат ── 16.12.2026, Андрей: «возьми за основу наш чат с персоналом». Дизайн как у рабочего
     чата (work.voyotravel.ru, «воздушный» вид): серый фон переписки, белые облака собеседника,
     свои голубые справа, время внутри облака, плашки дней, парящее поле с круглой кнопкой-стрелкой.
     История как в мессенджере: при открытии сразу видна прошлая переписка (из памяти браузера,
     затем свежая с сервера); вошедшему в кабинет сервер отдаёт его переписку и на другом устройстве. */
  var CID_KEY = "voyo_chat_id", CACHE_KEY = "voyo_chat_cache";
  var poll = null, lastSig = "", chatBox = null, pending = [];
  var typingNow = false, fastT = null;   // «печатает…» от сервера (16.12.2026)
  var CHAT_CSS = '' +
'.vsup-ovl.vch-mode{padding:0;align-items:flex-end;}' +
'@media(min-width:620px){.vsup-ovl.vch-mode{align-items:center;padding:16px;}}' +
'.vsup-box.vch{padding:0;overflow:hidden;background:#f3f5f9;max-width:440px;width:100%;height:min(88vh,680px);max-height:none;' +
  'border-radius:22px 22px 0 0;box-shadow:0 -10px 40px -12px rgba(16,24,40,.35);letter-spacing:-.003em;}' +
'@media(min-width:620px){.vsup-box.vch{border-radius:22px;box-shadow:0 2px 6px rgba(16,24,40,.05),0 30px 70px -20px rgba(16,32,64,.45);}}' +
'.vch-top{display:flex;align-items:center;gap:11px;padding:14px 14px 12px 16px;background:rgba(255,255,255,.94);' +
  'border-bottom:1px solid rgba(17,24,39,.06);flex:none;}' +
'.vch-av{width:38px;height:38px;border-radius:50%;flex:none;display:flex;align-items:center;justify-content:center;' +
  'background:linear-gradient(135deg,#2aa6e0,#0a84c6);color:#fff;font-weight:800;font-size:15px;}' +
'.vch-tt{flex:1;min-width:0;}' +
'.vch-tt b{display:block;font-size:16px;line-height:1.2;color:#14181f;}' +
'.vch-tt span{display:block;font-size:12.5px;color:#6e7787;margin-top:2px;}' +
'.vch-tt span i{display:inline-block;width:7px;height:7px;border-radius:50%;background:#34c759;margin-right:5px;vertical-align:1px;}' +
'.vch-x{border:0;background:#f2f4f8;color:#6e7787;width:34px;height:34px;border-radius:50%;font-size:19px;line-height:34px;cursor:pointer;flex:none;padding:0;}' +
'.vch-feed{flex:1 1 auto;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;padding:12px 12px 6px;' +
  'display:flex;flex-direction:column;gap:3px;}' +
'.vch-day{align-self:center;margin:8px 0 6px;font-size:11.5px;font-weight:600;color:#5b6475;background:rgba(255,255,255,.9);' +
  'padding:4px 12px;border-radius:999px;box-shadow:0 1px 2px rgba(16,24,40,.06),0 4px 12px -6px rgba(16,24,40,.18);}' +
'.vch-m{max-width:84%;display:flex;flex-direction:column;}' +
'.vch-m.me{align-self:flex-end;}' +
'.vch-m.they{align-self:flex-start;}' +
'.vch-m .who{font-size:12px;font-weight:700;color:#0a84c6;margin:6px 0 3px 4px;}' +
'.vch-m .tx{font-size:15px;line-height:1.47;color:#14181f;white-space:pre-wrap;word-wrap:break-word;overflow-wrap:anywhere;' +
  'background:#fff;border-radius:18px;padding:8px 13px;box-shadow:0 1px 2px rgba(16,24,40,.04),0 1px 3px rgba(16,24,40,.06);}' +
'.vch-m.they.first .tx{border-top-left-radius:6px;}' +
'.vch-m.me .tx{background:linear-gradient(180deg,#e2f1ff 0%,#d4eafd 100%);box-shadow:0 1px 2px rgba(10,80,140,.08);}' +
'.vch-m.me.first .tx{border-top-right-radius:6px;}' +
'.vch-m.first{margin-top:6px;}' +
'.vch-m .tx a{color:#0a6ea8;text-decoration:underline;word-break:break-all;}' +
'.vch-m .mt{float:right;position:relative;top:6px;margin:0 -4px 0 10px;font-size:11px;line-height:1.45;color:#8d94a3;' +
  'white-space:nowrap;-webkit-user-select:none;user-select:none;}' +
'.vch-m.wait .mt{color:#b3b9c4;}' +
'.vch-m.fail .mt{color:#e5484d;}' +
'.vch-rate{display:flex;gap:6px;margin-top:8px;}' +
'.vch-rate button{font:inherit;font-size:13px;font-weight:600;border:0;background:rgba(10,132,198,.09);color:#0a84c6;' +
  'border-radius:999px;padding:6px 16px;cursor:pointer;}' +
'.vch-send{flex:none;padding:6px 12px calc(20px + env(safe-area-inset-bottom,0px));}' +
'.vch-kb .vch-send{padding-bottom:10px;}' +
'.vch-clip{flex:0 0 36px;width:36px;height:40px;border:0;padding:0;background:transparent;color:#8d94a3;cursor:pointer;display:flex;align-items:center;justify-content:center;border-radius:50%;}' +
'.vch-clip:active{color:#0a84c6;}' +
'.vch-m .tx.f{padding:4px;}' +
'.vch-m .tx.f .mt{position:absolute;right:10px;bottom:8px;top:auto;margin:0;background:rgba(0,0,0,.45);color:#fff;padding:0 6px;border-radius:9px;}' +
'.vch-m .tx.f{position:relative;}' +
'.vch-img{display:block;max-width:220px;max-height:280px;width:auto;height:auto;border-radius:14px;background:#e9edf3;min-width:80px;min-height:60px;object-fit:cover;}' +
'.vch-doc{display:flex;align-items:center;gap:8px;padding:8px 10px 18px;color:#0a6ea8!important;text-decoration:none!important;font-weight:600;font-size:14px;word-break:break-word;}' +
'.vch-m.wait .vch-img{opacity:.6;}' +
'.vch-row{display:flex;align-items:flex-end;gap:6px;background:#fff;border-radius:26px;padding:5px 5px 5px 2px;' +
  'border:1px solid rgba(17,24,39,.05);box-shadow:0 1px 2px rgba(16,24,40,.05),0 14px 34px -14px rgba(16,32,64,.32);transition:box-shadow .15s;}' +
'.vch-row:focus-within{box-shadow:0 0 0 3px rgba(10,132,198,.14),0 14px 34px -14px rgba(16,32,64,.32);}' +
'.vsup-box .vch-row textarea{flex:1 1 0;min-width:0;width:auto;background:transparent;border:0;box-shadow:none;border-radius:18px;' +
  'padding:9px 8px;font:inherit;font-size:16px;line-height:22px;color:#14181f;resize:none;outline:none;height:40px;min-height:40px;max-height:132px;}' +
'.vsup-box .vch-row textarea:focus{background:transparent;}' +
'.vch-go{flex:0 0 40px;width:40px;height:40px;border:0;padding:0;border-radius:50%;cursor:pointer;' +
  'background:linear-gradient(135deg,#2aa6e0 0%,#0a84c6 100%);box-shadow:0 8px 18px -10px rgba(10,132,198,.7);' +
  'display:flex;align-items:center;justify-content:center;transition:filter .15s,opacity .15s;}' +
'.vch-go:disabled{opacity:.45;cursor:default;}' +
'.vch-note{font-size:11.5px;color:#8d94a3;text-align:center;margin:6px 0 0;}' +
'.brand-vsc .vch-av{background:linear-gradient(135deg,#00a3d1,#007aa6);}' +
'.vch-av{position:relative;}' +
'.vch-av.vch-av-img,.brand-vsc .vch-av.vch-av-img{background:none;box-shadow:0 1px 3px rgba(16,40,80,.18);}' +
'.vch-av-img svg{display:block;width:38px;height:38px;border-radius:50%;}' +
'.vch-av:after{content:"";position:absolute;right:-1px;bottom:-1px;width:11px;height:11px;border-radius:50%;background:#34c759;border:2px solid #fff;box-sizing:border-box;}' +
'.vch-tt span i{position:relative;}' +
'.vch-tt span i:after{content:"";position:absolute;inset:0;border-radius:50%;background:#34c759;animation:vchPulse 2s ease-out infinite;}' +
'@keyframes vchPulse{0%{transform:scale(1);opacity:.6}100%{transform:scale(2.6);opacity:0}}' +
'.vch-tt span.typ{color:#0a84c6;}' +
'.vch-typ .tx{display:inline-flex;align-items:center;gap:5px;padding:13px 15px;}' +
'.vch-typ .tx i{width:7px;height:7px;border-radius:50%;background:#a3abb8;display:block;animation:vchDot 1.3s infinite ease-in-out;}' +
'.vch-typ .tx i:nth-child(2){animation-delay:.18s}.vch-typ .tx i:nth-child(3){animation-delay:.36s}' +
'@keyframes vchDot{0%,60%,100%{transform:translateY(0);opacity:.45}30%{transform:translateY(-4px);opacity:1}}';

  // аватар поддержки (16.12.2026, Андрей: «аватар девушки, только не как из фотобанка»): рисунок, не фото чужого человека
  var AV_SVG = "<svg width=\"38\" height=\"38\" aria-hidden=\"true\" xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 64 64\"><defs><clipPath id=\"vcA\"><circle cx=\"32\" cy=\"32\" r=\"32\"/></clipPath><linearGradient id=\"vcB\" x1=\"0\" y1=\"0\" x2=\"1\" y2=\"1\"><stop offset=\"0\" stop-color=\"#e6f2fb\"/><stop offset=\"1\" stop-color=\"#b7d9f0\"/></linearGradient><linearGradient id=\"vcH\" x1=\"0\" y1=\"0\" x2=\"0\" y2=\"1\"><stop offset=\"0\" stop-color=\"#6b4636\"/><stop offset=\"1\" stop-color=\"#3b251c\"/></linearGradient></defs><g clip-path=\"url(#vcA)\"><rect width=\"64\" height=\"64\" fill=\"url(#vcB)\"/><path d=\"M11.5 64C7.5 46 10.5 21.5 32 15.5c21.5 6 24.5 30.5 20.5 48.5Z\" fill=\"url(#vcH)\"/><path d=\"M28 40h8v8.6c-1.2 1.5-2.6 2.2-4 2.2s-2.8-.7-4-2.2Z\" fill=\"#eabf9f\"/><path d=\"M5.5 66c1.6-10.6 10.2-15.6 21.4-16.6 1.5 2.6 3.2 3.7 5.1 3.7s3.6-1.1 5.1-3.7C48.3 50.4 56.9 55.4 58.5 66Z\" fill=\"#2f86bf\"/><ellipse cx=\"32\" cy=\"31\" rx=\"10.4\" ry=\"12.4\" fill=\"#f6d5bd\"/><path d=\"M21 31.2c-.9-9.8 4.6-15.6 11.8-15.6 7.7 0 12.7 5.9 12 14.9-3.7-6-9.5-8.8-16-7.8-3.4 1.7-6.1 4.5-7.8 8.5Z\" fill=\"url(#vcH)\"/><path d=\"M21.5 26.5c-2.6 5.2-2.9 11.4-1.2 17.6l-3.2 1.4c-1.7-7.4-.5-14 4.4-19Z\" fill=\"url(#vcH)\"/><path d=\"M42.2 25c2.8 4.2 3.6 10 2.6 16.2l2.6-1.2c.8-6.6-.7-12-5.2-15Z\" fill=\"url(#vcH)\"/><path d=\"M26.5 20.6c3.4-2.6 8.6-3.2 12.6-.8\" fill=\"none\" stroke=\"#fff\" stroke-opacity=\".18\" stroke-width=\"1.2\" stroke-linecap=\"round\"/><path d=\"M25.4 28.4q2-1.2 4-.4M34.6 28q2-.8 4 .4\" fill=\"none\" stroke=\"#5a3a2d\" stroke-width=\".95\" stroke-linecap=\"round\"/><ellipse cx=\"27.7\" cy=\"31.9\" rx=\"1.2\" ry=\"1.5\" fill=\"#2b201b\"/><ellipse cx=\"36.3\" cy=\"31.9\" rx=\"1.2\" ry=\"1.5\" fill=\"#2b201b\"/><path d=\"M26 31.1q1.7-1.5 3.4-.1M34.6 31q1.7-1.4 3.4.1\" fill=\"none\" stroke=\"#2b201b\" stroke-width=\".8\" stroke-linecap=\"round\"/><path d=\"M32.2 33.6q-.7 1.9.5 2.3\" fill=\"none\" stroke=\"#dba68a\" stroke-width=\".85\" stroke-linecap=\"round\"/><circle cx=\"24.9\" cy=\"35.8\" r=\"2.1\" fill=\"#f0a08e\" opacity=\".33\"/><circle cx=\"39.1\" cy=\"35.8\" r=\"2.1\" fill=\"#f0a08e\" opacity=\".33\"/><path d=\"M29.1 38.1q2.9 2.5 5.8 0q-2.9.9-5.8 0Z\" fill=\"#d46f64\"/></g></svg>";
  var CLIP_SVG = '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="flex:none"><path d="M21 11.5l-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9"/></svg>';
  function cid() { try { return localStorage.getItem(CID_KEY) || ""; } catch (e) { return ""; } }
  function setCid(v) { try { if (v) localStorage.setItem(CID_KEY, v); } catch (e) {} }
  function readCache() { try { var c = JSON.parse(localStorage.getItem(CACHE_KEY) || "null"); return c && c.cid === cid() ? c : null; } catch (e) { return null; } }
  function writeCache(messages, rated) { try { localStorage.setItem(CACHE_KEY, JSON.stringify({ cid: cid(), messages: messages.slice(-80), rated: !!rated })); } catch (e) {} }
  function stopPoll() { if (poll) { clearInterval(poll); poll = null; } }
  function brandName() { return (window.VOYO_BRAND === "vsc" || document.body.classList.contains("brand-vsc")) ? "VSC mobile" : "VOYO mobile"; }
  function escT(s) { return String(s).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function linkify(t) {
    // Ссылки кликабельными целиком. 02.10.2026 клиент скопировал адрес новой eSIM
    // только до переноса строки на дефисе («…?o=EA-») и увидел «ссылка устарела».
    return t.replace(/https?:\/\/[^\s<]+/g, function (u) {
      var clean = u.replace(/[.,;:!?)»]+$/, ""), tail = u.slice(clean.length);
      return '<a href="' + clean + '" target="_blank" rel="noopener">' + clean + "</a>" + tail;
    });
  }
  function hhmm(ts) { var d = new Date(ts || Date.now()); return ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2); }
  var MON = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
  function dayLabel(ts) {
    var d = new Date(ts || Date.now()), t = new Date(); t.setHours(0, 0, 0, 0);
    var x = new Date(d); x.setHours(0, 0, 0, 0);
    var diff = Math.round((t - x) / 864e5);
    if (diff === 0) return "Сегодня";
    if (diff === 1) return "Вчера";
    return d.getDate() + " " + MON[d.getMonth()] + (d.getFullYear() !== t.getFullYear() ? " " + d.getFullYear() : "");
  }

  function render(messages, rated) {
    var box = chatBox, feed = box && box.querySelector("#vchFeed");
    if (!feed) return;
    var all = messages.concat(pending);
    var sig = all.length + "|" + (rated ? 1 : 0) + "|" + (typingNow ? 1 : 0) + "|" + all.map(function (m) { return (m.ts || 0) + (m.st || ""); }).join(",");
    if (sig === lastSig) return;
    lastSig = sig;
    var nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
    var html = "", lastDay = "", prevFrom = "";
    if (!all.length) {
      html = '<div class="vch-day">' + dayLabel() + "</div>" +
        '<div class="vch-m they first"><div class="who">' + brandName() + '</div><div class="tx">' +
        "Здравствуйте! Напишите, что случилось. Ответ придёт сюда, окно можно закрыть." +   // короче, без повтора шапки (16.12.2026)
        '<span class="mt">' + hhmm() + "</span></div></div>";
    }
    all.forEach(function (m) {
      var day = dayLabel(m.ts);
      if (day !== lastDay) { html += '<div class="vch-day">' + day + "</div>"; lastDay = day; prevFrom = ""; }
      var mine = m.from === "client";
      var side = mine ? "me" : "they";
      var first = side !== prevFrom;
      prevFrom = side;
      var who = !mine && first ? '<div class="who">' + (m.from === "operator" ? "Оператор поддержки" : brandName()) + "</div>" : "";
      var st = m.st === "wait" ? " wait" : m.st === "fail" ? " fail" : "";
      var time = m.st === "wait" ? "отправляется" : m.st === "fail" ? "не отправилось" : hhmm(m.ts);
      // вопрос об оценке: две кнопки, пока не ответили (ответ необязателен)
      var rate = m.rate && !rated ? '<div class="vch-rate"><button type="button" data-rate="y">Да</button><button type="button" data-rate="n">Нет</button></div>' : "";
      var body;
      if (m.file && m.file.url) {
        var u = escT(m.file.url);
        body = '<div class="tx f">' + (m.file.img
          ? '<a href="' + u + '" target="_blank" rel="noopener"><img class="vch-img" src="' + u + '" alt="Скриншот" loading="lazy"></a>'
          : '<a class="vch-doc" href="' + u + '" target="_blank" rel="noopener">' + CLIP_SVG + escT(m.file.name || "Файл") + "</a>") +
          '<span class="mt">' + time + "</span></div>";
      } else body = '<div class="tx">' + linkify(escT(m.text)) + '<span class="mt">' + time + "</span>" + rate + "</div>";
      html += '<div class="vch-m ' + side + (first ? " first" : "") + st + '">' + who + body + "</div>";
    });
    // «печатает…»: три точки пузырём и подпись в шапке, как в мессенджерах
    if (typingNow) html += '<div class="vch-m they vch-typ' + (prevFrom !== "they" ? " first" : "") + '">' +
      (prevFrom !== "they" ? '<div class="who">' + brandName() + "</div>" : "") + '<div class="tx"><i></i><i></i><i></i></div></div>';
    var stEl = box.querySelector("#vchSt");
    if (stEl) { stEl.className = typingNow ? "typ" : ""; stEl.innerHTML = "<i></i>" + (typingNow ? "печатает…" : "онлайн, отвечаем за пару минут"); }
    feed.innerHTML = html;
    Array.prototype.forEach.call(feed.querySelectorAll("[data-rate]"), function (btn) {
      btn.addEventListener("click", function () {
        var wrap = btn.parentNode; wrap.innerHTML = "";
        fetch("/esim/api/chat/rate", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cid: cid(), v: btn.getAttribute("data-rate") }) }).catch(function () {});
        var c = readCache(); if (c) writeCache(c.messages, true);
      });
    });
    if (nearBottom || feed.getAttribute("data-init") !== "1") { feed.scrollTop = feed.scrollHeight; feed.setAttribute("data-init", "1"); }
  }

  // Открытая клавиатура на телефоне: окно чата занимает ровно видимую часть экрана,
  // поле ввода стоит прямо над клавиатурой, переписка не уезжает под неё
  function fitViewport() {
    if (!chatBox || !ovl) return;
    var vv = window.visualViewport;
    var kb = vv && window.innerWidth < 620 && window.innerHeight - vv.height > 80;
    if (kb) {
      ovl.style.top = Math.round(vv.offsetTop) + "px"; ovl.style.bottom = "auto"; ovl.style.height = Math.round(vv.height) + "px";
      chatBox.style.height = Math.round(vv.height) + "px"; chatBox.style.borderRadius = "0"; chatBox.classList.add("vch-kb");
    } else {
      ovl.style.top = ""; ovl.style.bottom = ""; ovl.style.height = ""; chatBox.style.height = ""; chatBox.style.borderRadius = ""; chatBox.classList.remove("vch-kb");
    }
    var feed = chatBox.querySelector("#vchFeed"); if (feed) feed.scrollTop = feed.scrollHeight;
  }
  function unfit() {
    if (window.visualViewport) { window.visualViewport.removeEventListener("resize", fitViewport); window.visualViewport.removeEventListener("scroll", fitViewport); }
    if (ovl) { ovl.style.top = ""; ovl.style.bottom = ""; ovl.style.height = ""; ovl.classList.remove("vch-mode"); }
    if (chatBox) { chatBox.style.height = ""; chatBox.style.borderRadius = ""; chatBox.classList.remove("vch"); chatBox.classList.remove("vch-kb"); }
    chatBox = null;
  }

  function showChat() {
    var css = document.getElementById("vch-css");
    if (!css) { css = document.createElement("style"); css.id = "vch-css"; css.textContent = CHAT_CSS; document.head.appendChild(css); }
    var initial = brandName().charAt(0);
    var box = open('' +
'<div class="vch-top"><div class="vch-av vch-av-img">' + AV_SVG + '</div>' +
  '<div class="vch-tt"><b>Поддержка ' + brandName() + '</b><span id="vchSt"><i></i>онлайн, отвечаем за пару минут</span></div>' +
  '<button class="vch-x" type="button" aria-label="Закрыть">×</button></div>' +
'<div class="vch-feed" id="vchFeed"></div>' +
'<div class="vch-send"><div class="vch-row"><button type="button" class="vch-clip" id="vchClip" aria-label="Прикрепить файл">' + CLIP_SVG + '</button>' +
  '<input type="file" id="vchFile" accept="image/*,application/pdf" hidden>' +
  '<textarea id="vsupText" rows="1" placeholder="Сообщение"></textarea>' +
  '<button type="button" class="vch-go" id="vsupSendChat" aria-label="Отправить" disabled>' +
  '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5M5.5 11.5 12 5l6.5 6.5"/></svg>' +
  "</button></div></div>");
    box.classList.add("vch");
    ovl.classList.add("vch-mode");
    chatBox = box; lastSig = ""; pending = []; typingNow = false;
    box.querySelector(".vch-x").addEventListener("click", close);

    // сразу — прошлая переписка из памяти браузера, затем свежая с сервера
    var cache = readCache();
    render(cache ? cache.messages : [], cache && cache.rated);

    async function refresh() {
      var id = cid();
      try {
        var r = await fetch("/esim/api/chat/poll?cid=" + encodeURIComponent(id), { credentials: "same-origin" });
        var j = await r.json();
        if (j && j.success) {
          if (j.cid && j.cid !== id) setCid(j.cid);    // своя переписка из кабинета на новом устройстве
          if (j.cid) writeCache(j.messages || [], j.rated);
          typingNow = !!j.typing;
          render(j.messages || [], j.rated);
          fastPoll();
        }
      } catch (e) {}
    }
    // пока «печатает» — спрашиваем чаще, чтобы ответ появился сразу
    function fastPoll() { clearTimeout(fastT); fastT = null; if (typingNow && chatBox) fastT = setTimeout(function () { if (!document.hidden) refresh(); }, 2000); }
    refresh();
    stopPoll();
    poll = setInterval(function () { if (!document.hidden) refresh(); }, 5000);

    var ta = box.querySelector("#vsupText"), go = box.querySelector("#vsupSendChat");
    function grow() { ta.style.height = "40px"; ta.style.height = Math.min(132, Math.max(40, ta.scrollHeight)) + "px"; go.disabled = !ta.value.trim(); }
    ta.addEventListener("input", grow);

    async function send() {
      var text = ta.value.trim();
      if (!text) return;
      ta.value = ""; grow();
      var mine = { from: "client", text: text, ts: Date.now(), st: "wait" };
      pending.push(mine);
      var c0 = readCache(); render(c0 ? c0.messages : [], c0 && c0.rated);
      try {
        var r = await fetch("/esim/api/chat/send", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin",
          body: JSON.stringify({ cid: cid(), text: text, page: location.pathname + location.search, brand: window.VOYO_BRAND || "",
            vid: (function () { try { return localStorage.getItem("voyo_vid") || ""; } catch (_) { return ""; } })() }) });
        var j = await r.json();
        if (!j || !j.success) throw new Error("fail");
        pending = pending.filter(function (x) { return x !== mine; });
        setCid(j.cid); writeCache(j.messages || [], j.rated);
        typingNow = !!j.typing;
        render(j.messages || [], j.rated);
        fastPoll();
      } catch (e) {
        mine.st = "fail";
        var c1 = readCache(); render(c1 ? c1.messages : [], c1 && c1.rated);
        if (!ta.value) { ta.value = text; grow(); }      // текст не теряем — можно отправить ещё раз
        pending = pending.filter(function (x) { return x !== mine; });
        setTimeout(function () { var c2 = readCache(); lastSig = ""; render(c2 ? c2.messages : [], c2 && c2.rated); }, 2500);
      }
    }
    go.addEventListener("click", send);

    // Файл: картинку сжимаем в браузере (длинная сторона до 1600 px, JPEG), PDF как есть до 5 МБ
    var fileIn = box.querySelector("#vchFile");
    box.querySelector("#vchClip").addEventListener("click", function () { fileIn.value = ""; fileIn.click(); });
    function readData(f) { return new Promise(function (ok, no) { var r = new FileReader(); r.onload = function () { ok(r.result); }; r.onerror = no; r.readAsDataURL(f); }); }
    function shrink(f) {
      return new Promise(function (ok) {
        var url = URL.createObjectURL(f), im = new Image();
        im.onload = function () {
          try {
            var k = Math.min(1, 1600 / Math.max(im.naturalWidth, im.naturalHeight));
            var c = document.createElement("canvas"); c.width = Math.round(im.naturalWidth * k); c.height = Math.round(im.naturalHeight * k);
            var x = c.getContext("2d"); x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height); x.drawImage(im, 0, 0, c.width, c.height);
            ok(c.toDataURL("image/jpeg", 0.85));
          } catch (e) { ok(null); }
          URL.revokeObjectURL(url);
        };
        im.onerror = function () { URL.revokeObjectURL(url); ok(null); };
        im.src = url;
      });
    }
    fileIn.addEventListener("change", async function () {
      var f = fileIn.files && fileIn.files[0];
      if (!f) return;
      var isImg = /^image\//.test(f.type) || /\.(heic|heif|jpe?g|png|webp|gif)$/i.test(f.name);
      var isPdf = f.type === "application/pdf" || /\.pdf$/i.test(f.name);
      var c0 = readCache();
      function fail(why) {
        mine.st = "fail"; render(c0 ? c0.messages : [], c0 && c0.rated);
        pending = pending.filter(function (x) { return x !== mine; });
        setTimeout(function () { var c2 = readCache(); lastSig = ""; render(c2 ? c2.messages : [], c2 && c2.rated); }, 2500);
        if (why) alert(why);
      }
      var mine = { from: "client", text: "", ts: Date.now(), st: "wait",
        file: { url: isImg ? URL.createObjectURL(f) : "#", name: f.name, img: isImg } };
      if (!isImg && !isPdf) { return alert("Можно прикрепить картинку или PDF."); }
      if (isPdf && f.size > 5 * 1024 * 1024) { return alert("Файл больше 5 МБ."); }
      pending.push(mine); render(c0 ? c0.messages : [], c0 && c0.rated);
      try {
        var data = isImg ? await shrink(f) : await readData(f);
        if (!data && isImg && f.size <= 5 * 1024 * 1024) data = await readData(f);   // браузер не смог открыть (например, HEIC) — отправляем как есть
        if (!data) return fail("Не получилось открыть файл.");
        var r = await fetch("/esim/api/chat/file", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin",
          body: JSON.stringify({ cid: cid(), data: data, name: f.name, page: location.pathname + location.search,
            vid: (function () { try { return localStorage.getItem("voyo_vid") || ""; } catch (_) { return ""; } })() }) });
        var j = await r.json().catch(function () { return null; });
        if (!j || !j.success) return fail(j && j.message);
        pending = pending.filter(function (x) { return x !== mine; });
        setCid(j.cid); writeCache(j.messages || [], j.rated); lastSig = "";
        render(j.messages || [], j.rated);
      } catch (e) { fail(); }
    });
    ta.addEventListener("keydown", function (e) {
      // на компьютере Enter отправляет, Shift+Enter — новая строка; на телефоне Enter — новая строка
      var desk = window.matchMedia && window.matchMedia("(pointer:fine)").matches;
      if (e.key === "Enter" && !e.isComposing && ((desk && !e.shiftKey) || e.metaKey || e.ctrlKey)) { e.preventDefault(); send(); }
    });
    if (window.visualViewport) { window.visualViewport.addEventListener("resize", fitViewport); window.visualViewport.addEventListener("scroll", fitViewport); }
    // на компьютере курсор сразу в поле; на телефоне клавиатуру не открываем — сперва видна переписка
    if (window.matchMedia && window.matchMedia("(pointer:fine)").matches) setTimeout(function () { ta.focus(); }, 150);
  }

  window.voyoSupport = { form: showForm, chat: showChat, close: close };

  // Кнопки на странице: data-vsup="form" | "chat"
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && ovl && ovl.classList.contains("on")) close(); });
  document.addEventListener("click", function (e) {
    var b = e.target.closest("[data-vsup]");
    if (!b) return;
    e.preventDefault();
    if (b.getAttribute("data-vsup") === "chat") showChat(); else showForm();
  });
})();
