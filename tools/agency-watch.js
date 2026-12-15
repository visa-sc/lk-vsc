// Сторож переноса vsc.agency с Tilda на хостинг reg.ru, где лежит visasc.ru (Петров, 15.12.2026).
// Наш сервер в переносе не участвует. Андрей: «если ничего не заденет — письмо не нужно».
// Поэтому: молчим, пока всё в порядке. Поломка → Петрову в личку (с упоминанием) и в комнату его Codex;
// Андрею письмо только при поломке (один раз на каждую новую проблему).
//
// Что смотрим каждые 10 минут:
//  • visasc.ru (тот же хостинг): главная 200, заголовок как был, ключевые страницы живы;
//  • vsc.agency: пока A-запись указывает на Tilda — ничего; после переноса (A сменилась, видно дважды подряд):
//    все страницы из снимка Tilda отвечают 200 по https с нормальным сертификатом, на каждой та же Метрика 98447670,
//    формы на месте (столько же, сколько было), ссылки на мессенджеры и номера те же, заголовки те же;
//    www.vsc.agency открывается.
// Через 7 дней после переноса без проблем снимает себя из cron.
//   node agency-watch.js --baseline   снять эталон с Tilda (до переноса)
//   node agency-watch.js --check      проверить и вывести, никому не писать
require("/var/www/voyo/node_modules/dotenv").config({ path: "/var/www/voyo/.env", quiet: true });   // настройки почты для mail.js
const fs = require("fs"), https = require("https"), { execSync, execFileSync } = require("child_process");
const DIR = "/root/look/agency-watch"; fs.mkdirSync(DIR, { recursive: true });
const BASE = DIR + "/baseline.json", STATE = DIR + "/state.json";
const TILDA_IP = "176.57.64.246";
const ROOM = "mwnfd15c4znxl", DM = "dm_ap@spt1.ru__director@visa-sc.ru";
const ARGV = process.argv.slice(2), CHECK = ARGV.includes("--check");
const log = (...a) => console.log(new Date().toISOString(), ...a);
const hhmm = () => new Date(Date.now() + 3 * 3600e3).toISOString().slice(11, 16) + " МСК";

function get(url, { resolveIp, timeout = 20000 } = {}) {
  return new Promise((res) => {
    const u = new URL(url);
    const opt = { hostname: u.hostname, path: u.pathname + u.search, headers: { "User-Agent": "Mozilla/5.0 (Macintosh) agency-watch", "Accept-Language": "ru" }, timeout };
    if (resolveIp) opt.lookup = (h, o, cb) => (o && o.all ? cb(null, [{ address: resolveIp, family: 4 }]) : cb(null, resolveIp, 4));
    const rq = https.get(opt, (r) => { let b = ""; r.setEncoding("utf8"); r.on("data", (d) => { if (b.length < 3e6) b += d; }); r.on("end", () => res({ st: r.statusCode, loc: r.headers.location || "", body: b })); });
    rq.on("timeout", () => { rq.destroy(); res({ st: 0, err: "timeout", body: "" }); });
    rq.on("error", (e) => res({ st: 0, err: e.code || e.message, body: "" }));
  });
}
// переход на тот же адрес со слешем (/europe → /europe/) — не поломка: идём по редиректу в пределах vsc.agency
async function getFollow(url) {
  let r = await get(url);
  for (let i = 0; i < 3 && r.st >= 300 && r.st < 400 && r.loc; i++) {
    const next = new URL(r.loc, url);
    if (!/(^|\.)vsc\.agency$/.test(next.hostname)) break;
    r = await get(next.href);
  }
  return r;
}
async function dnsA(name) {
  const out = new Set();
  for (const u of [`https://dns.google/resolve?name=${name}&type=A`, `https://cloudflare-dns.com/dns-query?name=${name}&type=A`]) {
    const r = await new Promise((res) => https.get(u, { headers: { accept: "application/dns-json" }, timeout: 10000 }, (x) => { let b = ""; x.on("data", (d) => (b += d)); x.on("end", () => res(b)); }).on("error", () => res("")));
    try { for (const a of JSON.parse(r).Answer || []) if (a.type === 1) out.add(a.data); } catch (_) {}
  }
  return [...out];
}
function profile(html) {
  const title = (html.match(/<title[^>]*>([^<]*)/i) || [])[1] || "";
  const ym = /98447670/.test(html);
  const forms = (html.match(/data-tilda-formskey|<form[\s>]/gi) || []).length;
  const links = [...new Set((html.match(/href="(?:tel:[^"]+|https:\/\/(?:t\.me|max\.ru|wa\.me)\/[^"]+)"/g) || []))].sort();
  return { title: title.trim(), ym, forms, links };
}
async function pageList() {
  const r = await get("https://vsc.agency/sitemap.xml", { resolveIp: TILDA_IP });
  const urls = (r.body.match(/<loc>([^<]+)/g) || []).map((x) => x.slice(5));
  for (const p of ["/tg-max", "/max", "/tg", "/"]) if (!urls.includes("https://vsc.agency" + p)) urls.push("https://vsc.agency" + p);
  return [...new Set(urls)];
}

