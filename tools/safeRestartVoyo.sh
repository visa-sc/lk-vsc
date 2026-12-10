#!/bin/sh
# Безопасный перезапуск pm2 «voyo» (01.12.2026). Ночью 30.11 робот «Помощники» перезапустил voyo и проверил
# через 10 с, а voyo поднимается ~20 с: письма «502» и «не выполнено» при живом сайте. Теперь только так:
#   1) ждём (до 30 мин), пока нет выдачи eSIM (fulfilling), активных переводов и поиска радара /vsc;
#   2) pm2 restart voyo;
#   3) ждём (до 3 мин), пока voyo реально отвечает: manager-login = 400 и https://voyotravel.ru/ = 200.
# Код 0 — перезапущен и отвечает; 1 — не дождались безопасного окна (перезапуска не было); 2 — не поднялся.
#   sh /var/www/voyo/tools/safeRestartVoyo.sh
cd /var/www/voyo || exit 1
busy() {
  node -e '
const fs = require("fs"); const rd = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (_) { return null; } };
const arr = (o) => Array.isArray(o) ? o : (o && typeof o === "object" ? Object.values(o) : []);
const why = [];
const es = arr(rd(".esim/orders.json")).filter((x) => x && x.status === "fulfilling").length; if (es) why.push("eSIM в выдаче: " + es);
const tr = ((rd("/var/www/translate-engine/.translate/orders.json") || {}).orders || []).filter((x) => x && (/^(new|queued|translating|checking|revising|processing)$/.test(x.status) || x.correctStatus === "processing")).length; if (tr) why.push("переводы в работе: " + tr); // 10.12.2026: файл — объект {orders: [...]}, раньше счётчик всегда был 0
const rad = rd(".vscRadar.json"); if (rad && rad.ai && rad.ai.running) why.push("идёт поиск радара /vsc");
console.log(why.join("; "));'
}
i=0
while :; do
  b=$(busy)
  [ -z "$b" ] && break
  i=$((i+1))
  if [ $i -gt 30 ]; then echo "30 мин не было безопасного окна ($b) — перезапуск НЕ делал"; exit 1; fi
  echo "жду: $b"; sleep 60
done
pm2 restart voyo --update-env >/dev/null || { echo "pm2 restart не сработал"; exit 2; }
echo "voyo перезапущен, жду, пока поднимется"
t=0
while [ $t -lt 180 ]; do
  sleep 5; t=$((t+5))
  a=$(curl -s -o /dev/null -m 5 -w "%{http_code}" -X POST -H "Content-Type: application/json" -d '{}' http://127.0.0.1:3000/admin/api/manager-login)
  s=$(curl -s -o /dev/null -m 10 -w "%{http_code}" https://voyotravel.ru/)
  if [ "$a" = "400" ] && [ "$s" = "200" ]; then echo "voyo отвечает через $t с"; exit 0; fi
done
echo "voyo не ответил за 3 мин (manager-login $a, сайт $s)"; exit 2
