#!/usr/bin/env python3
# spain.visa-sc.com/ga2 — копия /ga с анкетой-фильтром вместо короткой формы
# (15.12.2026, просьба Андрея: «форму сбора контактов с фильтрацией, как у
# конкурентов, только на сайте; новую страницу, старую не трогать»).
# Источник — vscom/spain/ga.html, результат — vscom/spain/ga2.html.
# Конверсия Google Ads уходит ТОЛЬКО после отправленной анкеты: отсеянные
# не считаются, чтобы стратегия и похожие аудитории учились на подходящих.
import os, re

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "spain", "ga.html")
DST = os.path.join(HERE, "..", "spain", "ga2.html")

s = open(SRC, encoding="utf-8").read()

def sub(old, new, count=1):
    global s
    if old not in s:
        raise SystemExit("не найдено: " + old[:80])
    s = s.replace(old, new, count)

def resub(pat, new, flags=re.S):
    global s
    s2, n = re.subn(pat, new, s, count=1, flags=flags)
    if not n:
        raise SystemExit("не найдено: " + pat[:80])
    s = s2

# адрес страницы
sub('<link rel="canonical" href="https://spain.visa-sc.com/ga">', '<link rel="canonical" href="https://spain.visa-sc.com/ga2">')
sub('<meta property="og:url" content="https://spain.visa-sc.com/ga">', '<meta property="og:url" content="https://spain.visa-sc.com/ga2">')
sub('<a href="/ga" aria-label="VSC">', '<a href="/ga2" aria-label="VSC">')

QUIZ = '''<div class="quiz" id="quiz">
        <div class="quiz__top">
          <button class="quiz__back" type="button" aria-label="Назад">&#8249;</button>
          <div class="quiz__bar"><i></i></div>
          <span class="quiz__num"></span>
        </div>
        <div class="quiz__head"><em>Бесплатная консультация</em><br>ответьте на 5 коротких вопросов</div>
        <div class="quiz__body"></div>
      </div>'''

# первый экран: короткая форма → анкета
resub(r'<form class="vsc-form" data-form="spain-ga">.*?</form>', QUIZ)

# нижний блок: вместо второй формы кнопка, анкета открывается во всплывающем окне
resub(r'<form class="vsc-form" data-form="spain-ga-bottom">.*?</form>',
      '''<div class="card__title"><em>Бесплатная консультация</em><br>по программам резиденции Европы</div>
        <p class="card__sub">Пять коротких вопросов, чтобы эксперт сразу понимал вашу ситуацию.</p>
        <a class="btn" href="#form">Пройти анкету</a>''')

# всплывающее окно: место, куда переезжает анкета
resub(r'<form class="vsc-form" data-form="spain-ga-modal">.*?</form>', '<div id="quizSlot"></div>')

# Контакты: офисы в Барселоне и Лондоне не настоящие (Андрей подтвердил 13.10),
# на новой странице оставляем только московский офис — как на /fb.
resub(r'\s*<div class="office">\s*<b>Barcelona.*?</div>', '')
resub(r'\s*<div class="office">\s*<b>London.*?</div>', '')

# мессенджеры — в журнал под своей формой
sub('messenger: a.dataset.msgr, form: "spain-ga",', 'messenger: a.dataset.msgr, form: "spain-ga2",')
sub('gtag("event", "messenger_click", { messenger: a.dataset.msgr, form_id: "spain-ga" });',
    'gtag("event", "messenger_click", { messenger: a.dataset.msgr, form_id: "spain-ga2" });')

# Окно: анкета одна, при открытии переезжает в окно и возвращается обратно.
sub('''  function openModal() {
    modal.classList.add("is-on");
    var f = modal.querySelector('input[name="name"]');
    if (f) setTimeout(function () { f.focus(); }, 60);
  }
  function closeModal() { modal.classList.remove("is-on"); }''',
'''  var quizHome = document.getElementById("form"), quizSlot = document.getElementById("quizSlot");
  function openModal() {
    var q = document.getElementById("quiz");
    // на телефоне анкета и так в начале страницы: туда и ведём, окно не нужно
    if (window.innerWidth < 760) { quizHome.scrollIntoView({ behavior: "smooth", block: "start" }); return; }
    quizSlot.appendChild(q);
    modal.classList.add("is-on");
  }
  function closeModal() {
    modal.classList.remove("is-on");
    quizHome.appendChild(document.getElementById("quiz"));
  }''')

