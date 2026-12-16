// ─────────────────────────── Поддержка eSIM: чат и обращения ───────────────────────────
// На витрине две кнопки: «Оставить обращение» (форма) и «Написать в чат».
//
// Как это работает (Андрей, 22.09.2026):
//   • человек пишет в чат прямо на сайте, ему сразу отвечает автоответ, а следом
//     первая линия разбирает проблему по живым данным (см. chatAutoAnswer в esim.js);
//   • на почту director@ письмо уходит ТОЛЬКО если первая линия не справилась
//     («требуется внимание», не чаще раза в 12 часов на чат) и только в рабочее
//     окно: с понедельника 08:00 до пятницы 15:00 МСК, вне окна письмо ждёт;
//   • всё остальное видно в панели, раздел «Поддержка»;
//   • 28 сентября письма не уходят вовсе (ESIM_SUPPORT_BLACKOUT);
//   • Андрей отвечает ОБЫЧНЫМ ответом на письмо — мы читаем почтовый ящик по IMAP,
//     вырезаем цитату и подпись и показываем ответ человеку в чате.
//
// Хранилище: .esim/chats.json — [{ id, ts, page, ua, ip, contact, messages: [...] }],
// очередь писем: .esim/mailqueue.json.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const DIR = path.join(__dirname, ".esim");
const CHATS = path.join(DIR, "chats.json");
const QUEUE = path.join(DIR, "mailqueue.json");
const IMAP_STATE = path.join(DIR, "mailin.json");

const TO = process.env.ESIM_SUPPORT_TO || "director@visa-sc.ru";
const BLACKOUT = String(process.env.ESIM_SUPPORT_BLACKOUT || "2026-09-28").split(",").map((s) => s.trim()).filter(Boolean);
const AUTO_REPLY = process.env.ESIM_SUPPORT_AUTOREPLY ||
  "Ваше сообщение получено. Ответ придёт сюда же, в этот чат.";

function readJson(f, d) { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (_) { return d; } }
function writeJson(f, d) {
  try { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(f, JSON.stringify(d, null, 1), "utf8"); }
  catch (e) { console.error("chat write:", e.message); }
}
const msk = (ts) => new Date((ts || Date.now()) + 3 * 3600e3);          // время в МСК
const mskDay = (ts) => msk(ts).toISOString().slice(0, 10);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

// ── рабочее окно писем: пн 08:00 → пт 15:00 МСК, без «чёрных» дат ──
function mailWindowOpen(ts) {
  const d = msk(ts);
  if (BLACKOUT.indexOf(d.toISOString().slice(0, 10)) >= 0) return false;
  const day = d.getUTCDay();                 // 0 — воскресенье
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60;
  if (day === 0 || day === 6) return false;                       // выходные
  if (day === 1 && hour < 8) return false;                        // до понедельника 08:00
  if (day === 5 && hour >= 15) return false;                      // после пятницы 15:00
  return true;
}

// ── до 10.12.2026 обращения — Кате и Петрову, не Андрею (Андрей 27.11.2026) ──
// Пока режим включён: письма поддержки уходят на ESIM_SUPPORT_TO без director@, а Кате то же
// самое пишем в комнату «Помощники Андрей-Катя» и в её личную переписку с Андреем.
// С 10.12 00:00 МСК всё само возвращается как было: письма снова и Андрею, в чаты Кате не пишем.
const KATE_UNTIL = Date.parse(process.env.ESIM_SUPPORT_KATE_UNTIL || "2026-12-10T00:00:00+03:00");
function kateMode() { return Date.now() < KATE_UNTIL; }
function supportTo() {
  if (!kateMode()) return TO;
  const list = TO.split(",").map((s) => s.trim()).filter((s) => s && !/^director@visa-sc\.ru$/i.test(s));
  return list.length ? list.join(",") : TO;
}
function tellKate(m) {
  const text = ("Катя, от Андрея. Обращение в поддержку eSIM (до 10.12 они идут тебе и Петрову, мне не пишут).\n\n" +
    String(m.subject || "").replace(/^VOYO eSIM:\s*/, "") + "\n\n" + String(m.text || "")).slice(0, 3900);
  const key = "esim-sup-" + (m.id || crypto.randomBytes(4).toString("hex"));
  const run = (args, k) => {
    try {
      const p = require("child_process").spawn("runuser", ["-u", "kateadmin", "--", "node"].concat(args, [k]), { stdio: ["pipe", "ignore", "ignore"], timeout: 30000 });
      p.on("error", (e) => console.error("esim support → Кате:", e.message));
      p.stdin.end(text);
    } catch (e) { console.error("esim support → Кате:", e.message); }
  };
  run([path.join(__dirname, "tools", "helpersRoomSay.js"), "gmvcc6iz9pmsc", "claude"], key + "-room");
  run([path.join(__dirname, "tools", "kateDmSay.js")], key + "-dm");
}

