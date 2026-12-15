#!/usr/bin/env bash
#
# tiles/refresh.sh: cut the co-op's own map of the area it serves (spec 0077, AC-1).
#
#   tiles/refresh.sh            cut the area from the newest Protomaps build and swap it in
#
# What one run does, in order:
#   1. finds the box, the same one as the address service (geocoder/area-box.sh): GEOCODER_BBOX when set,
#      else the dev instance's region from the dev database plus 0.1 degree on each side;
#   2. picks the build: TILES_BUILD when set, else the newest entry of Protomaps' published builds list;
#   3. cuts the box out of that build with the pmtiles command line image, up to zoom 15, reading only the
#      byte ranges it needs (a few MB of a build of about 140 GB). If the list, the build or the cut
#      fails, it tries the list's entry before the one it tried, once, then stops;
#   4. checks the cut: its bounds cover the box, its size is inside the window below, and the zoom 14
#      tile at the box's centre is not empty;
#   5. keeps the pair being served as area.previous.pmtiles and area.previous.json (hard links), then
#      renames the new area.pmtiles into place, then the new area.json.
#
# The maps read area.json for their limits and area.pmtiles for the tiles. A failure before the first
# rename leaves the served pair untouched. A crash between the two renames leaves the new tiles with the
# old area.json, which is harmless while the box is unchanged.
#
# Settings (environment), all optional:
#   GEOCODER_BBOX          west,south,east,north; required where there is no dev database
#   TILES_DATA_DIR         where the pair lives (default tiles/data; servers /srv/tiles)
#   TILES_BUILD            a Protomaps build date (YYYYMMDD) to use instead of the newest. It is for checking
#                          the failure path, not a pinned rebuild: Protomaps keeps only recent builds
#   TILES_HEARTBEAT_URL    pinged on success, and with /fail on failure (a Healthchecks.io check)
#   GEOCODER_DB_CONTAINER  the dev database container (default opencourier-database)
#
# Outbound requests: the builds list on build-metadata.protomaps.dev and the build's byte ranges on
# build.protomaps.com, both public map data. Nothing about the co-op is sent.

set -euo pipefail

BACKEND="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="${TILES_DATA_DIR:-$BACKEND/tiles/data}"
HEARTBEAT_URL="${TILES_HEARTBEAT_URL:-}"

# Written in after the first manual run (13 Dec 2026, build 20261213).
BUILDS_LIST_URL="https://build-metadata.protomaps.dev/builds.json"
BUILD_URL_PREFIX="https://build.protomaps.com/"
# Pinned by tag and digest: go-pmtiles v1.31.2.
PMTILES_IMAGE="protomaps/go-pmtiles:v1.31.2@sha256:06574f01f55a78f78f887bc7ebf729a5c093c0d6e17d9876300cfcb0758b59d3"
MAX_ZOOM=15
# The first cut of the Volos box measured 4441587 bytes (13 Dec 2026, build 20261213). A cut below half
# or above four times that is wrong (a broken build, a box gone wrong), so it never replaces a good file.
FIRST_CUT_BYTES=4441587
MIN_BYTES=$((FIRST_CUT_BYTES / 2))
MAX_BYTES=$((FIRST_CUT_BYTES * 4))
# The header's bounds come back as floats (22.8039999 for 22.804); this much short of the box still covers it.
BOUNDS_TOLERANCE=0.0001

say() { printf 'tiles: %s\n' "$*"; }
die() { printf 'tiles: ERROR: %s\n' "$*" >&2; ping_heartbeat /fail; REPORTED=1; exit 1; }

# A failed ping never fails the refresh: the heartbeat only reports it.
ping_heartbeat() {
  [[ -n "$HEARTBEAT_URL" ]] || return 0
  curl -fsS -m 10 --retry 3 -o /dev/null "${HEARTBEAT_URL%/}${1:-}" || say "could not ping the heartbeat"
}