# старый обработчик коротких форм не нужен — форм на странице больше нет
resub(r'\n  document\.querySelectorAll\("\.vsc-form"\)\.forEach\(function \(form\) \{.*?\n  \}\);\n', '\n')

CSS = '''
/* ===== анкета-фильтр (ga2) ===== */
.quiz{min-height:430px;display:flex;flex-direction:column}
.quiz__top{display:flex;align-items:center;gap:12px;margin-bottom:18px}
.quiz__back{width:34px;height:34px;border-radius:50%;border:1px solid var(--line);background:#fff;
  font-size:22px;line-height:1;color:var(--ink);cursor:pointer;flex:none;visibility:hidden}
.quiz__back.is-on{visibility:visible}
.quiz__bar{flex:1;height:6px;border-radius:3px;background:#e9edf3;overflow:hidden}
.quiz__bar i{display:block;height:100%;width:0;background:var(--accent);transition:width .25s}
.quiz__num{font-size:13px;color:var(--muted);white-space:nowrap}
.quiz__head{font-size:15px;color:var(--muted);margin-bottom:14px;line-height:1.4}
.quiz__head em{font-style:normal;color:var(--ink);font-weight:700}
.quiz__q{font-size:20px;font-weight:700;line-height:1.3;margin:0 0 16px;color:var(--ink)}
.quiz__hint{font-size:14px;color:var(--muted);margin:-8px 0 14px}
.quiz__opt{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;
  min-height:52px;margin:0 0 10px;padding:12px 16px;border:1px solid var(--line);border-radius:12px;
  background:#f6f8fb;font:inherit;font-size:16px;color:var(--ink);text-align:left;cursor:pointer}
.quiz__opt:after{content:"";flex:none;width:20px;height:20px;border-radius:50%;border:2px solid #9aa3af;box-sizing:border-box}
.quiz__opt:hover{border-color:#c7ced8;background:#fff}
.quiz__opt.is-sel{background:#fff;border-color:var(--ink)}
.quiz__opt.is-sel:after{border:6px solid var(--ink)}
.quiz .field{margin-bottom:12px}
.quiz .btn{margin-top:6px}
.quiz .consent{font-size:12.5px;line-height:1.45;margin-top:12px;color:var(--muted)}
.quiz .consent a{color:var(--muted)}
.quiz__note{font-size:14px;color:var(--accent);min-height:18px;margin-top:8px}
.quiz__end{text-align:center;padding:18px 0 8px}
.quiz__end h3{font-size:22px;margin:14px 0 8px;color:var(--ink)}
.quiz__end p{color:var(--muted);font-size:15.5px;line-height:1.5;margin:0 0 14px}
.quiz__link{background:none;border:0;padding:0;font:inherit;font-size:14.5px;color:var(--muted);
  text-decoration:underline;cursor:pointer}
.quiz.is-done .quiz__top,.quiz.is-done .quiz__head{display:none}
#quizSlot .quiz{min-height:0}
@media (max-width:640px){ .quiz__q{font-size:18px} .quiz{min-height:0} }
'''
sub('</style>', CSS + '</style>')

