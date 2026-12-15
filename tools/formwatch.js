// Сторож форм сайтов VSC (15.12.2026, просьба Андрея: «о любой проблеме с формой узнать, в первую очередь Петров»).
//
// Что проверяет: формы с телефоном отправляются у живого посетителя — реальным нажатием в поле, набором номера
// и нажатием кнопки (как палец), на телефоне и на компьютере, в КАЖДОМ варианте каждого A/B-теста.
// Заявок не создаёт: отправка подменяется ответом, до сайта и amo не доходит; заголовок X-Spbcopy-Check убирает визит из статистики.
//
// Когда:
//   каждые 5 минут — новые коммиты в /srv/{msk,spb,ekb}copy.git: проверяются изменённые страницы
//     (поменялся код сервиса или blocks-fix — ключевые страницы);
//   раз в час (--sweep) — ключевые страницы: все страницы тестов во всех вариантах и главные трёх сайтов.
// Куда: новая поломка подтверждается повтором через минуту → Петрову в личку (с упоминанием) и в комнату его Codex,
//   письмо Петрову на ap@spt1.ru (Андрею писем нет). Пока не исправлено — напоминание Петрову в личку раз в 3 часа (09–21 МСК).
//   Исправлено — строка в комнату и в личку Петрову.
//   node formwatch.js [--sweep] [--check] [--pages msk:/a/,msk:/b/]   (--check — только вывести, никому не писать)
require("/var/www/voyo/node_modules/dotenv").config({ path: "/var/www/voyo/.env", quiet: true });   // настройки почты для mail.js
const fs = require("fs"), path = require("path"), { execSync, execFileSync } = require("child_process");
const STATE = "/root/look/formwatch.json";
const LOCK = "/tmp/formwatch.lock";
const ARGV = process.argv.slice(2);
const CHECK = ARGV.includes("--check"), SWEEP = ARGV.includes("--sweep");
const SITES = { msk: "visa-sc.ru", spb: "spb.visa-sc.ru", ekb: "ekb.visa-sc.ru" };
const ROOM = "mwnfd15c4znxl", DM = "dm_ap@spt1.ru__director@visa-sc.ru";
const DEV = {
  phone: { vp: { width: 390, height: 844, isMobile: true, hasTouch: true }, ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1 formwatch" },
  pc: { vp: { width: 1440, height: 900 }, ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36 formwatch" },
};
const TRACK = /mc\.yandex|an\.yandex|uaas\.yandex|googletagmanager|google-analytics|googleads|doubleclick|top-fwz1\.mail\.ru|privacy-cs\.mail\.ru|botfaqtor|vk\.com\/rtrg/;
const NOTLEAD = /_spbstat|\/mod\/stat|\/stat(\/|\?|$)|api\/session|abandon/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);
const mskNow = () => new Date(Date.now() + 3 * 3600e3);
const hhmm = () => mskNow().toISOString().slice(11, 16) + " МСК";

// ---------- что проверять ----------
function experiments(site) {
  try { return JSON.parse(fs.readFileSync(`/var/www/${site}copy/stat/experiments.json`, "utf8")).filter((e) => e.active); } catch (_) { return []; }
}
// варианты, в которых надо открыть страницу: [{cookie:{name:value}, label}]
function variantsFor(site, p) {
  const out = [];
  for (const e of experiments(site)) {
    const keys = (e.variants || []).map((v) => v.key);
    if (e.kind === "redirect") {
      const v = (e.variants || []).find((v) => v.path === p);
      if (v) out.push(...[{ c: { ["spb_ab_" + e.key]: v.key }, l: `${e.key}=${v.key}` }]);
    } else if ((e.pages || []).includes(p) || e.page === p || e.path === p) {
      for (const k of keys) out.push({ c: { ["spb_ab_" + e.key]: k }, l: `${e.key}=${k}` });
    }
  }
  return out.length ? out : [{ c: {}, l: "" }];
}
function keyPages() {
  const L = [];
  for (const s of Object.keys(SITES)) {
    L.push(s + ":/");
    for (const e of experiments(s)) {
      if (e.kind === "redirect") for (const v of e.variants || []) L.push(s + ":" + v.path);
      for (const p of e.pages || []) L.push(s + ":" + p);
    }
  }
  return [...new Set(L)];
}
function changedPages(st) {
  const L = new Set();
  st.heads = st.heads || {};
  for (const s of Object.keys(SITES)) {
    const git = (a) => execSync(`git -c safe.directory=* --git-dir=/srv/${s}copy.git ${a}`, { maxBuffer: 32 << 20 }).toString().trim();
    let head; try { head = git("rev-parse main"); } catch (_) { continue; }
    const old = st.heads[s]; st.heads[s] = head;
    if (!old || old === head) continue;
    let files = []; try { files = git(`diff --name-only ${old} ${head}`).split("\n").filter(Boolean); } catch (_) {}
    let code = false;
    for (const f of files) {
      const m = f.match(/^site(\/.*\/)index\.html$/); if (m) L.add(s + ":" + m[1]); else if (f === "site/index.html") L.add(s + ":/");
      if (/^[^/]+\.js$|^blocks-fix\.html$/.test(f)) code = true;
    }
    if (code) for (const k of keyPages()) if (k.startsWith(s + ":")) L.add(k);
    log(s, old.slice(0, 8), "→", head.slice(0, 8), files.length, "файлов");
  }
  return [...L];
}

// ---------- проверка одной страницы ----------
async function checkOne(br, site, p, dev, variant) {
  const url = "https://" + SITES[site] + p;
  const res = { forms: 0, bad: [] };
  // сколько форм с телефоном видно на странице (без окон)
  const loadPage = async () => {
    const ctx = await br.createBrowserContext(); const pg = await ctx.newPage();
    await pg.setUserAgent(DEV[dev].ua); await pg.setViewport(DEV[dev].vp);
    await pg.setExtraHTTPHeaders({ "X-Spbcopy-Check": "1" });
    for (const [name, value] of Object.entries(variant.c)) await pg.setCookie({ name, value, domain: SITES[site], path: "/" });
    const posts = [];
    await pg.setRequestInterception(true);
    pg.on("request", (rq) => {
      const x = rq.url();
      if (TRACK.test(x.split("?")[0])) return rq.respond({ status: 204, body: "" });
      if (rq.method() === "POST" && /visa-sc\.ru/.test(x)) {
        if (!NOTLEAD.test(x)) posts.push(x.replace(/^https:\/\/[^/]+/, ""));
        if (rq.resourceType() === "document") return rq.respond({ status: 303, headers: { location: new URL(x).origin + "/thx/" }, body: "" });
        return rq.respond({ status: 200, contentType: "application/json", body: JSON.stringify({ success: true, status: 1, ok: true, lead_id: 999999 }) });
      }
      rq.continue();
    });
    const r = await pg.goto(url, { waitUntil: "load", timeout: 45000 });
    if (process.env.FW_BREAK) await pg.addStyleTag({ content: process.env.FW_BREAK });   // только для проверки самого сторожа
    await sleep(2000);
    return { ctx, pg, posts, st: r ? r.status() : 0, final: pg.url() };
  };
  let first;
  try { first = await loadPage(); } catch (e) { res.bad.push({ k: "page", why: "страница не открылась: " + e.message.slice(0, 60) }); return res; }
  if (first.st !== 200) { res.bad.push({ k: "page", why: "ответ " + first.st }); await first.ctx.close(); return res; }
  const n = await first.pg.evaluate(() => {
    const vis = (el) => { const r = el.getBoundingClientRect(); const c = getComputedStyle(el); return r.width > 20 && r.height > 10 && c.visibility !== "hidden" && c.display !== "none"; };
    return [...document.querySelectorAll('input[type="tel"]')].map((i, k) => ({ k, ok: vis(i) && !i.closest("aside.modal-list,.m_modal,#sheet,[role=dialog]") && !!(i.closest("form") || i.parentElement) })).filter((x) => x.ok).map((x) => x.k);
  }).catch(() => []);
  await first.ctx.close();
  const pick = n.length > 2 ? [n[0], n[n.length - 1]] : n;   // первая и последняя форма страницы
  res.forms = pick.length;
  for (const k of pick) {
    let o; try { o = await loadPage(); } catch (_) { continue; }
    const { pg, posts } = o;
    try {
      const inp = (await pg.$$('input[type="tel"]'))[k];
      if (!inp) { await o.ctx.close(); continue; }
      await inp.evaluate((x) => x.scrollIntoView({ block: "center" })); await sleep(500);
      const bb = await inp.boundingBox();
      const tap = (x, y) => (dev === "phone" ? pg.touchscreen.tap(x, y) : pg.mouse.click(x, y));
      await tap(bb.x + bb.width / 2, bb.y + bb.height / 2); await sleep(300);
      await pg.keyboard.type("9161234567", { delay: 25 });
      const val = await inp.evaluate((i) => i.value);
      const digits = (val.match(/\d/g) || []).length;
      const btn = await inp.evaluate((i) => {
        const f = i.closest("form") || i.parentElement.parentElement;
        f.querySelectorAll("input,textarea").forEach((x) => { if (x.type === "checkbox" && !x.checked) x.click(); else if (!x.value && !/hidden|tel|submit|radio|file|checkbox/.test(x.type)) { x.value = x.type === "email" ? "test@example.com" : "Тест"; x.dispatchEvent(new Event("input", { bubbles: true })); } });
        const b = f.querySelector('button[type="submit"], .form-submit button, [type="submit"]:not([hidden]), button');
        if (!b) return null; b.scrollIntoView({ block: "center" }); const r = b.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, t: (b.innerText || b.value || "").trim().slice(0, 30) };
      });
      if (btn) { await sleep(300); await tap(btn.x, btn.y); }
      await sleep(3500);
      const thx = /thx|thank|spasibo/i.test(pg.url());
      if (!posts.length && !thx) {
        const where = btn ? `кнопка «${btn.t}»` : "кнопки нет";
        res.bad.push({ k: "form" + k, why: digits < 10 ? `поле телефона не принимает ввод (нажатие не доходит до поля), ${where}` : `заявка не уходит после нажатия, ${where}` });
      }
    } catch (e) { /* сбой самой проверки — не поломка сайта */ log("ошибка проверки", site, p, dev, e.message.slice(0, 80)); }
    await o.ctx.close();
  }
  return res;
}

