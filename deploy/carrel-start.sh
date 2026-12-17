#!/bin/sh
# carrel-deployd runs this from the release directory on every deploy and
# rollback. It starts the image in VERSION in the idle slot of the Compose
# stack in /opt/meet, points web (Caddy) at it once it is healthy, reports
# ready, stops the old slot, updates summary, then follows the logs. Until the
# switch the old slot serves, so a version that does not start changes nothing.
# Old and new run together for up to a minute: a migration must keep the
# version before it working.
# The unit needs Type=notify and NotifyAccess=all (see README, Deploy).
set -eu

version=$(cat VERSION)
stack=${MEET_STACK:-/opt/meet}
# The release carries the stack's compose.yaml, so the repo is its source.
# An older release (a rollback) has none and keeps the one in place.
if [ -f compose.yaml ]; then
  cp compose.yaml "$stack/compose.yaml.new"
  mv "$stack/compose.yaml.new" "$stack/compose.yaml"
fi
cd "$stack"

tmp=$(mktemp .env.XXXXXX)
sed "s/^MEET_VERSION=.*/MEET_VERSION=$version/" .env >"$tmp"
mv "$tmp" .env

# The config Caddy runs names the live slot. Its upstream list does not: a
# slot that still finishes requests of the deploy before is on it too.
# No answer: web is still meet without slots (the first deploy with them, or
# after a rollback past it).
live=$(docker compose exec -T web wget -qO- http://127.0.0.1:2019/config/ 2>/dev/null |
  grep -o '"dial":"app-[a-z]*' | grep -o 'app-[a-z]*' | head -n 1) || true
case $live in
  app-blue) next=app-green ;;
  *) next=app-blue ;;
esac

docker compose pull --quiet migrate "$next"
docker compose up -d --wait postgres
docker compose run --rm -T --no-deps migrate
# When the deploy before was under a minute ago, this slot may still finish
# its requests: wait for that, then start it new.
docker compose rm -sf "$next" || true
docker compose up -d --wait --no-deps --force-recreate "$next"

# Starts web the first time. Later it changes nothing, unless the release
# changed web itself: then the port closes for about a second.
docker compose up -d --no-deps web
# The Caddyfile comes from this release's compose.yaml: Compose does not
# renew the copy in a running container.
caddyfile() {
  sed -n '/^    content: |$/,/^[a-z]/{/^      /{s/^      //;s/[$][$]/$/g;p;};}' compose.yaml
}
i=0
until caddyfile | docker compose exec -T -e SLOT="$next" web caddy reload --config - --adapter caddyfile; do
  i=$((i + 1))
  [ "$i" -lt 20 ] || exit 1
  sleep 0.5
done
systemd-notify --ready

# Stops the old slot, which finishes its open requests first (60 s at most).
for slot in app-blue app-green; do
  [ "$slot" = "$next" ] || docker compose rm -sf "$slot" || true
done

# summary joins every running meeting as a hidden participant, so a restart
# drops it from all of them and loses a few seconds of the running summary.
# Compose would recreate it on every deploy (the tag in its image name changes
# each release), so it restarts only when the image content changed, and then
# only while no meeting is running.
# Every build gets a new image index digest (it carries a build attestation),
# so the digest is no use here. The layers and the config are the content:
# they stay the same when summary/ did not change.
image_content() {
  out=$(docker image inspect --format '{{json .RootFS.Layers}} {{json .Config}}' "$1") || return 1
  printf '%s\n' "$out" | sha256sum
}

# How many LiveKit rooms are open, counted by the running summary container:
# it has the LiveKit env and SDK, so the script holds no credentials. Every
# room counts. Prints nothing and fails when the count cannot be read.
open_rooms() {
  out=$(timeout 30 docker exec "$1" node -e '
const { RoomServiceClient } = require("livekit-server-sdk")
new RoomServiceClient(process.env.LIVEKIT_URL.replace(/^ws/, "http"), process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET)
  .listRooms()
  .then((rooms) => console.log(rooms.length), (e) => { console.error(e.message); process.exit(1) })
') || return 1
  case $out in '' | *[!0-9]*) return 1 ;; esac
  echo "$out"
}

# A running summary is restarted only when its image changed and no room is
# open (or the check failed): whether it loses data on SIGTERM is not known,
# so it must not restart mid-meeting. It then keeps running the old image,
# and the next deploy tries again.
update_summary() {
  # set -e is off inside a function called with ||, so stop on each step.
  docker compose pull --quiet summary || return 1
  ref=$(docker compose config --images summary) || return 1
  [ -n "$ref" ] || return 1
  new=$(image_content "$ref") || return 1
  cid=$(docker compose ps --quiet summary)
  if [ -n "$cid" ] && [ "$(docker inspect --format '{{.State.Running}}' "$cid")" = true ]; then
    if old=$(image_content "$(docker inspect --format '{{.Image}}' "$cid")") && [ "$old" = "$new" ]; then
      echo "summary: image content unchanged, not restarting"
      return 0
    fi
    if ! rooms=$(open_rooms "$cid"); then
      echo "summary: could not check open rooms, restart deferred to the next deploy"
      return 0
    fi
    if [ "$rooms" -gt 0 ]; then
      echo "summary: $rooms rooms open, restart deferred to the next deploy"
      return 0
    fi
  fi
  echo "summary: starting the new image"
  docker compose up -d summary
}

# Runs after ready so a summary problem never fails or rolls back web.
update_summary || echo "summary: update failed, web is not affected" >&2

# Each deploy leaves its image behind; keep this one and the 2 newest others
# for a rollback.
docker images ghcr.io/nycu-winlab/meet --format '{{.Tag}}' |
  grep -vx -e "$version" -e main | tail -n +3 |
  while read -r tag; do
    docker rmi "ghcr.io/nycu-winlab/meet:$tag" >/dev/null 2>&1 || true
  done
docker image prune -f >/dev/null 2>&1 || true
exec docker compose logs -f --since 1s "$next"
