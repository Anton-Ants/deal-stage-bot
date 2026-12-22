#!/bin/sh
# Builds the image and runs it with the real compose file against fake services.
set -eu
cd "$(dirname "$0")/../.."
NET=deal-stage-bot-smoke
SMOKE_CERTS=$(mktemp -d)
export SMOKE_CERTS
compose() { docker compose -p "$NET" -f deploy/compose.yml -f tests/smoke/override.yml "$@"; }
cleanup() {
  compose down -v >/dev/null 2>&1 || true
  docker rm -f "$NET-services" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$SMOKE_CERTS"
}
trap cleanup EXIT

openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=smoke \
  -addext "subjectAltName=DNS:api.telegram.org,DNS:ai.api.cloud.yandex.net,DNS:portal.invalid" \
  -keyout "$SMOKE_CERTS/key.pem" -out "$SMOKE_CERTS/cert.pem" 2>/dev/null
chmod 755 "$SMOKE_CERTS"
chmod 644 "$SMOKE_CERTS"/*.pem

docker build -q -t deal-stage-bot:latest .
docker network create "$NET" >/dev/null
docker run -d --name "$NET-services" --network "$NET" \
  --network-alias egress-fake --network-alias ai.api.cloud.yandex.net --network-alias portal.invalid \
  -v "$PWD:/app:ro" -v "$SMOKE_CERTS:/certs:ro" -w /app node:24-alpine node tests/smoke/services.ts >/dev/null
compose up -d 2>/dev/null

i=0
# The plan, then the fake user presses «Перевести» and the bot moves the deal on the fake portal.
until docker logs "$NET-services" 2>&1 | grep -q '^SENT Перевёл 1 из 1'; do
  i=$((i + 1))
  if [ "$i" -gt 60 ]; then
    docker logs "$NET-services"
    compose logs
    echo "SMOKE FAILED"
    exit 1
  fi
  sleep 1
done
printf '%s\n' '## Все ФИО из списков' '- 01.02: Зорин Глеб; Белов Иван' |
  compose exec -T bot node src/import-people.ts -
# The report is read next to the running bot, from the read-only image.
docker logs "$NET-services" 2>&1 | grep -q '^SENT Переведу 1, вопросов: 0'
compose exec -T bot node src/report.ts 7 | grep '^Сообщений: 1, из них таблиц 0. Людей: 1$'
compose exec -T bot node src/report.ts 7 | grep '^Переведено: 1 (авто 0) · возвращено: 0 · не удалось: 0$'
compose exec -T bot node src/moves.ts | grep "'button'" | grep "'moved'"
compose logs --no-log-prefix
docker stats --no-stream --format 'memory {{.MemUsage}}' "$(compose ps -q bot)"
compose exec -T bot sh -c 'id -u; touch /app/x 2>&1 || true'
compose stop 2>/dev/null
compose logs --no-log-prefix | tail -1
echo "SMOKE OK"
