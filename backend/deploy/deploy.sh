#!/usr/bin/env bash
# Lecture 31: health-gated deployment of ONE immutable image digest to a local Compose environment.
#
#   deploy/deploy.sh <env> init-env            create deploy/env/<env>.env with fresh random secrets (git-ignored)
#   deploy/deploy.sh <env> deploy <repo@sha256:...>
#   deploy/deploy.sh <env> rollback            redeploy the previous recorded digest (code only; schema is NOT reverted)
#   deploy/deploy.sh <env> status
#
# <env> is "staging" or "prodlike". Promotion rules:
#   * only digest references are accepted (tags are mutable);
#   * prodlike accepts only a digest that already PASSED staging, and needs APPROVE=<that digest> (the release approval);
#   * one release per environment at a time (flock); a second attempt fails instead of interleaving.
# Sequence: backing services -> one-off migrate -> storage init -> app (`up --wait` = readiness gate) -> smoke test.
# A failed gate after the app was replaced restores the previous digest automatically and exits non-zero.
set -euo pipefail
cd "$(dirname "$0")/.."            # backend/
ENV_NAME=${1:?usage: deploy.sh <staging|prodlike> <init-env|deploy|rollback|status> [image]}
ACTION=${2:?action required}
case "$ENV_NAME" in staging) PORT=58180 ;; prodlike) PORT=58280 ;; *) echo "unknown env $ENV_NAME" >&2; exit 2 ;; esac
ENV_FILE=deploy/env/$ENV_NAME.env
STATE=deploy/state; mkdir -p "$STATE" deploy/env
WAIT_TIMEOUT=${WAIT_TIMEOUT:-60}
log() { printf '%s [%s] %s\n' "$(date -u +%FT%TZ)" "$ENV_NAME" "$*" | tee -a "$STATE/$ENV_NAME.log" >&2; }

if [ "$ACTION" = init-env ]; then
  [ -e "$ENV_FILE" ] && { echo "$ENV_FILE exists; refusing to overwrite secrets" >&2; exit 1; }
  umask 077
  { echo "# Generated $(date -u +%F) for the local $ENV_NAME lab. Never commit; never reuse elsewhere."
    echo "API_PORT=$PORT"
    echo "NET_SUBNET=10.251.$([ "$ENV_NAME" = staging ] && echo 31 || echo 32).0/24"
    echo "PG_PASSWORD=$(openssl rand -hex 24)"
    echo "S3_ACCESS_KEY=$(openssl rand -hex 10)"
    echo "S3_SECRET_KEY=$(openssl rand -hex 24)"
    echo "MOCKPAY_WEBHOOK_SECRET=$(openssl rand -hex 32)"; } >"$ENV_FILE"
  echo "wrote $ENV_FILE (mode 600)"; exit 0
fi
[ -f "$ENV_FILE" ] || { echo "missing $ENV_FILE; run: deploy/deploy.sh $ENV_NAME init-env" >&2; exit 1; }

dc() { docker compose -p "eventhub-$ENV_NAME" --env-file "$ENV_FILE" -f deploy/compose.yml "$@"; }
current() { cat "$STATE/$ENV_NAME.current" 2>/dev/null || true; }
previous() { cat "$STATE/$ENV_NAME.previous" 2>/dev/null || true; }

# Replace the app containers with $1 and gate on container health (`--wait`) + smoke test.
start_app() {
  EVENTHUB_IMAGE=$1 dc up -d --wait --wait-timeout "$WAIT_TIMEOUT" api jobs-worker webhooks-worker &&
    node deploy/smoke.mjs "http://127.0.0.1:$PORT" ${SMOKE_EVENT_ID:-}
}

case "$ACTION" in
status)
  echo "current:  $(current)"; echo "previous: $(previous)"
  EVENTHUB_IMAGE=$(current) dc ps --format '{{.Service}}\t{{.Status}}' 2>/dev/null || true
  exit 0 ;;
deploy)
  IMAGE=${3:?image digest reference required}
  [[ "$IMAGE" =~ @sha256:[0-9a-f]{64}$ ]] || { echo "refusing '$IMAGE': deploy a digest (repo@sha256:...), not a mutable tag" >&2; exit 2; } ;;
rollback)
  IMAGE=$(previous)
  [ -n "$IMAGE" ] || { echo "no previous digest recorded for $ENV_NAME" >&2; exit 1; } ;;
*) echo "unknown action $ACTION" >&2; exit 2 ;;
esac

exec 9>"$STATE/$ENV_NAME.lock"
flock -n 9 || { echo "another release is in progress for $ENV_NAME" >&2; exit 1; }

if [ "$ENV_NAME" = prodlike ] && [ "$ACTION" = deploy ]; then
  grep -qxF "$IMAGE" "$STATE/staging.passed" 2>/dev/null || { log "REJECTED $IMAGE: not passed in staging"; exit 1; }
  [ "${APPROVE:-}" = "$IMAGE" ] || { log "REJECTED $IMAGE: approval missing (set APPROVE=<the same digest>)"; exit 1; }
  log "approved $IMAGE"
fi

OLD=$(current)
log "$ACTION: $OLD -> $IMAGE"
docker image inspect "$IMAGE" >/dev/null 2>&1 || docker pull -q "$IMAGE" >/dev/null || { log "ABORT: cannot pull $IMAGE (registry unavailable?); nothing changed"; exit 1; }

EVENTHUB_IMAGE=$IMAGE dc up -d --wait --wait-timeout "$WAIT_TIMEOUT" postgres cache queue object-storage
# Migrations run ONCE, before new code, as their own step (advisory-locked + checksummed in migrate.ts).
# They are forward-only and must be backward compatible (expand/contract) because the OLD code keeps
# running against the new schema now and after any rollback. A failed migration aborts the release here,
# before any app container is replaced; the failed file's transaction is rolled back.
if [ "$ACTION" = deploy ]; then
  EVENTHUB_IMAGE=$IMAGE dc run --rm -T migrate || { log "ABORT: migration failed; app containers untouched"; exit 1; }
  EVENTHUB_IMAGE=$IMAGE dc run --rm -T storage-init >/dev/null || { log "ABORT: storage init failed; app containers untouched"; exit 1; }
fi

if start_app "$IMAGE"; then
  if [ "$IMAGE" != "$OLD" ]; then
    [ -n "$OLD" ] && echo "$OLD" >"$STATE/$ENV_NAME.previous"
    echo "$IMAGE" >"$STATE/$ENV_NAME.current"
  fi
  [ "$ENV_NAME" = staging ] && { grep -qxF "$IMAGE" "$STATE/staging.passed" 2>/dev/null || echo "$IMAGE" >>"$STATE/staging.passed"; }
  log "OK: $IMAGE is live and passed readiness + smoke"
  exit 0
fi

log "GATE FAILED for $IMAGE"
EVENTHUB_IMAGE=$IMAGE dc logs --tail 20 api >&2 || true
if [ -n "$OLD" ] && [ "$OLD" != "$IMAGE" ]; then
  log "restoring previous digest $OLD"
  if start_app "$OLD"; then log "RESTORED $OLD (release of $IMAGE aborted)"; else log "RESTORE FAILED: manual intervention required"; fi
else
  log "no previous digest to restore; stopping app containers"
  EVENTHUB_IMAGE=$IMAGE dc stop api jobs-worker webhooks-worker || true
fi
exit 1
