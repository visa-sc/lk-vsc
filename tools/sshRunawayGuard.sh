#!/bin/bash
# Сторож зависших команд, пришедших по SSH (10.12.2026). Поиск grep с тяжёлым шаблоном по огромным страницам сайта,
# запущенный Claude по ssh, после остановки на Маке продолжил работать на сервере и 20 минут занимал оба ядра —
# портал Кати (чат, зарплаты) перестал отвечать. Теперь: процесс, у которого среди предков есть «sshd: …@notty»
# (команда, пришедшая по ssh без терминала), работает дольше 10 минут и ест больше 40% процессора, — останавливается.
# Не трогает: cron, pm2 и службы (у них предок не sshd), процессы, отвязанные через nohup/setsid (предок — init),
# интерактивные сессии (pts). Писем нет, только журнал /var/log/ssh-runaway-guard.log.
#   cron: * * * * * /var/www/voyo/tools/sshRunawayGuard.sh   #ssh-runaway-guard
LOG=/var/log/ssh-runaway-guard.log
ps -eo pid=,etimes=,pcpu=,args= | while read -r pid et cpu args; do
  [ "${et:-0}" -gt "${MAXSEC:-600}" ] || continue
  awk -v c="$cpu" 'BEGIN{exit !(c>40)}' || continue
  p=$pid; hit=0
  for i in 1 2 3 4 5 6 7 8; do
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
    [ -z "$p" ] || [ "$p" -le 1 ] && break
    a=$(ps -o args= -p "$p" 2>/dev/null)
    case "$a" in "sshd: "*"@notty"*) hit=1; break;; "sshd: "*"@pts"*|*cron*|*PM2*|*pm2*|*systemd*) break;; esac
  done
  [ $hit = 1 ] || continue
  kill "$pid" 2>/dev/null && echo "$(date -Is) остановлен pid $pid (${et}s, ${cpu}% ЦП): ${args:0:160}" >> $LOG
done
