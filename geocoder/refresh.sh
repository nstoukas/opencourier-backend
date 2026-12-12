#!/usr/bin/env bash
#
# geocoder/refresh.sh: prepare or refresh the co-op's own address service (spec 0073, AC-4, AC-6).
#
#   geocoder/refresh.sh                     download the Greece extract, cut it, import, swap
#   geocoder/refresh.sh --source FILE.pbf   use a Greece extract already on disk (no download)
#
# What one run does, in order:
#   1. finds the box: GEOCODER_BBOX (west,south,east,north) when set (servers: the release env file),
#      else the dev instance's region polygon from the dev database, plus 0.1 degree on each side;
#   2. downloads Geofabrik's Greece extract and checks its md5 (or takes --source);
#   3. cuts the box out with osmium's `smart` strategy, keeping multipolygon and boundary relations
#      whole, so towns, neighbourhoods and postcode areas survive the cut, then adds the extract's
#      regions and regional units (admin_level 4 to 6) whole, so an answer carries its `state`;
#   4. stops the service and starts it on a NEW dated volume, which makes it import the cut;
#   5. waits for the import, then runs a smoke search (GEOCODER_SMOKE_QUERY must find a street with
#      a town);
#   6. on success keeps the new volume and the one before it, and removes older ones; on failure starts
#      the service on the previous volume again, removes the new one and exits non zero. Once the service
#      is stopped, any exit before the swap finishes (an error, Ctrl C, a kill) rolls back the same way.
#
# Search is down for the import's few minutes (the portal then shows "type it and place the pin").
#
# Settings (environment), all optional:
#   GEOCODER_BBOX            west,south,east,north; required where there is no dev database
#   GEOCODER_DATA_DIR        where the extract, the cut and the state files live (default geocoder/data);
#                            exported, so the Compose file mounts the same folder
#   GEOCODER_COMPOSE_FILE    the Compose file that runs the service (default docker-compose.geocoder.yml)
#   GEOCODER_SERVICE         its service name in that file (default geocoder)
#   GEOCODER_SMOKE_QUERY     the street the smoke search must find (default Κουμουνδούρου, in Volos)
#   GEOCODER_IMPORT_TIMEOUT  seconds to wait for the import (default 3600)
#   GEOCODER_HEARTBEAT_URL   pinged on success, and with /fail on failure (a Healthchecks.io check)
#   GEOCODER_DB_CONTAINER    the dev database container (default opencourier-database)
#
# State: GEOCODER_DATA_DIR/volume.current names the volume in use (devup.sh and the servers read it as
# GEOCODER_VOLUME), volume.previous the one kept for a roll back.

set -euo pipefail

BACKEND="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="${GEOCODER_DATA_DIR:-$BACKEND/geocoder/data}"
COMPOSE_FILE="${GEOCODER_COMPOSE_FILE:-$BACKEND/docker-compose.geocoder.yml}"
SERVICE="${GEOCODER_SERVICE:-geocoder}"
SMOKE_QUERY="${GEOCODER_SMOKE_QUERY:-Κουμουνδούρου}"
IMPORT_TIMEOUT="${GEOCODER_IMPORT_TIMEOUT:-3600}"
HEARTBEAT_URL="${GEOCODER_HEARTBEAT_URL:-}"
DB_CONTAINER="${GEOCODER_DB_CONTAINER:-opencourier-database}"

PBF_URL="https://download.geofabrik.de/europe/greece-latest.osm.pbf"
# Pinned by tag and digest, like the Nominatim image in the Compose file: osmium 1.19.0 (libosmium 2.23.1).
OSMIUM_IMAGE="iboates/osmium:1.19.0@sha256:b051860d7c60841f9cea53a7a2dc61340f042900f0632d5ab9aca78641e16089"
VOLUME_PREFIX="opencourier-geocoder-"

say() { printf 'geocoder: %s\n' "$*"; }
die() { printf 'geocoder: ERROR: %s\n' "$*" >&2; ping_heartbeat /fail; exit 1; }

# A failed ping never fails the refresh: the heartbeat only reports it.
ping_heartbeat() {
  [[ -n "$HEARTBEAT_URL" ]] || return 0
  curl -fsS -m 10 --retry 3 -o /dev/null "${HEARTBEAT_URL%/}${1:-}" || say "could not ping the heartbeat"
}