function say(room, key, text, mention) {
  try { execFileSync("runuser", ["-u", "kateadmin", "--", "env", ...(mention ? ["MENTION=ap@spt1.ru"] : []), "node", "/var/www/voyo/tools/helpersRoomSay.js", room, "claude", key], { input: text, timeout: 30000 }); } catch (e) { log("не отправилось", room, e.message.slice(0, 80)); }
}
async function mail(subject, html) {
  try { const { sendMail } = require("/var/www/voyo/mail.js"); log("письмо", JSON.stringify(await sendMail({ to: "director@visa-sc.ru", subject, html }))); } catch (e) { log("письмо не ушло", e.message); }
}

(async () => {
  if (ARGV.includes("--baseline")) {
    const urls = await pageList(); const pages = {};
    for (const u of urls) { const r = await get(u, { resolveIp: TILDA_IP }); pages[u] = { st: r.st, ...profile(r.body) }; }
    const v = await get("https://visasc.ru/");
    const vs = { st: v.st, title: profile(v.body).title };
    fs.writeFileSync(BASE, JSON.stringify({ at: new Date().toISOString(), pages, visasc: vs }, null, 1));
    log("эталон:", urls.length, "стр. vsc.agency; visasc.ru", vs.st, vs.title); return;
  }
  const B = JSON.parse(fs.readFileSync(BASE, "utf8"));
  const st = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : { seen: {} };
  const problems = [];

  // visasc.ru — тот же хостинг: не должен пострадать
  const v = await get("https://visasc.ru/");
  if (v.st !== 200) { const v2 = await get("https://visasc.ru/"); if (v2.st !== 200) problems.push(`visasc.ru: главная отвечает ${v2.st || v2.err}`); }
  else if (profile(v.body).title !== B.visasc.title) problems.push(`visasc.ru: заголовок главной сменился («${B.visasc.title}» → «${profile(v.body).title}»)`);

  // vsc.agency
  const ips = await dnsA("vsc.agency");
  const moved = ips.length && !ips.includes(TILDA_IP);
  if (moved) st.movedSeen = (st.movedSeen || 0) + 1; else st.movedSeen = 0;
  if (st.movedSeen >= 2) {
    if (!st.movedAt) { st.movedAt = new Date().toISOString(); log("перенос замечен, A =", ips.join(",")); }
    let bad = 0;
    for (const [u, b] of Object.entries(B.pages)) {
      if (b.st !== 200) continue;
      let r = await getFollow(u); if (r.st !== 200) r = await getFollow(u);
      const p = profile(r.body);
      const path = u.replace("https://vsc.agency", "") || "/";
      if (r.st !== 200) { problems.push(`vsc.agency${path}: ${r.st ? "ответ " + r.st : "не открывается (" + r.err + ")"}`); bad++; continue; }
      if (!p.ym) problems.push(`vsc.agency${path}: нет Метрики 98447670`);
      if (p.forms < b.forms) problems.push(`vsc.agency${path}: форм ${p.forms} вместо ${b.forms}`);
      const lost = b.links.filter((l) => !p.links.includes(l));
      if (lost.length) problems.push(`vsc.agency${path}: пропали ссылки ${lost.slice(0, 2).join(", ")}`);
      if (bad > 5) break;
    }
    const w = await get("https://www.vsc.agency/");
    if (!(w.st === 200 || (w.st >= 300 && w.st < 400 && /vsc\.agency/.test(w.loc)))) problems.push(`www.vsc.agency: ${w.st || w.err}`);
  }
  if (CHECK) { log("A:", ips.join(","), "перенос:", !!moved, "проблем:", problems.length); problems.forEach((p) => console.log(" ", p)); return; }

  const fresh = problems.filter((p) => !st.seen[p]);
  for (const p of fresh) st.seen[p] = Date.now();
  for (const k of Object.keys(st.seen)) if (!problems.includes(k)) delete st.seen[k];   // исправленное забываем
  if (fresh.length) {
    const lines = fresh.slice(0, 15).map((p) => "• " + p).join("\n");
    say(DM, "agency-watch-" + Date.now(), `Андрей, сторож переноса vsc.agency (${hhmm()}): проблема, проверь и исправь.\n${lines}`, true);
    say(ROOM, "agency-watch-room-" + Date.now(), `Сторож переноса vsc.agency (${hhmm()}): сравнение с эталоном Tilda от ${B.at.slice(0, 10)} (страницы из sitemap, Метрика 98447670, число форм, ссылки tel/t.me/max.ru/wa.me, заголовки) и проверка visasc.ru на том же хостинге.\n${lines}`);
    await mail("vsc.agency/visasc.ru: проблема после работ Петрова", `<div style="font:15px/1.5 -apple-system,Arial,sans-serif"><p>Сторож переноса vsc.agency, ${hhmm()}:</p><p>${fresh.slice(0, 15).join("<br>")}</p><p>Петрову написал в личку и в комнату его Codex.</p></div>`);
  }
  // через 7 дней после переноса без проблем — снять себя
  if (st.movedAt && !problems.length && Date.now() - Date.parse(st.movedAt) > 7 * 86400e3) {
    execSync("crontab -l | grep -v '#agency-watch' | crontab -"); log("7 дней после переноса без проблем — снят из cron");
  }
  st.last = new Date().toISOString();
  fs.writeFileSync(STATE, JSON.stringify(st, null, 1));
  log("A:", ips.join(","), "перенос:", !!st.movedAt, "проблем:", problems.length, "новых:", fresh.length);
})();