// ── очередь писем: вне окна копим, внутри отправляем ──
function queueMail(mail) {
  const q = readJson(QUEUE, []);
  q.push(Object.assign({ id: crypto.randomBytes(4).toString("hex"), ts: Date.now() }, mail));
  writeJson(QUEUE, q.slice(-500));
}
// Письмо уходит, только когда первая линия не справилась и вопрос ждёт человека.
// Андрей 23.09.2026: «не надо слать имейлы на каждое сообщение в чате, просто
// пиши, что требуется внимание, я зайду в админку и посмотрю».
const ATTENTION_EVERY_MS = Number(process.env.ESIM_SUPPORT_ATTENTION_MS || 12 * 3600e3);
const PANEL_URL = process.env.ESIM_PANEL_URL || "https://dev.voyomobile.ru";
function attention(chat, why) {
  const list = loadChats();
  const c = list.find((x) => x.id === chat.id) || chat;
  if (c.mailedAt && Date.now() - c.mailedAt < ATTENTION_EVERY_MS) return false;
  c.mailedAt = Date.now();
  saveChats(list);
  const said = (c.messages || []).filter((m) => m.from === "client").slice(-10)
    .map((m) => "\u2022 " + m.text).join("\n");
  queueMail({
    subject: "VOYO eSIM: нужен ответ в чате поддержки #" + c.id,
    text: "В чате поддержки ждёт человек, сами мы не справились.\n\n" +
      "Почему: " + (why || "вопрос не разобрать автоматически") + "\n\n" +
      "Что пишет:\n" + (said || "—") + "\n\n" +
      "— — —\n" +
      "Ответить: панель " + PANEL_URL + ", раздел «Поддержка».\n" +
      "Можно и обычным ответом на это письмо: текст увидит человек в чате.\n" +
      "Если нужна замена eSIM за наш счёт, решение за вами: Андрей Петров (через своего Claude, ручки replace-options и replace) или Андрей Комисаренко.\n\n" +
      "Страница: " + (c.page || "—") + "\n" +
      (c.contact ? "Контакт: " + c.contact + "\n" : "") +
      "Чат: " + c.id,
  });
  console.log("esim support: письмо «нужен ответ» по чату", c.id, "—", why);
  return true;
}

async function flushQueue(sendMail) {
  if (!sendMail) return 0;
  const q = readJson(QUEUE, []);
  if (!q.length || !mailWindowOpen()) return 0;
  const rest = [];
  let sent = 0;
  // Письмо по обращению с формы ждало окна (выходные, ночь), а человек тем
  // временем сам нажал «Всё заработало» — такое письмо уже не нужно (05.10.2026)
  const help = readJson(path.join(DIR, "help.json"), []);
  const closed = (m) => m.caseId && help.some((h) => h.id === m.caseId && h.result === "ok");
  for (const m of q) {
    if (closed(m)) { console.log("esim support: письмо по обращению", m.caseId, "не отправлено, человек сам закрыл"); continue; }
    const r = await sendMail({ to: m.to || supportTo(), subject: m.subject, text: m.text, replyTo: m.replyTo }).catch(() => ({ ok: false }));
    if (r && r.ok !== false) { sent++; if (!m.to && kateMode()) tellKate(m); } else rest.push(m);
    await new Promise((r2) => setTimeout(r2, 300));
  }
  writeJson(QUEUE, rest);
  if (sent) console.log("esim support: отправлено писем из очереди", sent);
  return sent;
}

// ── чаты ──
function loadChats() { return readJson(CHATS, []); }
function saveChats(list) { writeJson(CHATS, list.slice(0, 3000)); }
function findChat(id) { return loadChats().find((c) => c.id === String(id || "")); }

