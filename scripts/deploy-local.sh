#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.bun/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

REPO_ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
SERVICE_SRC="$REPO_ROOT/deploy/voca.service"
SERVICE_DIR="$HOME/.config/systemd/user"
SERVICE_DST="$SERVICE_DIR/voca.service"
LOG_FILE="${XDG_CACHE_HOME:-$HOME/.cache}/voca/voca.log"

VOCA_HOST="${VOCA_HOST:-${HOST:-0.0.0.0}}"
VOCA_PORT="${VOCA_PORT:-${PORT:-3010}}"
VOCA_DB_PATH="${VOCA_DB_PATH:-$REPO_ROOT/data/voca.sqlite}"

if [[ -z "${VOCA_SEED_PATH:-}" ]]; then
  if [[ -f "$REPO_ROOT/data/personal-deck.json" ]]; then
    VOCA_SEED_PATH="$REPO_ROOT/data/personal-deck.json"
  else
    VOCA_SEED_PATH="$REPO_ROOT/seed/initial-deck.json"
  fi
fi

if ! [[ "$VOCA_PORT" =~ ^[1-9][0-9]*$ ]] || (( 10#$VOCA_PORT < 1 || 10#$VOCA_PORT > 65535 )); then
  echo "Error: VOCA_PORT must be an integer from 1 to 65535 without leading zeros (got: $VOCA_PORT)." >&2
  exit 1
fi

if [[ "${VOCA_ALLOW_WORKTREE:-0}" != "1" && -f "$REPO_ROOT/.git" ]]; then
  echo "Error: deploy-local.sh appears to be running from a linked git worktree ($REPO_ROOT)." >&2
  echo "Run this script from your primary checkout, or set VOCA_ALLOW_WORKTREE=1 to override." >&2
  exit 1
fi

for cmd in bun systemctl curl; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: required command not found on PATH: $cmd" >&2
    exit 1
  fi
done

BUN_BIN="$(command -v bun)"

if [[ ! -f "$SERVICE_SRC" ]]; then
  echo "Error: systemd unit template not found: $SERVICE_SRC" >&2
  exit 1
fi

HEALTH_HOST="127.0.0.1"
if [[ "$VOCA_HOST" != "0.0.0.0" && "$VOCA_HOST" != "::" ]]; then
  HEALTH_HOST="$VOCA_HOST"
fi
HEALTH_URL_HOST="$HEALTH_HOST"
if [[ "$HEALTH_URL_HOST" == *:* && "$HEALTH_URL_HOST" != \[*\] ]]; then
  HEALTH_URL_HOST="[$HEALTH_URL_HOST]"
fi
HEALTH_URL="http://${HEALTH_URL_HOST}:${VOCA_PORT}/api/health"

TAILSCALE_IP=""
if command -v tailscale >/dev/null 2>&1; then
  TAILSCALE_IP="$(tailscale ip -4 2>/dev/null | head -n 1 || true)"
fi

cd "$REPO_ROOT"

echo "[1/5] Installing dependencies and building production SPA (dist/)..."
bun install --frozen-lockfile
bun run build

echo "[2/5] Rendering and installing systemd user unit to $SERVICE_DST..."
mkdir -p "$SERVICE_DIR"
TMP_UNIT="$(mktemp)"
trap 'rm -f "$TMP_UNIT"' EXIT

TEMPLATE_PATH="$SERVICE_SRC" \
OUT_PATH="$TMP_UNIT" \
RENDER_VOCA_ROOT="$REPO_ROOT" \
RENDER_VOCA_HOST="$VOCA_HOST" \
RENDER_VOCA_PORT="$VOCA_PORT" \
RENDER_VOCA_DB_PATH="$VOCA_DB_PATH" \
RENDER_VOCA_SEED_PATH="$VOCA_SEED_PATH" \
RENDER_BUN_BIN="$BUN_BIN" \
bun -e '
  import { readFileSync, writeFileSync } from "node:fs";
  const template = readFileSync(process.env.TEMPLATE_PATH!, "utf8");
  const values: Record<string, string> = {
    VOCA_ROOT: process.env.RENDER_VOCA_ROOT!,
    VOCA_HOST: process.env.RENDER_VOCA_HOST!,
    VOCA_PORT: process.env.RENDER_VOCA_PORT!,
    VOCA_DB_PATH: process.env.RENDER_VOCA_DB_PATH!,
    VOCA_SEED_PATH: process.env.RENDER_VOCA_SEED_PATH!,
    BUN_BIN: process.env.RENDER_BUN_BIN!,
  };
  for (const [key, value] of Object.entries(values)) {
    if (/[\r\n]/.test(value)) {
      throw new Error(`Invalid newline in systemd unit value for ${key}`);
    }
  }
  const escapePercent = (s: string) => s.replaceAll("%", "%%");
  const escapeQuotedEnv = (s: string) =>
    s.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"").replaceAll("%", "%%");
  const escapeExecArg = (s: string) =>
    s.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"").replaceAll("$", "$$").replaceAll("%", "%%");
  const tokenRe = /\{\{(VOCA_ROOT|VOCA_HOST|VOCA_PORT|VOCA_DB_PATH|VOCA_SEED_PATH|BUN_BIN)\}\}/g;
  const rendered = template
    .split("\n")
    .map((line) => {
      if (line.startsWith("#")) return line;
      if (line.startsWith("Environment=")) {
        return line.replace(tokenRe, (_, key: string) => escapeQuotedEnv(values[key]!));
      }
      if (line.startsWith("ExecStart=")) {
        return line.replace(tokenRe, (_, key: string) => escapeExecArg(values[key]!));
      }
      return line.replace(tokenRe, (_, key: string) => escapePercent(values[key]!));
    })
    .join("\n");
  writeFileSync(process.env.OUT_PATH!, rendered, "utf8");
'

install -m 0644 "$TMP_UNIT" "$SERVICE_DST"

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
    echo "Database:      $VOCA_DB_PATH"
    echo "Seed path:     $VOCA_SEED_PATH"
    echo "Local URL:     http://${HEALTH_URL_HOST}:${VOCA_PORT}"
    if [[ -n "$TAILSCALE_IP" ]]; then
      echo "Tailscale URL: http://${TAILSCALE_IP}:${VOCA_PORT}"
    fi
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
