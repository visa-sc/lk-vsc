// Cloudflare Worker — замена двух ретрансляторов Deno Deploy (Deno закрывается в апреле 2027).
// Один воркер, два канала, канал определяется секретом в начале пути:
//   /<SECRET_AI>/...  → https://api.anthropic.com/...   (ANTHROPIC_BASE_URL в .env прода)
//   /<SECRET_TG>/...  → https://api.telegram.org/bot<X-Bot-Token>/...   (ESIM_TG_RELAY)
//   /<SECRET_TG>/hook/<секрет бота> → вебхук Телеграма пересылается на https://voyovoyo.ru/tg/esim/<секрет бота>
// Секреты те же, что в tools/deno-relay.ts и tools/deno-relay-telegram.ts, поэтому при переезде
// в .env меняется только домен.
//
// Адрес: свой домен relay.govoyo.ru (зона govoyo.ru в Cloudflare с 10.12.2026). Домены
// *.workers.dev и *.pages.dev с прода не открываются (блокировка в РФ на уровне TLS,
// проверено 08.08 и 10.12.2026), свой домен в Cloudflare — открывается.
//
// Почему не Deno-код как есть: в воркере нет Deno.serve, и тело запроса можно пересылать
// потоком. Длительность ответа у Workers не ограничена, пока клиент на связи (переводы идут
// стримом минутами). Ключ Anthropic и токен бота воркер не хранит и не логирует.

const SECRET_AI = "79d29c797f51f0f871a5c852e42a8151";
const SECRET_TG = "b7f1c0a94e2d4a6f8c3b5e7d9a1f2c48";
const HOOK_TARGET = "https://voyovoyo.ru/tg/esim/";
// 10.12.2026: Anthropic отвечает 403 «Request not allowed» на запросы воркера, вызванного через зону govoyo.ru
// (через workers.dev пропускает). Пробовали хоп сам на себя через workers.dev (522) и через отдельный воркер
// hello-world-snowy-dew-fc67 по service binding HOPSVC (тот же 403: зона наследуется). Поэтому Claude ходит
// через Deno (ANTHROPIC_BASE_URL), а этот воркер в бою обслуживает только Telegram. Код ниже = код в Cloudflare.
const HOP = "https://hidden-credit-4829.komizarenko.workers.dev";

function cleanHeaders(h, drop) {
  const out = new Headers(h);
  for (const k of ["host", "content-length", "cf-connecting-ip", "cf-ipcountry", "cf-ray", "cf-visitor", "x-forwarded-for", "x-forwarded-proto", "x-real-ip", ...(drop || [])]) out.delete(k);
  return out;
}

async function pass(target, req, drop) {
  const hasBody = !(req.method === "GET" || req.method === "HEAD");
  const upstream = await fetch(target, {
    method: req.method,
    headers: cleanHeaders(req.headers, drop),
    body: hasBody ? req.body : undefined,
    redirect: "manual",
  });
  const outHeaders = new Headers(upstream.headers);
  outHeaders.delete("content-encoding");
  outHeaders.delete("content-length");
  return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === "/" || p === "") return new Response("ok");

    if (p.startsWith("/" + SECRET_AI + "/")) {
      if (env && env.HOPSVC) return env.HOPSVC.fetch(new Request("https://hop" + p + url.search, req));
      return pass("https://api.anthropic.com" + p.slice(SECRET_AI.length + 1) + url.search, req);
    }

    if (p.startsWith("/" + SECRET_TG + "/")) {
      const rest = p.slice(SECRET_TG.length + 2);
      if (rest === "hook" || rest.startsWith("hook/")) {
        if (req.method !== "POST") return new Response("method", { status: 405 });
        const botSecret = rest.slice(5).replace(/[^A-Za-z0-9_-]/g, "");
        if (!botSecret) return new Response("no secret", { status: 400 });
        const headers = new Headers({ "Content-Type": "application/json" });
        const tgSecret = req.headers.get("x-telegram-bot-api-secret-token");
        if (tgSecret) headers.set("X-Telegram-Bot-Api-Secret-Token", tgSecret);
        try {
          const r = await fetch(HOOK_TARGET + botSecret, { method: "POST", headers, body: await req.text() });
          return new Response("ok", { status: r.ok ? 200 : 500 });
        } catch (_e) {
          return new Response("upstream down", { status: 500 });
        }
      }
      const token = req.headers.get("x-bot-token") || "";
      if (!/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) return new Response("no token", { status: 400 });
      const method = rest.replace(/[^A-Za-z0-9_]/g, "");
      return pass("https://api.telegram.org/bot" + token + "/" + method + url.search, req, ["x-bot-token"]);
    }

    return new Response("forbidden", { status: 403 });
  },
};
