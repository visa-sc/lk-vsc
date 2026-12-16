#!/bin/bash
# ─────────────────────────────────────────────────────────────────────────────
# Сторож прод-сервера VOYO. Живёт в cron (каждые 2 минуты), ВНЕ pm2 — поэтому
# работает даже когда приложение лежит. Появился после аварии 10.09.2026:
# битый esim.js (забытый импорт) уронил весь сайт на час, и никто не узнал.
#
# Что делает:
#   • сайт отвечает → раз в час обновляет снимок «заведомо рабочей» версии;
#   • не отвечает → ждёт до минуты (запуск после деплоя ~25 с — это не сбой);
#   • не отвечает 2 проверки подряд → перезапускает приложение;
#   • не помогло → откатывает код из снимка, но ТОЛЬКО если код менялся после
#     последнего удачного ответа (новая версия ни разу не запустилась);
#   • пока идёт выдача eSIM, не перезапускает и не откатывает (до 10 минут);
#   • в любом случае шлёт письмо на director@ (не чаще раза в 30 минут).
#
# 16.12.2026 переделан: проверял через 12 с после перезапуска, два деплоя eSIM
# подряд принял за падение и откатил рабочий код eSIM; перед откатом копировал
# всё приложение с данными (5,6 ГБ) на почти полный диск.
#
# Пути можно подменить переменными GUARD_* — так сторож проверяется в песочнице.
# ─────────────────────────────────────────────────────────────────────────────
APP=${GUARD_APP:-/var/www/voyo}
GOOD=${GUARD_GOOD:-/var/backups/voyo-good}
BACKUPS=${GUARD_BACKUPS:-/var/backups}
STATE=${GUARD_STATE:-/var/lib/voyo-guard}
LOG=${GUARD_LOG:-/var/log/voyo-guard.log}
URL=${GUARD_URL:-http://127.0.0.1:3000/}
ALERT=${GUARD_ALERT:-/root/voyo-alert.js}
ERRLOG=${GUARD_ERRLOG:-$HOME/.pm2/logs/voyo-error.log}
ORDERS=$APP/.esim/orders.json
# что считается кодом: снимок, откат и копия до отката — только эти файлы
CODE=(--include='*.js' --include='package.json' --include='public/' --include='public/*.html' --include='public/*.js' --exclude='*')

mkdir -p "$GOOD" "$STATE"
log() { echo "$(date '+%F %T') $*" >> "$LOG"; }

# антиспам: письмо не чаще раза в 30 минут
notify() {
  local subj="$1" body="$2" now last
  now=$(date +%s); last=$(cat "$STATE/last_mail" 2>/dev/null || echo 0)
  if [ $((now - last)) -ge 1800 ]; then
    echo "$now" > "$STATE/last_mail"
    /usr/bin/node "$ALERT" "$subj" "$body" >> "$LOG" 2>&1
  else
    log "письмо придержано (антиспам): $subj"
  fi
}

health() { curl -s -o /dev/null -m 10 -w '%{http_code}' "$URL" 2>/dev/null; }

# Ждёт ответа 200 до $1 секунд.
wait_up() {
  local end=$((SECONDS + $1)) c
  c=$(health)
  while [ "$c" != "200" ] && [ $SECONDS -lt $end ]; do sleep 3; c=$(health); done
  echo "$c"
}

# Сколько eSIM выдаётся прямо сейчас. Выдача идёт в памяти процесса: перезапуск
# посреди неё оставляет клиента без eSIM, а повтор — вторая покупка у поставщика.
# Учитываем, только если заказы менялись за последние 15 минут (старый зависший
# заказ не должен вечно блокировать сторожа — о нём пишет сторож eSIM).
esim_busy() {
  /usr/bin/node -e '
    const fs = require("fs"), f = process.argv[1];
    let n = 0;
    try {
      if (Date.now() - fs.statSync(f).mtimeMs < 15 * 60e3)
        n = JSON.parse(fs.readFileSync(f, "utf8")).filter((o) => o && o.status === "fulfilling").length;
    } catch (e) {}
    console.log(n);' "$ORDERS" 2>/dev/null || echo 0
}

# 0 — можно перезапускать; 1 — идёт выдача eSIM, отложить. Не дольше 10 минут:
# выдача, висящая дольше, уже зависла, и перезапуск ей не навредит.
esim_hold() {
  local n now since
  n=$(esim_busy); now=$(date +%s)
  if [ "${n:-0}" -gt 0 ]; then
    [ -f "$STATE/esim_hold" ] || echo "$now" > "$STATE/esim_hold"
    since=$(cat "$STATE/esim_hold")
    if [ $((now - since)) -lt 600 ]; then
      log "идёт выдача eSIM ($n шт.) — перезапуск откладываю, чтобы её не оборвать"
      return 1
    fi
    log "выдача eSIM висит дольше 10 минут ($n шт.) — перезапускаю"
  fi
  rm -f "$STATE/esim_hold"
  return 0
}

# один экземпляр за раз: с ожиданиями прогон бывает дольше 2 минут
exec 9>"$STATE/lock"
flock -n 9 || exit 0

HTTP=$(health)
if [ "$HTTP" != "200" ]; then
  HTTP=$(wait_up 60)
  [ "$HTTP" = "200" ] && log "ответил после ожидания запуска (деплой/перезапуск) — сбоем не считаю"
fi

# ── Сайт жив ────────────────────────────────────────────────────────────────
if [ "$HTTP" = "200" ]; then
  rm -f "$STATE/fails" "$STATE/esim_hold"
  date +%s > "$STATE/last_ok"
  # с этого места лога ошибок в письмо пойдут только новые ошибки
  stat -c %s "$ERRLOG" > "$STATE/errlog_size" 2>/dev/null
  # снимок рабочей версии — раз в час и только если процесс живёт > 10 минут
  UP=$(pm2 jlist 2>/dev/null | /usr/bin/node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const v=JSON.parse(d).find(p=>p.name==="voyo");console.log(Math.floor((Date.now()-v.pm2_env.pm_uptime)/1000))}catch(e){console.log(0)}})')
  SNAP_AT=$(cat "$STATE/snap_at" 2>/dev/null || echo 0)
  NOW=$(date +%s)
  if [ "${UP:-0}" -gt 600 ] && [ $((NOW - SNAP_AT)) -ge 3600 ]; then
    rsync -a --checksum --delete "${CODE[@]}" "$APP/" "$GOOD/" 2>>"$LOG" && echo "$NOW" > "$STATE/snap_at" && log "снимок рабочей версии обновлён (uptime ${UP}s)"
  fi
  exit 0
