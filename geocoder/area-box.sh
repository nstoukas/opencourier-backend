# geocoder/area-box.sh: the one box the co-op's own services cover. Sourced, never run.
#
# geocoder/refresh.sh (addresses, spec 0073) and tiles/refresh.sh (map tiles, spec 0077) both read the
# box from here, so the address service and the map always cover the same ground.
#
# area_box sets two variables and returns 0, or sets AREA_BOX_ERROR and returns 1:
#   AREA_BOX       west,south,east,north
#   AREA_BOX_FROM  where it came from, worded for a log line
# The box is GEOCODER_BBOX when set (servers: the release env file), else the dev instance's region
# polygon from the dev database plus 0.1 degree on each side, rounded outward to 3 decimals.
# GEOCODER_DB_CONTAINER names the dev database container (default opencourier-database).

area_box_from_dev_database() {
  # Every [longitude, latitude] pair anywhere in the region, so a Polygon and a MultiPolygon both work.
  docker exec "${GEOCODER_DB_CONTAINER:-opencourier-database}" psql -U admin -d opencourier-v2 -tAc "
    SELECT concat_ws(',',
      (floor((min((c->>0)::numeric) - 0.1) * 1000) / 1000)::numeric(7,3),
      (floor((min((c->>1)::numeric) - 0.1) * 1000) / 1000)::numeric(7,3),
      (ceil((max((c->>0)::numeric) + 0.1) * 1000) / 1000)::numeric(7,3),
      (ceil((max((c->>1)::numeric) + 0.1) * 1000) / 1000)::numeric(7,3))
    FROM \"Config\", jsonb_path_query(value::jsonb, 'strict \$.region.**') c
    WHERE key = 'details' AND jsonb_typeof(c) = 'array' AND jsonb_array_length(c) = 2
      AND jsonb_typeof(c->0) = 'number' AND jsonb_typeof(c->1) = 'number'" 2>/dev/null | tr -d '[:space:]'
}

area_box() {
  AREA_BOX="${GEOCODER_BBOX:-}"
  AREA_BOX_FROM="GEOCODER_BBOX"
  AREA_BOX_ERROR=""
  if [[ -z "$AREA_BOX" ]]; then
    AREA_BOX="$(area_box_from_dev_database || true)"
    AREA_BOX_FROM="the dev instance's region plus 0.1 degree"
    if [[ -z "$AREA_BOX" ]]; then
      AREA_BOX_ERROR="no GEOCODER_BBOX and the dev database's region could not be read"
      return 1
    fi
  fi
  local num='-?[0-9]+(\.[0-9]+)?'
  if ! [[ "$AREA_BOX" =~ ^$num,$num,$num,$num$ ]]; then
    AREA_BOX_ERROR="the box '$AREA_BOX' is not west,south,east,north"
    return 1
  fi
}