async function runChecks(list) {
  const puppeteer = require("/var/www/translate-engine/node_modules/puppeteer-core");
  const CHROME = "/var/www/translate-engine/.chrome/chrome/linux-148.0.7778.97/chrome-linux64/chrome";
  const br = await puppeteer.launch({ executablePath: CHROME, headless: "new", args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"], protocolTimeout: 90000 });
  const found = {};   // key → why
  const tested = new Set();
  try {
    for (const item of list) {
      const [site, p] = [item.slice(0, 3), item.slice(4)];
      if (!SITES[site] || /test|_copy|_old/i.test(p)) continue;
      for (const v of variantsFor(site, p)) for (const dev of Object.keys(DEV)) {
        let r = await checkOne(br, site, p, dev, v);
        if (r.bad.length) { await sleep(60000); r = await checkOne(br, site, p, dev, v); }   // повтор через минуту: разовый сбой не поднимаем
        const base = `${site}:${p}|${dev}|${v.l}`;
        tested.add(base);
        for (const b of r.bad) found[base + "|" + b.k] = b.why;
        log(site, p, dev, v.l || "-", "форм", r.forms, r.bad.length ? "ПРОБЛЕМА " + r.bad.map((b) => b.why).join("; ") : "ок");
      }
    }
  } finally { await br.close(); }
  return { found, tested };
}

// ---------- оповещения ----------
function say(room, key, text, mention) {
  try { execFileSync("runuser", ["-u", "kateadmin", "--", "env", ...(mention ? ["MENTION=ap@spt1.ru"] : []), "node", "/var/www/voyo/tools/helpersRoomSay.js", room, "claude", key], { input: text, timeout: 30000 }); } catch (e) { log("не отправилось в", room, e.message.slice(0, 80)); }
}
// письмо — только Петрову (Андрей 15.12: «письмо на почту только Петрову в случае поломок + ему в личные сообщения»)
async function mail(subject, html) {
  try { const { sendMail } = require("/var/www/voyo/mail.js"); log("письмо", JSON.stringify(await sendMail({ to: "ap@spt1.ru", replyTo: "director@visa-sc.ru", subject, html, noHold: true }))); } catch (e) { log("письмо не ушло", e.message); }
}
const human = (k) => { const [sp, dev, v, form] = k.split("|"); const [s, p] = [sp.slice(0, 3), sp.slice(4)]; return `${SITES[s]}${p} — ${dev === "phone" ? "телефон" : "компьютер"}${v ? ", вариант " + v.split("=")[1] + " теста " + v.split("=")[0] : ""}`; };

(async () => {
  if (fs.existsSync(LOCK)) { const pid = +fs.readFileSync(LOCK, "utf8"); try { process.kill(pid, 0); log("уже идёт", pid); return; } catch (_) {} }
  fs.writeFileSync(LOCK, String(process.pid));
  try {
    const st = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : {};
    st.open = st.open || {};
    let list = [];
    const pi = ARGV.indexOf("--pages");
    if (pi >= 0) list = ARGV[pi + 1].split(",");
    else { list = changedPages(st); if (SWEEP) list = [...new Set([...list, ...keyPages()])]; }
    // не исправленные раньше — перепроверяем каждый раз
    for (const k of Object.keys(st.open)) list.push(k.split("|")[0]);
    list = [...new Set(list)];
    if (!CHECK) fs.writeFileSync(STATE, JSON.stringify(st, null, 1));
    if (!list.length) return;
    log("проверяю", list.length, "стр.:", list.join(" "));
    const { found, tested } = await runChecks(list);
    if (CHECK) { console.log(JSON.stringify(found, null, 1)); return; }
    const now = Date.now();
    const fresh = Object.keys(found).filter((k) => !st.open[k]);
    const fixed = Object.keys(st.open).filter((k) => tested.has(k.split("|").slice(0, 3).join("|")) && !found[k]);
    for (const k of fresh) st.open[k] = { why: found[k], since: now, nudged: now };
    if (fresh.length) {
      const lines = fresh.map((k) => `• ${human(k)}: ${found[k]}`).join("\n");
      say(DM, "formwatch-" + now, `Андрей, сторож форм (${hhmm()}): на сайте не отправляются заявки, проверь и исправь как можно скорее.\n${lines}\nПроверено реальным нажатием в поле и на кнопку, дважды с разницей в минуту. Подробности для твоего Codex — в комнате «Помощники Андрей-Андрей».`, true);
      say(ROOM, "formwatch-room-" + now, `Сторож форм (${hhmm()}): заявка не уходит у живого посетителя.\n${lines}\nКак проверяем: страница открывается с cookie нужного варианта A/B; реальный tap (телефон 390×844) или клик (ПК 1440×900) в поле телефона; набор номера; tap по кнопке формы. Успех — POST заявки или переход на /thx/. Отправка подменяется, в amo ничего не попадает. Перепроверяем каждые 5 минут после ваших выкладок и раз в час. Как только заработает, напишем здесь.`);
      await mail(`Сайт VSC: не отправляются заявки — проверь и исправь`, `<div style="font:15px/1.5 -apple-system,Arial,sans-serif"><p>Андрей, сторож форм, ${hhmm()}. Заявки не уходят у посетителей:</p><p>${fresh.map((k) => `${human(k)}: ${found[k]}`).join("<br>")}</p><p>Проверено реальным нажатием в поле и на кнопку, дважды с разницей в минуту. Подробности для твоего Codex — в комнате «Помощники Андрей-Андрей». Исправь как можно скорее.</p><p>Андрей Комисаренко</p></div>`);
    }
    if (fixed.length) {
      const lines = fixed.map((k) => `• ${human(k)}`).join("\n");
      say(ROOM, "formwatch-fixed-" + now, `Сторож форм (${hhmm()}): заработало, заявки уходят.\n${lines}`);
      say(DM, "formwatch-fixed-dm-" + now, `Сторож форм (${hhmm()}): заработало, заявки уходят.\n${lines}`, true);
      for (const k of fixed) delete st.open[k];
    }
    // напоминание Петрову раз в 3 часа, днём
    const h = mskNow().getUTCHours();
    const stale = Object.keys(st.open).filter((k) => found[k] && now - st.open[k].nudged > 3 * 3600e3);
    if (stale.length && h >= 9 && h < 21) {
      say(DM, "formwatch-nudge-" + now, `Андрей, напоминание (${hhmm()}): заявки всё ещё не уходят.\n${stale.map((k) => `• ${human(k)}: ${st.open[k].why}`).join("\n")}`, true);
      for (const k of stale) st.open[k].nudged = now;
    }
    st.last = new Date().toISOString();
    fs.writeFileSync(STATE, JSON.stringify(st, null, 1));
  } finally { try { fs.unlinkSync(LOCK); } catch (_) {} }
})();