function newChatId() { return crypto.randomBytes(4).toString("hex"); }

// Сообщение от клиента: кладём в чат, отвечаем автоответом, письмо — в очередь
function clientMessage({ id, text, page, ua, ip, contact, tgChatId, vid, owner, file, brand, host }) {
  const list = loadChats();
  let chat = list.find((c) => c.id === id);
  if (!chat) {
    chat = { id: id || newChatId(), ts: Date.now(), page: String(page || "").slice(0, 200),
      ua: String(ua || "").slice(0, 200), ip: ip || null, contact: null, messages: [] };
    list.unshift(chat);
  }
  if (contact) chat.contact = String(contact).slice(0, 120);
  // 08.12.2026: почту или телефон клиент часто пишет просто сообщением в чат. Раньше contact оставался
  // пустым, и оператор не мог ответить письмом («почты клиента нет»), а ответ в чате клиент, ушедший
  // с сайта, не видел. Почта важнее телефона: ею заменяем телефон, телефон берём, только если пусто.
  {
    const t = String(text || "");
    const em = (t.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/) || [])[0];
    const ph = (t.replace(/[\s()-]/g, "").match(/(?:\+?7|8)\d{10}\b/) || [])[0];
    if (em && !/@/.test(chat.contact || "")) chat.contact = em.toLowerCase().slice(0, 120);
    else if (ph && !chat.contact) chat.contact = ph.slice(0, 20);
  }
  if (tgChatId) chat.tgChatId = String(tgChatId);   // ответ уйдёт человеку в телеграм
  // вошедший в кабинет eSIM: переписка привязана к его почте и открывается на любом его устройстве (16.12.2026)
  if (owner) chat.owner = String(owner).slice(0, 120);
  // бренд и сайт, откуда пишут: копия ответа на почту уходит под тем же брендом (16.12.2026)
  if (brand === "vsc") chat.brand = "vsc";
  if (host) chat.host = String(host).toLowerCase().slice(0, 60);
  // браузер покупателя: по нему находим его заказы, даже если контакт не оставлен (12.10.2026)
  if (vid) chat.vid = String(vid).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
  const clean = String(text || "").slice(0, 4000).trim();
  if (!clean) return null;
  const first = !chat.messages.length;
  // файл из чата на сайте (16.12.2026): в text ссылка для сотрудников и писем, в file — для окна чата и робота
  const msg = { from: "client", text: clean, ts: Date.now() };
  if (file && file.url) msg.file = { url: String(file.url).slice(0, 300), name: String(file.name || "").slice(0, 120), img: !!file.img, f: String(file.f || "").slice(0, 80) };
  chat.messages.push(msg);
  // на первое сообщение подтверждаем приём, дальше в переписку не лезем
  if (first) chat.messages.push({ from: "bot", text: AUTO_REPLY, ts: Date.now() + 1 });
  chat.lastAt = Date.now();
  saveChats(list);

  return chat;   // письмо уйдёт, только если первая линия не справится (attention)
}

// Ответ оператора (из письма или из панели)
let _onOperator = null;
function onOperator(fn) { _onOperator = fn; }
// 16.12.2026: клиент ответил на письмо робота поддержки (тема «… [#чат]», ответ на ящик сервера) — в его чат
let _onClientMail = null;
function onClientMail(fn) { _onClientMail = fn; }
let _isCustomer = null;   // (почта) → true, если это наш покупатель (письма без номера дела)
function isCustomerMail(fn) { _isCustomer = fn; }
function operatorMessage(id, text, by) {   // by — кто ответил через ручки поддержки (Андрей Петров, 20.10.2026)
  const list = loadChats();
  const chat = list.find((c) => c.id === String(id || ""));
  if (!chat) return null;
  const clean = String(text || "").slice(0, 4000).trim();
  if (!clean) return null;
  // 08.12.2026: тот же ответ второй раз за 15 минут не дублируем (07.12 клиентке в Дубае один текст ушёл дважды)
  const dup = chat.messages.slice(-6).some((m) => m.from === "operator" && m.text === clean && Date.now() - m.ts < 15 * 60e3);
  if (dup) { console.log("esim support: повтор ответа оператора пропущен", chat.id); return chat; }
  chat.messages.push(Object.assign({ from: "operator", text: clean, ts: Date.now() }, by ? { by: String(by).slice(0, 40) } : {}));
  chat.lastAt = Date.now();
  saveChats(list);
  console.log("esim support: ответ оператора в чат", chat.id);
  if (_onOperator) { try { _onOperator(chat, clean, "operator"); } catch (e) { console.error("esim support hook:", e.message); } }
  return chat;
}

