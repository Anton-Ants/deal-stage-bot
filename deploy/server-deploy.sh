#!/bin/sh
# The deploy script of the server. The owner installs it once, as the user that runs the bot:
#   install -m 755 deploy/server-deploy.sh ~/bin/deal-stage-bot-deploy
# It is NOT updated from the repository: a change here means installing it again by hand.
# The deploy key of GitHub can run only this script (`command=` in authorized_keys). It gets the version
# (the commit) as its command and the gzipped image on stdin.
# It loads only an image named deal-stage-bot:<version>, keeps a copy of the database, starts the new
# version and goes back to the old one when the new one does not start.
set -eu
DIR="$HOME/deal-stage-bot"
MAX_BYTES=800000000
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }

sha=$(printf '%s' "${SSH_ORIGINAL_COMMAND:-}" | tr -cd '0-9a-f')
[ "${#sha}" -eq 40 ] || { log "bad version"; exit 2; }
image="deal-stage-bot:$sha"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cd "$DIR"
exec 9>"$DIR/.deploy.lock"
flock -n 9 || { log "another deploy is running"; exit 3; }

log "receiving $image"
head -c "$MAX_BYTES" | gunzip > "$work/image.tar"

# The tar may name only this one image, nothing of other apps on the server.
python3 - "$work/image.tar" "$image" <<'PY'
import json, sys, tarfile
path, want = sys.argv[1], sys.argv[2]
with tarfile.open(path) as t:
    names = t.getnames()
    manifest = json.load(t.extractfile("manifest.json"))
    tags = [tag for m in manifest for tag in (m.get("RepoTags") or [])]
    repos = json.load(t.extractfile("repositories")) if "repositories" in names else {}
    index = json.load(t.extractfile("index.json")) if "index.json" in names else {}
refs = [m.get("annotations", {}).get("io.containerd.image.name", "") for m in index.get("manifests", [])]
refs = [r for r in refs if r]
ok = (
    len(manifest) == 1
    and tags == [want]
    and set(repos) <= {"deal-stage-bot"}
    and all(r.endswith("/deal-stage-bot:" + want.split(":")[1]) or r == want for r in refs)
)
if not ok:
    print("the image names something else:", tags, list(repos), refs)
    sys.exit(1)
PY
docker load -i "$work/image.tar" >/dev/null
log "loaded"

# A copy of the database, the last 10 are kept. The bot is stopped so the copy is whole.
mkdir -p "$DIR/backups"
old=$(docker image inspect -f '{{.Id}}' deal-stage-bot:latest 2>/dev/null || true)
docker compose stop -t 20 >/dev/null 2>&1 || true
if [ -n "$old" ]; then
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  docker run --rm --entrypoint sh -v deal-stage-bot_data:/data:ro -v "$DIR/backups:/b" \
    deal-stage-bot:latest -c "mkdir /b/$stamp && cp -a /data/. /b/$stamp/" || log "backup failed"
  ls -1d "$DIR"/backups/*/ 2>/dev/null | sort | head -n -10 | xargs -r rm -rf
  docker tag deal-stage-bot:latest deal-stage-bot:previous
fi

started() {
  since=$(date -u +%FT%TZ)
  docker compose up -d --force-recreate >/dev/null 2>&1
  i=0
  while [ "$i" -lt 40 ]; do
    if docker compose logs --since "$since" 2>/dev/null | grep -q '"event":"started"'; then return 0; fi
    i=$((i + 1))
    sleep 1
  done
  return 1
}

docker tag "$image" deal-stage-bot:latest
if started; then
  log "started $sha"
  docker images --format '{{.Repository}}:{{.Tag}}' deal-stage-bot | grep -E ':[0-9a-f]{40}$' |
    grep -v ":$sha\$" | xargs -r docker rmi >/dev/null 2>&1 || true
  exit 0
fi
log "did not start, the old version goes back"
docker compose logs --tail 30 2>/dev/null || true
if [ -n "$old" ]; then
  docker tag deal-stage-bot:previous deal-stage-bot:latest
  started && log "the old version runs" || log "the old version did not start either"
fi
exit 1
