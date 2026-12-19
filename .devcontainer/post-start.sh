#!/usr/bin/env bash
set -u

PORT="${PORT:-3000}"
CHROME_BIN="${CHROME_PATH:-/usr/bin/google-chrome-stable}"

echo "=== Scribdly Worker Codespace Ready ==="

if [ -x "$CHROME_BIN" ]; then
  echo "Chrome:        OK ($CHROME_BIN)"
else
  echo "Chrome:        MISSING at $CHROME_BIN"
fi

if [ -n "${WORKER_SECRET:-}" ]; then
  echo "WORKER_SECRET: set"
else
  echo "WORKER_SECRET: NOT SET (add it in Repo Settings -> Secrets and variables -> Codespaces)"
fi

if [ -n "${CODESPACE_NAME:-}" ]; then
  PUBLIC_URL="https://${CODESPACE_NAME}-${PORT}.app.github.dev"
  echo "Forwarded URL: ${PUBLIC_URL}"

  if command -v gh >/dev/null 2>&1; then
    echo "Attempting to set port ${PORT} visibility to public..."
    UPDATED=0
    for _ in 1 2 3 4 5; do
      if gh codespace ports visibility "${PORT}:public" -c "$CODESPACE_NAME" >/dev/null 2>&1; then
        UPDATED=1
        break
      fi
      sleep 2
    done

    if [ "$UPDATED" -eq 1 ]; then
      echo "Port ${PORT}:     public"
    else
      echo "Port ${PORT}:     could not auto-switch to public (set it manually in the Ports tab -> Port Visibility -> Public, or add a GH_TOKEN Codespaces secret with 'codespace' scope)."
    fi
  else
    echo "Port ${PORT}:     gh CLI not found; set visibility to Public in the Ports tab."
  fi
fi

echo "Start worker:  npm start"
echo "Health check:  curl -i http://localhost:${PORT}/health"
exit 0
