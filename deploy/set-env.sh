#!/usr/bin/env bash
# Asks for the settings and writes bot.env next to this script. Secrets are not shown and not kept in history.
set -euo pipefail
cd "$(dirname "$0")"
umask 077

ask() { # name, hint
  local value
  read -r -p "$1 ($2): " value
  printf '%s=%s\n' "$1" "$value" >>bot.env.new
}
ask_hidden() {
  local value
  read -r -s -p "$1 ($2, ввод не виден): " value
  echo
  printf '%s=%s\n' "$1" "$value" >>bot.env.new
}

rm -f bot.env.new
trap 'rm -f bot.env.new' EXIT
ask_hidden TELEGRAM_BOT_TOKEN "токен от BotFather"
ask_hidden BITRIX_WEBHOOK_URL "адрес вебхука целиком"
ask_hidden YC_API_KEY "ключ Yandex Cloud"
ask YC_FOLDER_ID "каталог Yandex Cloud"
ask ALLOWED_USER_IDS "Telegram ID через запятую"
# The owner's switch of the moves keeps its value; in a new file it is off.
moves=$(grep -s '^MOVES_ENABLED=' bot.env || echo 'MOVES_ENABLED=false')
# The owner's id is asked only for a new file, and may be empty; an existing value is kept.
if owner=$(grep -s '^OWNER_USER_ID=' bot.env); then
  printf '%s\n' "$owner" >>bot.env.new
else
  ask OWNER_USER_ID "Telegram ID владельца для сообщений о сбоях, можно пусто"
fi
printf 'TELEGRAM_PROXY_URL=socks5://egress-prod:1080\n%s\n' "$moves" >>bot.env.new
mv bot.env.new bot.env
echo "Готово: bot.env записан."