# Runs on every way out. `set -e` stops the script at any command that fails, without a word, so a stop
# that `die` did not report (a full disk, a rename refused) is said and pinged here: the monthly run on a
# server has nobody watching. Only the run holding the lock removes the new files, never a refused second run.
REPORTED=0
NEW_TILES=""
NEW_JSON=""
on_exit() {
  local status=$?
  [[ -z "$NEW_TILES" ]] || rm -f "$NEW_TILES" "$NEW_JSON"
  if ((status != 0 && REPORTED == 0)); then
    printf 'tiles: ERROR: stopped unexpectedly (exit %s)\n' "$status" >&2
    ping_heartbeat /fail
  fi
}
trap on_exit EXIT

while (($#)); do
  case "$1" in
    -h|--help) sed -n '2,32p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "unknown option '$1' (see --help)" ;;
  esac
done

docker info >/dev/null 2>&1 || die "Docker is not responding"
mkdir -p "$DATA_DIR"
DATA_DIR="$(cd "$DATA_DIR" && pwd)"

# One refresh at a time: a second run waits for none and stops at once.
exec 9>"$DATA_DIR/.refresh.lock"
flock -n 9 || die "another refresh is running"

NEW_TILES="$DATA_DIR/area.new.pmtiles"
# The new files carry temporary names until the swap; any way out removes them (on_exit).
NEW_JSON="$DATA_DIR/area.new.json"
rm -f "$NEW_TILES" "$NEW_JSON"

# The cutter in a container, pinned, as a non root user, with a memory limit, for this run only.
pmtiles() {
  docker run --rm --memory 1g --memory-swap 1g --user "$(id -u):$(id -g)" -v "$DATA_DIR:/data" "$PMTILES_IMAGE" "$@"
}

# ------------------------------------------------------------------ 1. the box

# shellcheck source=../geocoder/area-box.sh
source "$BACKEND/geocoder/area-box.sh"
area_box || die "$AREA_BOX_ERROR"
BBOX="$AREA_BOX"
say "box from $AREA_BOX_FROM: $BBOX"
IFS=, read -r WEST SOUTH EAST NORTH <<<"$BBOX"

# ------------------------------------------------------------------ 2. the build

# Every build date in the list, oldest first, one per line. Empty when the list can't be read.
BUILDS=""
builds_list() {
  curl -fsSL -m 30 "$BUILDS_LIST_URL" 2>/dev/null \
    | grep -oE '"key"[[:space:]]*:[[:space:]]*"[0-9]{8}\.pmtiles"' | grep -oE '[0-9]{8}' | sort -u || true
}

if [[ -n "${TILES_BUILD:-}" ]]; then
  [[ "$TILES_BUILD" =~ ^[0-9]{8}$ ]] || die "TILES_BUILD '$TILES_BUILD' is not a build date (YYYYMMDD)"
  BUILD="$TILES_BUILD"
  say "build from TILES_BUILD: $BUILD"
else
  BUILDS="$(builds_list)"
  BUILD="$(tail -n 1 <<<"$BUILDS")"
  [[ -n "$BUILD" ]] || die "could not read Protomaps' builds list at $BUILDS_LIST_URL"
  say "newest Protomaps build: $BUILD"
fi

# ------------------------------------------------------------------ 3. the cut

cut_build() {
  rm -f "$NEW_TILES"
  say "cutting $BBOX up to zoom $MAX_ZOOM from build $1"
  pmtiles extract --quiet "${BUILD_URL_PREFIX}$1.pmtiles" /data/area.new.pmtiles \
    --bbox="$BBOX" --maxzoom="$MAX_ZOOM" && [[ -s "$NEW_TILES" ]]
}

if ! cut_build "$BUILD"; then
  # The entry before the one tried, once. A build that is not in the list has none.
  [[ -n "$BUILDS" ]] || BUILDS="$(builds_list)"
  PREVIOUS_BUILD="$(grep -B1 -x "$BUILD" <<<"$BUILDS" | head -n 1 || true)"
  if [[ -z "$PREVIOUS_BUILD" || "$PREVIOUS_BUILD" == "$BUILD" ]]; then
    die "could not cut build $BUILD, and the builds list has no entry before it"
  fi
  say "build $BUILD failed; trying the entry before it, $PREVIOUS_BUILD"
  BUILD="$PREVIOUS_BUILD"
  cut_build "$BUILD" || die "could not cut build $BUILD either"
fi

# ------------------------------------------------------------------ 4. the checks

header="$(pmtiles show --header-json /data/area.new.pmtiles | tr -d '[:space:]')" || die "could not read the cut's header"
# `|| true`: a header without one of these leaves it empty, and the checks below say so.
bounds="$(grep -oE '"bounds":\[[^]]*\]' <<<"$header" | grep -oE '\[.*\]' | tr -d '[]' || true)"
maxzoom="$(grep -oE '"maxzoom":[0-9]+' <<<"$header" | grep -oE '[0-9]+$' || true)"
[[ -n "$bounds" ]] || die "the cut's header has no bounds"
awk -F, -v w="$WEST" -v s="$SOUTH" -v e="$EAST" -v n="$NORTH" -v t="$BOUNDS_TOLERANCE" \
  '{ exit !($1 <= w + t && $2 <= s + t && $3 >= e - t && $4 >= n - t) }' <<<"$bounds" \
  || die "the cut's bounds ($bounds) do not cover the box ($BBOX)"
[[ "$maxzoom" == "$MAX_ZOOM" ]] || die "the cut goes to zoom ${maxzoom:-?}, not $MAX_ZOOM"

size="$(stat -c %s "$NEW_TILES")"
((size >= MIN_BYTES && size <= MAX_BYTES)) \
  || die "the cut is $size bytes, outside the window of $MIN_BYTES to $MAX_BYTES (the first cut was $FIRST_CUT_BYTES)"

# The zoom 14 tile under the box's centre, in the usual web map tile numbering.
read -r TILE_X TILE_Y < <(awk -v w="$WEST" -v s="$SOUTH" -v e="$EAST" -v n="$NORTH" 'BEGIN {
  pi = atan2(0, -1); z = 2 ^ 14; lon = (w + e) / 2; lat = (s + n) / 2 * pi / 180
  printf "%d %d\n", int((lon + 180) / 360 * z), int((1 - log(sin(lat) / cos(lat) + 1 / cos(lat)) / pi) / 2 * z) }')
centre_bytes="$(pmtiles tile /data/area.new.pmtiles 14 "$TILE_X" "$TILE_Y" | wc -c)" || centre_bytes=0
((centre_bytes > 0)) || die "the zoom 14 tile at the box's centre (x $TILE_X, y $TILE_Y) is empty"
say "checked: bounds cover the box, $size bytes, the centre tile holds $centre_bytes bytes"

printf '{ "bounds": [%s, %s, %s, %s], "maxZoom": %s, "builtAt": "%s", "build": "%s" }\n' \
  "$WEST" "$SOUTH" "$EAST" "$NORTH" "$MAX_ZOOM" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$BUILD" >"$NEW_JSON"

# ------------------------------------------------------------------ 5. the swap

# The pair being served stays reachable as the previous pair. Hard links: no copy, and the served
# files themselves are not touched until the renames below.
[[ -f "$DATA_DIR/area.pmtiles" ]] && ln -f "$DATA_DIR/area.pmtiles" "$DATA_DIR/area.previous.pmtiles"
[[ -f "$DATA_DIR/area.json" ]] && ln -f "$DATA_DIR/area.json" "$DATA_DIR/area.previous.json"
# Tiles first, area.json last: a map that reads the new limits always finds the tiles they describe.
mv -f "$NEW_TILES" "$DATA_DIR/area.pmtiles"
mv -f "$NEW_JSON" "$DATA_DIR/area.json"

ping_heartbeat
say "done: build $BUILD served from $DATA_DIR/area.pmtiles"