compose() { docker compose -f "$COMPOSE_FILE" "$@"; }

# ------------------------------------------------------------------ arguments

SOURCE=""
while (($#)); do
  case "$1" in
    --source) SOURCE="${2:-}"; [[ -n "$SOURCE" ]] || die "--source needs a file"; shift 2 ;;
    -h|--help) sed -n '2,32p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "unknown option '$1' (see --help)" ;;
  esac
done

docker info >/dev/null 2>&1 || die "Docker is not responding"
[[ -f "$COMPOSE_FILE" ]] || die "no Compose file at $COMPOSE_FILE"
mkdir -p "$DATA_DIR"
# Absolute, and handed to Compose, which mounts this folder into the service: the import then reads the
# cut this run wrote, never one left in the default folder.
DATA_DIR="$(cd "$DATA_DIR" && pwd)"
export GEOCODER_DATA_DIR="$DATA_DIR"

# One refresh at a time: a second run waits for none and stops at once.
exec 9>"$DATA_DIR/.refresh.lock"
flock -n 9 || die "another refresh is running"

# ------------------------------------------------------------------ 1. the box

bbox_from_dev_database() {
  # Every [longitude, latitude] pair anywhere in the region, so a Polygon and a MultiPolygon both work;
  # the box is rounded outward to 3 decimals.
  docker exec "$DB_CONTAINER" psql -U admin -d opencourier-v2 -tAc "
    SELECT concat_ws(',',
      (floor((min((c->>0)::numeric) - 0.1) * 1000) / 1000)::numeric(7,3),
      (floor((min((c->>1)::numeric) - 0.1) * 1000) / 1000)::numeric(7,3),
      (ceil((max((c->>0)::numeric) + 0.1) * 1000) / 1000)::numeric(7,3),
      (ceil((max((c->>1)::numeric) + 0.1) * 1000) / 1000)::numeric(7,3))
    FROM \"Config\", jsonb_path_query(value::jsonb, 'strict \$.region.**') c
    WHERE key = 'details' AND jsonb_typeof(c) = 'array' AND jsonb_array_length(c) = 2
      AND jsonb_typeof(c->0) = 'number' AND jsonb_typeof(c->1) = 'number'" 2>/dev/null | tr -d '[:space:]'
}

BBOX="${GEOCODER_BBOX:-}"
if [[ -z "$BBOX" ]]; then
  BBOX="$(bbox_from_dev_database || true)"
  [[ -n "$BBOX" ]] || die "no GEOCODER_BBOX and the dev database's region could not be read"
  say "box from the dev instance's region plus 0.1 degree: $BBOX"
else
  say "box from GEOCODER_BBOX: $BBOX"
fi
NUM='-?[0-9]+(\.[0-9]+)?'
[[ "$BBOX" =~ ^$NUM,$NUM,$NUM,$NUM$ ]] || die "the box '$BBOX' is not west,south,east,north"

# ------------------------------------------------------------------ 2. the extract

if [[ -n "$SOURCE" ]]; then
  [[ -s "$SOURCE" ]] || die "no extract at $SOURCE"
  EXTRACT="$(cd "$(dirname "$SOURCE")" && pwd)/$(basename "$SOURCE")"
  say "using the extract at $EXTRACT (no download)"
else
  EXTRACT="$DATA_DIR/greece-latest.osm.pbf"
  say "downloading the Greece extract (about 350 MB)"
  curl -fsSL -o "$EXTRACT.part" "$PBF_URL" || { rm -f "$EXTRACT.part"; die "download failed"; }
  want="$(curl -fsSL "$PBF_URL.md5")" || { rm -f "$EXTRACT.part"; die "could not download Geofabrik's md5"; }
  want="${want%% *}"
  got="$(md5sum "$EXTRACT.part" | awk '{print $1}')"
  if [[ -z "$want" || "$want" != "$got" ]]; then rm -f "$EXTRACT.part"; die "the download does not match Geofabrik's md5"; fi
  mv "$EXTRACT.part" "$EXTRACT"
  say "downloaded, md5 matches"
fi

# ------------------------------------------------------------------ 3. the cut

