#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.bun/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
CANONICAL_ROOT="/home/dennis/work/voca"
SERVICE_SRC="$REPO_ROOT/deploy/voca.service"
SERVICE_DIR="$HOME/.config/systemd/user"
SERVICE_DST="$SERVICE_DIR/voca.service"
LOG_FILE="${XDG_CACHE_HOME:-$HOME/.cache}/voca/voca.log"
HEALTH_URL="http://127.0.0.1:3010/api/health"
TAILSCALE_URL="http://100.79.86.17:3010"

if [[ "${VOCA_ALLOW_ANY_DIR:-0}" != "1" ]]; then
  if [[ -d "$CANONICAL_ROOT" ]]; then
    RESOLVED_CANONICAL="$(cd -- "$CANONICAL_ROOT" && pwd -P)"
  else
    RESOLVED_CANONICAL="$CANONICAL_ROOT"
  fi
  if [[ "$REPO_ROOT" != "$RESOLVED_CANONICAL" ]]; then
    echo "Error: deploy-local.sh must be run from $CANONICAL_ROOT (current repo: $REPO_ROOT)." >&2
    echo "The systemd unit serves dist/ from $CANONICAL_ROOT. Set VOCA_ALLOW_ANY_DIR=1 to override." >&2
    exit 1
  fi
fi

for cmd in bun systemctl curl; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: required command not found on PATH: $cmd" >&2
    exit 1
  fi
done

if [[ ! -f "$SERVICE_SRC" ]]; then
  echo "Error: systemd unit template not found: $SERVICE_SRC" >&2
  exit 1
fi

cd "$REPO_ROOT"

echo "[1/5] Installing dependencies and building production SPA (dist/)..."
bun install --frozen-lockfile
bun run build

echo "[2/5] Installing systemd user unit to $SERVICE_DST..."
mkdir -p "$SERVICE_DIR"
install -m 0644 "$SERVICE_SRC" "$SERVICE_DST"

echo "[3/5] Reloading systemd user daemon..."
systemctl --user daemon-reload

echo "[4/5] Enabling and restarting voca.service..."
systemctl --user enable voca.service
systemctl --user restart voca.service

echo "[5/5] Verifying voca.service status and health at $HEALTH_URL..."
HEALTH_RESPONSE=""
for attempt in $(seq 1 20); do
  if systemctl --user is-failed --quiet voca.service; then
    echo "Error: voca.service entered failed state on attempt $attempt." >&2
    break
  fi
  if systemctl --user is-active --quiet voca.service && HEALTH_RESPONSE="$(curl -fsS --max-time 2 "$HEALTH_URL" 2>/dev/null)"; then
    echo "Voca is up (attempt $attempt): $HEALTH_RESPONSE"
    echo "Local URL:     http://127.0.0.1:3010"
    echo "Tailscale URL: $TAILSCALE_URL"
    exit 0
  fi
  sleep 0.5
done

echo "Error: Voca failed health verification at $HEALTH_URL." >&2
systemctl --user status voca.service --no-pager >&2 || true
if [[ -f "$LOG_FILE" ]]; then
  echo "--- Recent $LOG_FILE ---" >&2
  tail -n 40 "$LOG_FILE" >&2 || true
fi
exit 1