fi

# ── Сайт не отвечает ────────────────────────────────────────────────────────
FAILS=$(cat "$STATE/fails" 2>/dev/null || echo 0)
FAILS=$((FAILS + 1))
echo "$FAILS" > "$STATE/fails"
log "проверка не прошла (код $HTTP), подряд: $FAILS"
[ "$FAILS" -lt 2 ] && exit 0   # одиночный сбой — ждём следующую проверку

esim_hold || exit 0

RESTARTS=$(pm2 jlist 2>/dev/null | /usr/bin/node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const v=JSON.parse(d).find(p=>p.name==="voyo");console.log(v.pm2_env.restart_time)}catch(e){console.log("?")}})')
# ошибки только после последнего удачного ответа (раньше в письмо шли старые,
# не относящиеся к делу строки вроде «File too large»)
OFF=$(cat "$STATE/errlog_size" 2>/dev/null || echo 0)
SZ=$(stat -c %s "$ERRLOG" 2>/dev/null || echo 0)
[ "$SZ" -lt "$OFF" ] && OFF=0   # лог ротировался
LASTERR=$(tail -c +$((OFF + 1)) "$ERRLOG" 2>/dev/null | grep -E 'Error|error:' | tail -3 | cut -c1-300)
[ -n "$LASTERR" ] || LASTERR="(новых ошибок в логе нет)"