say "cutting $BBOX (osmium, smart strategy)"
CUT_NEW="$DATA_DIR/volos.new.osm.pbf"
CUT_BOX="$DATA_DIR/volos.box.osm.pbf"
CUT_AREAS="$DATA_DIR/volos.areas.osm.pbf"
rm -f "$CUT_NEW" "$CUT_BOX" "$CUT_AREAS"
# osmium in a container: the extract's folder read only at /in, the data folder at /out. Capped at 4 GB:
# osmium keeps bitmaps over the whole range of node ids, so the Greece extract peaks at about 3.5 GB
# for a few seconds (measured 12 Dec 2026); 2 GB was killed.
osmium() {
  docker run --rm --memory 4g --memory-swap 4g --user "$(id -u):$(id -g)" \
    -v "$(dirname "$EXTRACT"):/in:ro" -v "$DATA_DIR:/out" "$OSMIUM_IMAGE" "$@"
}
# `-S types=multipolygon,boundary` completes a boundary only when one of its members lies in the box, so
# the municipalities come whole but the regions around the whole box do not (their borders are far away).
osmium extract --no-progress --strategy smart -S types=multipolygon,boundary \
  --set-bounds --bbox "$BBOX" -o /out/volos.box.osm.pbf "/in/$(basename "$EXTRACT")" \
  || { rm -f "$CUT_BOX"; die "osmium could not cut the extract"; }
[[ -s "$CUT_BOX" ]] || die "the cut is empty"
# So the extract's regions and regional units (admin_level 4 to 6, borders only: about 4 MB for Greece)
# are added whole. Nominatim then finds the ones around each address and fills `state`, as the public
# service did. They also make the regions themselves searchable, as they are on the public service.
osmium tags-filter --no-progress -o /out/volos.areas.osm.pbf "/in/$(basename "$EXTRACT")" r/admin_level=4,5,6 \
  || { rm -f "$CUT_BOX" "$CUT_AREAS"; die "osmium could not take the regions out of the extract"; }
# Both come sorted from the same extract, so merge writes an object found in both once.
osmium merge --no-progress -o /out/volos.new.osm.pbf /out/volos.box.osm.pbf /out/volos.areas.osm.pbf \
  || { rm -f "$CUT_BOX" "$CUT_AREAS" "$CUT_NEW"; die "osmium could not add the regions to the cut"; }
rm -f "$CUT_BOX" "$CUT_AREAS"
[[ -s "$CUT_NEW" ]] || die "the cut is empty"
say "cut ready ($(du -h "$CUT_NEW" | cut -f1))"

# ------------------------------------------------------------------ 4. the swap

PREVIOUS="$(cat "$DATA_DIR/volume.current" 2>/dev/null || true)"
# The previous volume only counts if it still exists.
if [[ -n "$PREVIOUS" ]] && ! docker volume inspect "$PREVIOUS" >/dev/null 2>&1; then
  say "the volume $PREVIOUS named in volume.current is gone; no roll back is possible this time"
  PREVIOUS=""
fi
NEW="${VOLUME_PREFIX}$(date -u +%Y%m%d-%H%M)"
docker volume inspect "$NEW" >/dev/null 2>&1 && die "the volume $NEW exists already; wait a minute and run again"

# From the stop until volume.current names the new volume, every way out rolls back: the script's own
# checks call roll_back, and the trap below catches the rest (an unguarded failing line under `set -e`,
# Ctrl C, a kill or a systemd stop), so search never stays off and the heartbeat always hears /fail.
roll_back() {
  ROLLING_BACK=1
  say "the refresh failed: $1"
  GEOCODER_VOLUME="$NEW" compose rm -fs "$SERVICE" >/dev/null 2>&1 || true
  docker volume rm "$NEW" >/dev/null 2>&1 || true
  [[ -f "$DATA_DIR/volos.osm.pbf.previous" ]] && mv -f "$DATA_DIR/volos.osm.pbf.previous" "$DATA_DIR/volos.osm.pbf"
  # volume.current may already name the new volume when the stop came during the swap's last lines.
  if [[ -n "$PREVIOUS" ]]; then printf '%s\n' "$PREVIOUS" >"$DATA_DIR/volume.current"; else rm -f "$DATA_DIR/volume.current"; fi
  if [[ -n "$PREVIOUS" ]]; then
    say "starting the service on the previous volume $PREVIOUS again"
    GEOCODER_VOLUME="$PREVIOUS" compose up -d "$SERVICE" >/dev/null 2>&1 \
      || say "could not start it on $PREVIOUS: start it by hand with GEOCODER_VOLUME=$PREVIOUS"
  else
    say "there is no previous volume: the service stays off"
  fi
  die "$1"
}

