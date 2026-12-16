// ─────────────────────────────────────────────────────────────────────────
// Яндекс.Директ «только чтение» для сайтов Петрова и его Codex (16.12.2026,
// решение Андрея: любые правки в Директе Codex Петрова запрещены).
//
// Слушает только 127.0.0.1:3017, повторяет адреса API: POST /json/v5/<сервис>.
// Пропускает: reports целиком, changes (check*), остальные сервисы — только
// {"method":"get"}. Всё остальное — 403 в формате ошибки Директа.
// Ключ Директа подставляет сам из /var/www/voyo/.env (читает только root),
// у сайтов ключа больше нет: SPBCOPY_DIRECT_PROXY=http://127.0.0.1:3017.
//
// pm2 (root): pm2 start tools/directRoProxy.js --name direct-ro
// Журнал: /var/log/direct-ro-proxy.log — время, сервис, метод, ответ (без тел).
// ─────────────────────────────────────────────────────────────────────────
"use strict";
const http = require("http");
const https = require("https");
const fs = require("fs");

const PORT = Number(process.env.DIRECT_RO_PORT || 3017);
const ENV_FILE = "/var/www/voyo/.env";
const LOG = "/var/log/direct-ro-proxy.log";
const PASS_HEADERS = ["processingmode", "returnmoneyinmicros", "skipreportheader", "skipcolumnheader", "skipreportsummary", "accept-language"];
const BACK_HEADERS = ["content-type", "retryin", "units", "requestid", "units-used-login"];
const READ_CHANGES = new Set(["check", "checkCampaigns", "checkDictionaries"]);

function creds() {   // читаем при каждом запросе: смена ключа в .env — без перезапуска
  const env = {};
  try {
    for (const line of fs.readFileSync(ENV_FILE, "utf8").split("\n")) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch (_) {}
  return { token: env.YANDEX_DIRECT_TOKEN || "", login: env.YANDEX_DIRECT_LOGIN || "" };
}
const log = (s) => { try { fs.appendFileSync(LOG, new Date().toISOString() + " " + s + "\n"); } catch (_) {} };
const deny = (res, code, why) => {
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ error: { error_code: 53, error_string: "Только чтение", error_detail: why, request_id: "direct-ro" } }));
};

http.createServer((req, res) => {
  const m = req.url.match(/^\/json\/v5\/([a-z]+)\/?$/i);
  if (req.method !== "POST" || !m) return deny(res, 404, "Нужен POST /json/v5/<сервис>");
  const svc = m[1].toLowerCase();
  const chunks = [];
  let size = 0;
  req.on("data", (c) => { size += c.length; if (size > 2e6) req.destroy(); else chunks.push(c); });
  req.on("end", () => {
    const raw = Buffer.concat(chunks);
    let body;
    try { body = JSON.parse(raw.toString("utf8") || "{}"); } catch (_) { return deny(res, 400, "Тело не JSON"); }
    const method = String(body.method || "");
    const ok = svc === "reports" || method === "get" || (svc === "changes" && READ_CHANGES.has(method));
    if (!ok) { log(`DENY ${svc} ${method}`); return deny(res, 403, `Правки запрещены: ${svc}.${method || "?"}. Доступно: reports, changes.check*, method "get"`); }
    const { token, login } = creds();
    if (!token) return deny(res, 503, "Нет ключа Директа на сервере");
    const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json; charset=utf-8", "Content-Length": raw.length };
    if (login) headers["Client-Login"] = login;
    for (const h of PASS_HEADERS) if (req.headers[h]) headers[h] = req.headers[h];
    const t0 = Date.now();
    const up = https.request({ method: "POST", hostname: "api.direct.yandex.com", path: "/json/v5/" + svc, headers, timeout: 120000 }, (r) => {
      const back = {};
      for (const h of BACK_HEADERS) if (r.headers[h]) back[h] = r.headers[h];
      res.writeHead(r.statusCode, back);
      r.pipe(res);
      r.on("end", () => log(`OK ${svc} ${method || (body.params && body.params.ReportType) || ""} ${r.statusCode} ${Date.now() - t0}ms`));
    });
    up.on("timeout", () => up.destroy(new Error("таймаут")));
    up.on("error", (e) => { log(`ERR ${svc} ${e.message}`); if (!res.headersSent) deny(res, 502, "Директ: " + e.message); else res.end(); });
    up.end(raw);
  });
}).listen(PORT, "127.0.0.1", () => log(`start :${PORT}`));
