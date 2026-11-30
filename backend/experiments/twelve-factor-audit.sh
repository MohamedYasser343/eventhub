#!/usr/bin/env bash
# Lecture 28: reproducible twelve-factor experiments. Run from backend/: bash experiments/twelve-factor-audit.sh <phase>
#   phases: envs | instances | sigterm | logs | cleanup
# Uses ONE image (IMAGE, default eventhub-api:audit-host: `docker build -t eventhub-api:audit-host .`), disposable
# databases audit_a/audit_b, Redis logical dbs 3/4 and buckets audit-a/audit-b on the local compose services.
set -uo pipefail
cd "$(dirname "$0")/.."
set -a; . ./.env; set +a
IMAGE="${IMAGE:-eventhub-api:audit-host}"
BASE="${DATABASE_URL%/*}"
PSQL=(docker exec eventhub-pg psql -U eventhub -v ON_ERROR_STOP=1 -At)
env_args() { # $1=a|b  $2=port
  local n=$1; local db=3; [ "$n" = b ] && db=4
  echo -e "--network\nhost\n-e\nPORT=$2\n-e\nDATABASE_URL=$BASE/audit_$n\n-e\nREDIS_URL=${REDIS_URL}/$db\n-e\nQUEUE_REDIS_URL=${QUEUE_REDIS_URL}/$db\n-e\nQUEUE_PREFIX=audit-$n\n-e\nS3_ENDPOINT=$S3_ENDPOINT\n-e\nS3_ACCESS_KEY=$S3_ACCESS_KEY\n-e\nS3_SECRET_KEY=$S3_SECRET_KEY\n-e\nS3_BUCKET=audit-$n\n-e\nLOG_LEVEL=info\n-e\nTRUSTED_PROXIES=127.0.0.2"
}
run_c() { # name n port
  mapfile -t A < <(env_args "$2" "$3"); docker run -d --name "$1" "${A[@]}" "$IMAGE" >/dev/null
  for _ in $(seq 1 60); do curl -sf "127.0.0.1:$3/health/ready" >/dev/null && return 0; sleep 0.5; done; echo "$1 not ready"; docker logs "$1" 2>&1 | tail -5; return 1
}
api() { curl -s -m 5 -w '\n%{http_code}' "$@"; }
mkuser() { # port username -> token
  api -X POST "127.0.0.1:$1/auth/register" -H 'content-type: application/json' -d "{\"username\":\"$2\",\"password\":\"Aud1t-pass-$RANDOM-xyz\"}" >/dev/null
}
phase_envs() {
  for n in a b; do "${PSQL[@]}" -d eventhub_dev -c "DROP DATABASE IF EXISTS audit_$n" -c "CREATE DATABASE audit_$n" >/dev/null; done
  for n in a b; do DATABASE_URL=$BASE/audit_$n npm run -s migrate; done
  for n in a b; do S3_BUCKET=audit-$n npm run -s storage:init >/dev/null; done
  "${PSQL[@]}" -d audit_a -c "INSERT INTO users (username, role, password_hash) VALUES ('owner','organizer','x'); INSERT INTO events (owner_id,name,seats) VALUES (1,'Env A only',5)"
  "${PSQL[@]}" -d audit_b -c "INSERT INTO users (username, role, password_hash) VALUES ('owner','organizer','x'); INSERT INTO events (owner_id,name,seats) VALUES (1,'Env B only',7)"
  docker rm -f audit-a audit-b >/dev/null 2>&1
  run_c audit-a a 18081 && run_c audit-b b 18082 || return 1
  echo "image ids:"; docker inspect audit-a audit-b --format '{{.Name}} {{.Image}}'
  echo "A /events: $(curl -s 127.0.0.1:18081/events | head -c 200)"
  echo "B /events: $(curl -s 127.0.0.1:18082/events | head -c 200)"
  echo "same code, different config: ports 18081/18082, DBs audit_a/audit_b, queue prefixes, buckets"
  echo "duplicate port (negative):"; docker run --rm --name audit-dup --network host -e PORT=18081 -e DATABASE_URL=$BASE/audit_a "$IMAGE" 2>&1 | tail -3; echo "exit=${PIPESTATUS[0]}"
  echo "missing DATABASE_URL (negative):"; docker run --rm "$IMAGE" 2>&1 | tail -3
  echo "backing service down (negative): Redis unreachable endpoint"
  docker run -d --name audit-bad --network host -e PORT=18083 -e DATABASE_URL=$BASE/audit_a -e REDIS_URL=redis://127.0.0.1:1 "$IMAGE" >/dev/null; sleep 4
  curl -s -m 3 -w ' ready=%{http_code}\n' 127.0.0.1:18083/health/ready; curl -s -m 3 -o /dev/null -w 'events=%{http_code}\n' 127.0.0.1:18083/events/1; docker rm -f audit-bad >/dev/null
}
phase_cleanup() {
  docker rm -f audit-a audit-b audit-a2 audit-bad >/dev/null 2>&1
  for n in a b; do "${PSQL[@]}" -d eventhub_dev -c "DROP DATABASE IF EXISTS audit_$n" >/dev/null; done
  redis-cli -u "${REDIS_URL}/3" flushdb >/dev/null; redis-cli -u "${REDIS_URL}/4" flushdb >/dev/null; echo cleaned
}
case "${1:-}" in envs) phase_envs ;; cleanup) phase_cleanup ;; *) echo "usage: $0 envs|cleanup" >&2; exit 2 ;; esac