SWAPPED=""
ROLLING_BACK=""
# Runs on every exit. `$?` is the status the script was leaving with.
on_exit_before_swap() {
  local status=$?
  [[ -n "$SWAPPED" || -n "$ROLLING_BACK" ]] && return "$status"
  roll_back "the refresh stopped before the swap finished (exit $status)"
}
trap on_exit_before_swap EXIT
# A signal ends the script with the shell's usual status, which runs the EXIT trap above.
trap 'exit 130' INT
trap 'exit 143' TERM

say "stopping the service"
GEOCODER_VOLUME="${PREVIOUS:-$NEW}" compose stop "$SERVICE" >/dev/null 2>&1 || true
GEOCODER_VOLUME="${PREVIOUS:-$NEW}" compose rm -f "$SERVICE" >/dev/null 2>&1 || true

# The cut the previous volume was made from is kept beside the new one until the end.
[[ -f "$DATA_DIR/volos.osm.pbf" ]] && mv -f "$DATA_DIR/volos.osm.pbf" "$DATA_DIR/volos.osm.pbf.previous"
mv -f "$CUT_NEW" "$DATA_DIR/volos.osm.pbf"

say "starting the service on the new volume $NEW (it imports first)"
started=$SECONDS
GEOCODER_VOLUME="$NEW" compose up -d "$SERVICE" >/dev/null || roll_back "Compose could not start the service"
CONTAINER="$(GEOCODER_VOLUME="$NEW" compose ps -q "$SERVICE")"
[[ -n "$CONTAINER" ]] || roll_back "the service has no container"

# ------------------------------------------------------------------ 5. the import and the smoke search

# Ready means the status page answers. A failed import exits the container, which Docker then restarts
# into a new import: a restart count above 0 is a failure, never something to wait out.
until docker exec "$CONTAINER" curl -fsS -m 5 -o /dev/null http://localhost:8080/status 2>/dev/null; do
  state="$(docker inspect -f '{{.State.Status}} {{.RestartCount}}' "$CONTAINER" 2>/dev/null || echo 'gone 0')"
  [[ "$state" == "running 0" || "$state" == "created 0" ]] || roll_back "the import stopped ($state); see 'docker logs $CONTAINER'"
  ((SECONDS - started < IMPORT_TIMEOUT)) || roll_back "the import took more than ${IMPORT_TIMEOUT} s"
  sleep 10
done
say "imported in $((SECONDS - started)) s"

smoke="$(docker exec "$CONTAINER" curl -fsS -m 10 -G -H 'Accept-Language: el,en' \
  --data-urlencode "q=$SMOKE_QUERY" -d format=json -d addressdetails=1 -d limit=1 \
  http://localhost:8080/search 2>/dev/null || true)"
if [[ "$smoke" != *'"road":"'* ]] || ! [[ "$smoke" =~ \"(city|town|village)\":\" ]]; then
  roll_back "the smoke search for '$SMOKE_QUERY' found no street with a town"
fi
say "smoke search found '$SMOKE_QUERY' with a town"

# ------------------------------------------------------------------ 6. keep two volumes, drop the rest

printf '%s\n' "$NEW" >"$DATA_DIR/volume.current"
if [[ -n "$PREVIOUS" ]]; then printf '%s\n' "$PREVIOUS" >"$DATA_DIR/volume.previous"; else rm -f "$DATA_DIR/volume.previous"; fi
# The swap is done: from here an exit leaves the service on the new volume, which volume.current names.
SWAPPED=1
trap - EXIT INT TERM
rm -f "$DATA_DIR/volos.osm.pbf.previous"
for volume in $(docker volume ls -q --filter "name=^${VOLUME_PREFIX}"); do
  [[ "$volume" == "$NEW" || "$volume" == "$PREVIOUS" ]] && continue
  docker volume rm "$volume" >/dev/null 2>&1 && say "removed the old volume $volume" || say "kept $volume (in use?)"
done

ping_heartbeat
say "done: the service runs on GEOCODER_VOLUME=$NEW"
