#!/usr/bin/env bash
# Run on an isolated Linux Docker host. Images must already be present.
set -euo pipefail
umask 077
old=${1:?old console image}
candidate=${2:?candidate console image}
postgres=${3:-postgres:18.6-alpine}
case "$(uname -sm)" in
  "Linux x86_64") arch=amd64 ;;
  "Linux aarch64") arch=arm64 ;;
  *) exit 64 ;;
esac
for image in "$old" "$candidate" "$postgres"; do
  docker image inspect --format '{{.Os}}/{{.Architecture}} {{.Id}}' "$image"
  test "$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$image")" = "linux/$arch"
done
test "$(docker image inspect --format '{{.Id}}' "$old")" != "$(docker image inspect --format '{{.Id}}' "$candidate")"
socket=$(docker volume create)
pg=
app=
stop_app() {
  if [[ -n $app ]]; then
    docker stop "$app" >/dev/null
    docker rm -v "$app" >/dev/null
    app=
  fi
}
cleanup() {
  if [[ -n $app ]]; then docker rm -fv "$app" >/dev/null; fi
  if [[ -n $pg ]]; then docker rm -fv "$pg" >/dev/null; fi
  docker volume rm "$socket" >/dev/null
}
trap cleanup EXIT
common=(--pull=never --network none --label test=extension-upgrade -v "$socket:/var/run/postgresql")
pg=$(docker run -d "${common[@]}" --tmpfs /var/lib/postgresql:rw,size=640m \
  -e POSTGRES_HOST_AUTH_METHOD=trust "$postgres" -c listen_addresses="" -c shared_buffers=32MB)
for _ in {1..60}; do
  if docker exec "$pg" pg_isready -U postgres >/dev/null && [[ $(docker exec "$pg" cat /proc/1/comm) == postgres ]]; then break; fi
  sleep 1
done
sql() { docker exec -i "$pg" psql -XqAt -U postgres -v ON_ERROR_STOP=1 -d "$db" "$@"; }
clone_db() {
  docker exec "$pg" createdb -U postgres "$2"
  docker exec "$pg" pg_dump --no-owner --no-acl -Fc -U postgres "$1" |
    docker exec -i "$pg" pg_restore --exit-on-error --no-owner --no-acl -U postgres -d "$2"
  echo "restored $1 into $2"
}
export EDGEWEIR_MASTER_KEY
EDGEWEIR_MASTER_KEY=$(openssl rand -base64 32)
open_db() {
  db=$1
  export DATABASE_URL="postgres://postgres@localhost/$db?host=/var/run/postgresql"
}
start_app() {
  app=$(docker run -d "${common[@]}" -e EDGEWEIR_MASTER_KEY -e DATABASE_URL -e ROLE=app "$1")
  for _ in {1..60}; do
    if docker exec "$app" edgeweir-healthcheck; then
      echo "$db /healthz OK"
      return
    fi
    test "$(docker inspect -f '{{.State.Running}}' "$app")" = true
    sleep 1
  done
  exit 1
}
# Random test-only value. Never pass the marker as an argument to the cleanup CLI.
check() {
  local expected=$1 rc=0 result
  shift
  result=$(printf %s "$marker" | docker run -i --rm "${common[@]}" -e DATABASE_URL \
    "$candidate" node dist/server/extension-cleanup.js "$@" 2>&1) || rc=$?
  [[ $result != *"$marker"* ]] || exit 1
  echo "$1 rc=$rc $result"
  test "$rc" = "$expected"
}
docker exec "$pg" createdb -U postgres legacy
open_db legacy
start_app "$old"
stop_app
sql <<'SQL'
INSERT INTO cluster(name) VALUES ('drill');
INSERT INTO site(cluster_id,name,cname_prefix) SELECT id,'drill','drill' FROM cluster WHERE name='drill';
INSERT INTO node(cluster_id,name) SELECT id,'edge' FROM cluster WHERE name='drill';
INSERT INTO node_minute_stats(minute,node_id,site_id,requests)
  SELECT date_trunc('minute',now()),n.id,s.id,7 FROM node n JOIN site s USING(cluster_id) WHERE s.name='drill';
INSERT INTO extension(id,active_version) VALUES ('sample-runtime','1.0.0');
INSERT INTO site_extension(site_id,extension_id,enabled) SELECT id,'sample-runtime',true FROM site WHERE name='drill';
WITH data AS (SELECT convert_to(json_build_object('env',json_build_object('TOKEN',gen_random_uuid()))::text,'UTF8') AS bytes)
INSERT INTO site_extension_data(site_id,extension_id,name,sha256,size,content)
  SELECT id,'sample-runtime','config.json',encode(sha256(bytes),'hex'),length(bytes),bytes FROM site,data WHERE name='drill';
SQL
marker=$(sql -c "select convert_from(content,'UTF8')::json->'env'->>'TOKEN' from site_extension_data")
[[ -n $marker ]]
target=("$(sql -c 'select site_id from site_extension_data')" sample-runtime config.json)
digest=$(sql -c 'select sha256 from site_extension_data')
check 0 scan
check 2 verify
check 1 retire "${target[@]}" "$digest"
sql -c "update site_extension set enabled=false where extension_id='sample-runtime'"
check 1 retire "${target[@]}" "$(printf '%064d' 0)"
check 0 dry-run "${target[@]}" "$digest"
check 2 verify
check 0 retire "${target[@]}" "$digest"
check 0 retire "${target[@]}" "$digest"
check 0 verify
test "$(sql -c "select count(*) from audit_log where action='site.extension_data_delete'")" = 1
clone_db legacy upgrade
open_db upgrade
start_app "$candidate"
stop_app
test "$(sql -c 'select ext_counters from node_minute_stats where requests=7')" = '{}'
sql <<'SQL'
INSERT INTO cache_guard(site_id,extension_id,header,member,generation)
 SELECT id,'local-only','example-load-tags','read',replace(gen_random_uuid()::text,'-','') FROM site WHERE name='drill';
UPDATE node_minute_stats SET ext_counters='{"ext.local-only.hit":7}' WHERE requests=7;
SQL
verify_state() {
  test "$(sql -c 'select member from cache_guard')" = read
  test "$(sql -c "select ext_counters->>'ext.local-only.hit' from node_minute_stats")" = 7
  check 0 verify
}
start_app "$candidate"
verify_state
stop_app
clone_db upgrade recovered
open_db recovered
start_app "$candidate"
verify_state
stop_app
clone_db legacy rollback
open_db rollback
start_app "$old"
test "$(sql -c "select to_regclass('cache_guard') is null")" = t
test "$(sql -c 'select requests from node_minute_stats')" = 7
check 0 verify
stop_app
start_app "$candidate"
test "$(sql -c "select to_regclass('cache_guard') is not null")" = t
check 0 verify
stop_app
echo "extension upgrade, recovery, rollback and retry passed on linux/$arch"
