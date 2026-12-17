#!/bin/sh
# carrel-deployd runs this from the release directory on every deploy and
# rollback. It points the Compose stack in /opt/meet at the image in
# VERSION, reports ready once web is healthy, updates summary, then follows
# the web logs.
# The unit needs Type=notify and NotifyAccess=all (see README, Deploy).
set -eu

version=$(cat VERSION)
# The release carries the stack's compose.yaml, so the repo is its source.
# An older release (a rollback) has none and keeps the one in place.
if [ -f compose.yaml ]; then
  cp compose.yaml /opt/meet/compose.yaml.new
  mv /opt/meet/compose.yaml.new /opt/meet/compose.yaml
fi
cd /opt/meet

tmp=$(mktemp .env.XXXXXX)
sed "s/^MEET_VERSION=.*/MEET_VERSION=$version/" .env >"$tmp"
mv "$tmp" .env

docker compose pull --quiet migrate web
docker compose up -d --wait web
systemd-notify --ready

# summary joins every running meeting as a hidden participant, so a restart
# drops it from all of them and loses a few seconds of the running summary.
# Compose would recreate it on every deploy (the tag in its image name changes
# each release), so it restarts only when the image content changed.
# Every build gets a new image index digest (it carries a build attestation),
# so the digest is no use here. The layers and the config are the content:
# they stay the same when summary/ did not change.
image_content() {
  out=$(docker image inspect --format '{{json .RootFS.Layers}} {{json .Config}}' "$1") || return 1
  printf '%s\n' "$out" | sha256sum
}

update_summary() {
  # set -e is off inside a function called with ||, so stop on each step.
  docker compose pull --quiet summary || return 1
  ref=$(docker compose config --images summary) || return 1
  [ -n "$ref" ] || return 1
  new=$(image_content "$ref") || return 1
  cid=$(docker compose ps --quiet summary)
  if [ -n "$cid" ] && [ "$(docker inspect --format '{{.State.Running}}' "$cid")" = true ] &&
    old=$(image_content "$(docker inspect --format '{{.Image}}' "$cid")") && [ "$old" = "$new" ]; then
    echo "summary: image content unchanged, not restarting"
    return 0
  fi
  echo "summary: starting the new image"
  docker compose up -d summary
}

# Runs after ready so a summary problem never fails or rolls back web.
update_summary || echo "summary: update failed, web is not affected" >&2

exec docker compose logs -f --since 1s web