// Ответ первой линии: разбор по живым данным сразу после сообщения человека.
// Идёт тем же путём, что и ответ оператора, — значит попадёт и в телеграм.
function botMessage(id, text, flag) {
  const list = loadChats();
  const chat = list.find((c) => c.id === String(id || ""));
  if (!chat) return null;
  const clean = String(text || "").slice(0, 4000).trim();
  if (!clean) return null;
  chat.messages.push({ from: "bot", text: clean, ts: Date.now() });
  if (flag) chat[flag] = Date.now();
  chat.lastAt = Date.now();
  saveChats(list);
  if (_onOperator) { try { _onOperator(chat, clean, "bot"); } catch (e) { console.error("esim support hook:", e.message); } }
  return chat;
}

// Служебная строка робота в переписке: вопрос об оценке и «спасибо» после неё.
// В телеграм её не пересылаем — там бот присылает своё сообщение с кнопками.
function silentBot(id, text, extra) {
  const list = loadChats();
  const chat = list.find((c) => c.id === String(id || ""));
  if (!chat) return null;
  chat.messages.push(Object.assign({ from: "bot", text: String(text || "").slice(0, 1000), ts: Date.now() }, extra || {}));
  saveChats(list);
  return chat;
}

// ── разбор ответа из письма: убираем цитату и подпись ──
function stripReply(raw) {
  const lines = String(raw || "").replace(/\r/g, "").split("\n");
  const out = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) break;                                   // цитата
    if (/^\s*--\s*$/.test(line)) break;                              // подпись
    if (/^[\s_\-—=]{3,}$/.test(line)) break;                          // черта перед подписью
    if (/^\s*(С уважением|Best regards|Regards|Sincerely)\b/i.test(line)) break;
    if (/^\s*(On .+ wrote:|.*\b\d{1,2}\s+\S+\s+\d{4}.*(пишет|wrote):)\s*$/i.test(line)) break;
    if (/^\s*(От|From|Кому|To|Отправлено|Sent|Тема|Subject)\s*:/i.test(line)) break;
    if (/^-{3,}\s*(Исходное сообщение|Original Message)/i.test(line)) break;
    out.push(line);
  }
  return out.join("\n").trim();
}