# Попытка 1 — обычный перезапуск
log "перезапускаю voyo"
BEFORE=$HTTP
pm2 restart voyo --silent >> "$LOG" 2>&1
HTTP=$(wait_up 90)
if [ "$HTTP" = "200" ]; then
  rm -f "$STATE/fails"
  log "перезапуск помог"
  notify "Сайт падал, но поднялся сам" \
"Сайт voyotravel.ru не отвечал (код $BEFORE до перезапуска), сторож перезапустил приложение — сейчас работает.

Перезапусков у процесса накопилось: $RESTARTS

Ошибки в логе с последнего удачного ответа:
$LASTERR

Проверить: https://voyotravel.ru/vsc"
  exit 0
fi

# Попытка 2 — откат кода к последнему рабочему снимку. Только если код менялся
# после последнего удачного ответа сайта: значит, новая версия ни разу не
# запустилась (как 10.09). Если сайт уже работал на этом коде, дело не в коде —
# откат лишь сотрёт свежие правки (16.12 так откатился рабочий код eSIM).
LAST_OK=$(cat "$STATE/last_ok" 2>/dev/null || echo 0)
NEWEST=$(find "$APP" -maxdepth 1 \( -name '*.js' -o -name package.json \) -printf '%T@\n' 2>/dev/null | sort -n | tail -1 | cut -d. -f1)
WHY=""
if [ ! -f "$GOOD/server.js" ]; then
  WHY="снимка рабочей версии нет"
elif [ "${NEWEST:-0}" -le "$LAST_OK" ]; then
  WHY="код не менялся с последнего удачного ответа — дело не в коде, откат не нужен"
fi

if [ -z "$WHY" ]; then
  esim_hold || exit 0
  BROKEN="$BACKUPS/voyo-broken-$(date +%F-%H%M)"
  log "перезапуск не помог, откатываю код из снимка; текущий код сохраняю в $BROKEN"
  rsync -a "${CODE[@]}" "$APP/" "$BROKEN/" >> "$LOG" 2>&1
  CHANGED=$(rsync -a --checksum --itemize-changes "${CODE[@]}" "$GOOD/" "$APP/" 2>>"$LOG" | grep -E '^>f' | awk '{print $2}' | tr '\n' ' ')
  log "откачены файлы: ${CHANGED:-нет}"
  pm2 restart voyo --silent >> "$LOG" 2>&1
  HTTP=$(wait_up 90)
  if [ "$HTTP" = "200" ]; then
    rm -f "$STATE/fails"
    log "ОТКАТ ПОМОГ — сайт поднят на предыдущей рабочей версии"
    notify "ВАЖНО: сайт восстановлен откатом кода" \
"Сайт voyotravel.ru лежал: свежая версия кода не запустилась, перезапуск не помог. Сторож откатил код к последней рабочей версии — сайт работает.

Откачены файлы: ${CHANGED:-нет}
Их нужно починить и выложить заново. Версия до отката: $BROKEN

Ошибки в логе с последнего удачного ответа:
$LASTERR

Проверить: https://voyotravel.ru/vsc"
    exit 0
  fi
  WHY="откат кода тоже не помог (откачены: ${CHANGED:-нет}; версия до отката: $BROKEN)"
fi

# Ничего не помогло
log "НЕ ПОДНЯЛСЯ (код $HTTP): $WHY — нужна ручная помощь"
notify "СРОЧНО: сайт лежит, автоматика не справилась" \
"Сайт voyotravel.ru не отвечает (код $HTTP). Перезапуск не помог; $WHY.

Перезапусков у процесса: $RESTARTS

Ошибки в логе с последнего удачного ответа:
$LASTERR

Нужна ручная проверка сервера."
exit 1