JS = r'''<script>
// Анкета-фильтр. Отсеянным — вежливый отказ без формы контактов;
// конверсия Google Ads только за отправленную анкету.
(function () {
  "use strict";
  var FORM_ID = "spain-ga2";
  var PRICE = "от €4 000";   // цена услуг ВНЖ Испании в вопросе №4 — поменять здесь
  var STEPS = [
    { key: "citizenship", q: "Ваше гражданство",
      opts: ["Россия", "Беларусь", "Казахстан", "Украина", "Другая страна"] },
    { key: "income", q: "Откуда ваш основной доход?",
      opts: ["Работаю удалённо на компанию не из Испании", "Фриланс или своё ИП", "Свой бизнес",
             "Пассивный доход или накопления", { t: "Сейчас нет стабильного дохода", stop: true }] },
    { key: "incomeLevel", q: "Сколько примерно получаете в месяц?",
      opts: ["До €2 500", "€2 500–4 000", "Больше €4 000", "Живу на накопления"] },
    { key: "price", q: "Стоимость наших услуг по ВНЖ Испании: " + PRICE + ". Вам подходит?",
      opts: ["Да, подходит", { t: "Нет, не интересно", stop: true }] },
    { key: "timing", q: "Когда планируете переезд?",
      opts: ["В ближайшие 3 месяца", "В течение года", "Пока просто изучаю"] }
  ];
  var TOTAL = STEPS.length + 1;   // плюс шаг с контактами

  var root = document.getElementById("quiz");
  if (!root) return;
  var body = root.querySelector(".quiz__body"), bar = root.querySelector(".quiz__bar i"),
      num = root.querySelector(".quiz__num"), back = root.querySelector(".quiz__back");
  var answers = {}, step = 0, started = false, sending = false, openedAt = Date.now();

  var qs = new URLSearchParams(location.search), utm = {};
  ["utm_source","utm_medium","utm_campaign","utm_content","utm_term","gclid","gbraid","wbraid","yclid"].forEach(function (k) {
    if (qs.get(k)) utm[k] = qs.get(k);
  });

  function esc(t) { return String(t).replace(/[&<>"]/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]; }); }
  function beacon(kind, note) {
    var b = JSON.stringify({ messenger: kind, form: FORM_ID, note: note || "", page: location.href,
      referrer: document.referrer || "", utm: utm });
    try {
      if (navigator.sendBeacon) navigator.sendBeacon("/api/vscom-click", new Blob([b], { type: "application/json" }));
      else fetch("/api/vscom-click", { method: "POST", keepalive: true, headers: { "Content-Type": "application/json" }, body: b });
    } catch (e) {}
  }
  function ev(name, params) {
    try { if (typeof window.gtag === "function") gtag("event", name, Object.assign({ form_id: FORM_ID }, params || {})); } catch (e) {}
    try { if (typeof window.ym === "function") ym(112104063, "reachGoal", name); } catch (e) {}
  }
  function progress() {
    bar.style.width = Math.round(step / TOTAL * 100) + "%";
    num.textContent = (step + 1) + " из " + TOTAL;
    back.classList.toggle("is-on", step > 0);
  }

  // после смены шага верх карточки (прогресс и «назад») мог уехать под шапку
  function keepInView() {
    var top = root.getBoundingClientRect().top;
    if (top < 70) window.scrollBy({ top: top - 80, behavior: "smooth" });
  }

  function renderStep() {
    root.classList.remove("is-done");
    progress();
    if (started) keepInView();
    if (step >= STEPS.length) return renderContacts();
    var st = STEPS[step];
    var h = '<p class="quiz__q">' + esc(st.q) + '</p>' + (st.hint ? '<p class="quiz__hint">' + esc(st.hint) + '</p>' : "");
    st.opts.forEach(function (o, i) {
      var t = typeof o === "string" ? o : o.t;
      h += '<button type="button" class="quiz__opt' + (answers[st.key] === t ? " is-sel" : "") + '" data-i="' + i + '">' + esc(t) + '</button>';
    });
    body.innerHTML = h;
  }

  function renderContacts() {
    body.innerHTML =
      '<p class="quiz__q">Куда эксперту написать или позвонить?</p>' +
      '<div class="field"><input type="text" name="name" placeholder="Имя" autocomplete="name"></div>' +
      '<div class="field"><input type="tel" name="phone" placeholder="WhatsApp, с кодом страны *" autocomplete="tel"></div>' +
      '<input class="hp" type="text" name="company" tabindex="-1" autocomplete="off" aria-hidden="true">' +
      '<button type="button" class="quiz__opt is-sel" data-ok="1">Подтверждаю, отвечу на звонок или WhatsApp</button>' +
      '<button type="button" class="quiz__opt" data-ok="0">Консультация не нужна</button>' +
      '<button class="btn" type="button" data-send>Отправить анкету</button>' +
      '<p class="consent">Нажимая на кнопку, вы даете согласие на обработку <a href="/files/policy_20241106155551.pdf" target="_blank" rel="noopener">персональных данных</a>.</p>' +
      '<div class="quiz__note"></div>';
    var f = body.querySelector('input[name="name"]');
    if (f && window.innerWidth >= 760) setTimeout(function () { f.focus(); }, 60);
  }

  function stop(key, val) {
    root.classList.add("is-done");
    bar.style.width = "100%";
    beacon("quiz_disq", key + ": " + val);
    ev("quiz_disqualified", { quiz_step: key });
    body.innerHTML = '<div class="quiz__end">' +
      '<h3>Спасибо за интерес</h3>' +
      '<p>По вашим ответам сейчас мы, к сожалению, не сможем помочь с ВНЖ Испании.</p>' +
      '<button type="button" class="quiz__link" data-restart>Ошиблись в ответе? Пройти заново</button></div>';
  }

  function done() {
    root.classList.add("is-done");
    bar.style.width = "100%";
    body.innerHTML = '<div class="quiz__end">' +
      '<div class="tick-round"><img src="/img/icon-check.svg" width="28" height="28" alt=""></div>' +
      '<h3>Спасибо, анкета получена</h3>' +
      '<p>Эксперт напишет вам в WhatsApp или позвонит, чтобы договориться о времени консультации.</p></div>';
  }

  function send() {
    if (sending) return;
    var note = body.querySelector(".quiz__note");
    var name = (body.querySelector('input[name="name"]').value || "").trim();
    var phoneEl = body.querySelector('input[name="phone"]');
    var phone = (phoneEl.value || "").trim(), d = phone.replace(/\D/g, "");
    var okSel = body.querySelector("[data-ok].is-sel");
    if (okSel && okSel.dataset.ok === "0") return stop("contact", "Консультация не нужна");
    if (d.length < 9 || d.length > 15) {
      phoneEl.closest(".field").classList.add("field--err");
      note.textContent = "Укажите номер с кодом страны, например +7 900 000-00-00.";
      phoneEl.focus();
      return;
    }
    phoneEl.closest(".field").classList.remove("field--err");
    note.textContent = "";
    var btn = body.querySelector("[data-send]");
    sending = true; btn.disabled = true; btn.textContent = "Отправляем...";
    var a = Object.assign({}, answers, { contact: "Подтвердил, ответит на звонок или WhatsApp" });
    fetch("/api/vscom-lead", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        form: FORM_ID, source: "quiz", name: name, phone: phone,
        quiz: a, page: location.href, referrer: document.referrer || "", utm: utm,
        lang: navigator.language || "", elapsed: Math.round((Date.now() - openedAt) / 1000),
        company: (body.querySelector('input[name="company"]').value || "")
      })
    }).then(function (r) { return r.json().catch(function () { return {}; }); })
      .then(function (res) {
        if (res && res.ok) {
          done();
          ev("generate_lead", { page_location: location.href });
          try { if (typeof window.ym === "function") ym(112104063, "reachGoal", "quiz_lead"); } catch (e) {}
          if (typeof window.gtag_report_conversion === "function") gtag_report_conversion();
        } else {
          note.textContent = (res && res.message) || "Не получилось отправить. Напишите нам в WhatsApp.";
        }
      })
      .catch(function () { note.textContent = "Ошибка сети. Попробуйте ещё раз или напишите в WhatsApp."; })
      .then(function () { sending = false; if (btn.isConnected) { btn.disabled = false; btn.textContent = "Отправить анкету"; } });
  }

  body.addEventListener("click", function (e) {
    if (e.target.closest("[data-restart]")) { answers = {}; step = 0; return renderStep(); }
    if (e.target.closest("[data-send]")) return send();
    var ok = e.target.closest("[data-ok]");
    if (ok) {
      body.querySelectorAll("[data-ok]").forEach(function (b) { b.classList.toggle("is-sel", b === ok); });
      return;
    }
    var opt = e.target.closest(".quiz__opt[data-i]");
    if (!opt) return;
    var st = STEPS[step], o = st.opts[+opt.dataset.i], t = typeof o === "string" ? o : o.t;
    answers[st.key] = t;
    opt.classList.add("is-sel");
    if (!started) { started = true; beacon("form_start"); ev("quiz_start"); }
    ev("quiz_step", { quiz_step: st.key });
    setTimeout(function () {
      if (typeof o !== "string" && o.stop) return stop(st.key, t);
      step++; renderStep();
    }, 160);
  });
  body.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && e.target.tagName === "INPUT") { e.preventDefault(); send(); }
  });
  back.addEventListener("click", function () { if (step > 0) { step--; renderStep(); } });

  renderStep();
})();
</script>
</body>'''
sub('</body>', JS)

open(DST, "w", encoding="utf-8").write(s)
print("ok", DST, len(s))