// ── чтение ответов из почтового ящика ──
// Соединение с mail.ru иногда рвётся по таймауту, и imapflow кидает 'error'
// в процесс — без своего обработчика это уронило бы весь сервер. Поэтому:
// свой таймаут, свой обработчик ошибок и мягкое закрытие.
let _imapBusy = false;
async function pollMailbox() {
  if (_imapBusy) return 0;
  const user = process.env.SMTP_USER, pass = process.env.SMTP_PASS;
  if (!user || !pass) return 0;
  _imapBusy = true;
  let done = 0;
  let client = null;
  try {
    const { ImapFlow } = require("imapflow");
    const { simpleParser } = require("mailparser");
    client = new ImapFlow({
      host: process.env.IMAP_HOST || "imap.mail.ru", port: 993, secure: true,
      auth: { user, pass }, logger: false, emitLogs: false,
      socketTimeout: 45000, greetingTimeout: 15000, connectionTimeout: 20000,
    });
    client.on("error", (e) => console.error("esim support imap:", e.message));
    await client.connect();
    const lock = await client.getMailboxLock("INBOX");
    try {
      const state = readJson(IMAP_STATE, { ids: [] });
      const ids = new Set(state.ids || []);
      // берём только непрочитанные и только заголовки — письмо целиком тянем,
      // лишь когда в теме есть номер чата
      // ищем по дате, а не по «непрочитанным»: если письмо уже пометили прочитанным
      // (например, сорвалась прошлая попытка), ответ всё равно дойдёт — повторы
      // отсекаем по Message-ID
      const since = new Date(Date.now() - 3 * 864e5);
      const uids = (await client.search({ since }, { uid: true })) || [];   // именно UID, не номера
      for (const uid of uids.slice(-30)) {
        let subject = "", mid = "", from0 = "", date0 = 0;
        for await (const head of client.fetch(String(uid), { envelope: true, internalDate: true }, { uid: true })) {
          subject = (head.envelope && head.envelope.subject) || "";
          mid = (head.envelope && head.envelope.messageId) || ("uid:" + uid);
          from0 = String((((head.envelope && head.envelope.from) || [])[0] || {}).address || "").toLowerCase();
          date0 = head.internalDate ? new Date(head.internalDate).getTime() : 0;
        }
        let m = /#([0-9a-f]{6,12})/i.exec(subject);
        // 16.12.2026: письмо без номера дела — ответ покупателя на наше письмо (QR, корзина, возврат) или новое письмо.
        // Берём только от тех, кто у нас покупал или начинал оплату (решает _isCustomer), и только пришедшие после
        // включения (noIdSince), чтобы не разбирать заново старую почту. Остальное — чужое, не трогаем.
        if (!m) {
          if (!state.noIdSince) state.noIdSince = Date.now();
          if (!_isCustomer || !from0 || date0 < state.noIdSince || ids.has(mid) || !_isCustomer(from0)) continue;
          m = [null, ""];
        }
        await client.messageFlagsAdd({ uid: String(uid) }, ["\\Seen"], { uid: true }).catch(() => {});
        if (ids.has(mid)) continue;                             // это письмо уже разбирали
        ids.add(mid);
        let raw = null;
        for await (const full of client.fetch(String(uid), { source: true }, { uid: true })) raw = full.source;
        if (!raw) continue;
        const parsed = await simpleParser(raw);
        const body2 = stripReply(parsed.text || "");
        // кто ответил: письма о проблемах с 20.10.2026 приходят и Андрею Петрову (ESIM_SUPPORT_TO)
        const fromAddr = String(((parsed.from && parsed.from.value && parsed.from.value[0]) || {}).address || "").toLowerCase();
        const by = { "ap@spt1.ru": "Андрей Петров", "ekaterina.z@visa-sc.ru": "Екатерина Зайцева" }[fromAddr] || null;   // Зайцева с 16.11.2026
        // 16.12.2026: письма робота поддержки клиентам идут с ответом на этот ящик. Не сотрудник — значит, клиент:
        // его ответ кладём в чат клиентом, дальше разбирает робот. Отбойники и автоответы пропускаем.
        const staff = new Set(TO.split(",").concat(["director@visa-sc.ru", "ap@spt1.ru", "ekaterina.z@visa-sc.ru", user, process.env.ESIM_OWNER_EMAIL || ""])
          .map((x) => String(x).trim().toLowerCase()).filter(Boolean));
        if (!staff.has(fromAddr)) {
          const auto = /^(mailer-daemon|postmaster|no-?reply|bounce)/i.test(fromAddr) || /undeliver|delivery status|не доставлено|автоответ|auto.?reply|out of office/i.test(subject) ||
            (parsed.headers && /auto-replied|auto-generated/i.test(String(parsed.headers.get("auto-submitted") || "")));
          if (!auto && body2 && _onClientMail) { try { _onClientMail(m[1], body2, fromAddr); done++; } catch (e) { console.error("esim support client mail:", e.message); } }
          continue;
        }
        if (body2 && m[1]) { operatorMessage(m[1], body2, by); done++; }
      }
      writeJson(IMAP_STATE, { ids: Array.from(ids).slice(-1000), noIdSince: state.noIdSince || Date.now() });
    } finally { lock.release(); }
  } catch (e) {
    console.error("esim support imap:", e.message);
  } finally {
    try { if (client) await client.logout(); } catch (_) { try { client && client.close(); } catch (__) {} }
    _imapBusy = false;
  }
  if (done) console.log("esim support: ответов из почты", done);
  return done;
}

module.exports = { kateMode, supportTo, tellKate, mailWindowOpen, queueMail, attention, flushQueue, loadChats, saveChats, findChat, newChatId,
  clientMessage, operatorMessage, botMessage, silentBot, onOperator, onClientMail, isCustomerMail, stripReply, pollMailbox, esc, mskDay, TO, AUTO_REPLY, BLACKOUT };
