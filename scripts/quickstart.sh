#!/usr/bin/env bash
set -euo pipefail

# Thin wrapper around scripts/quickstart.mjs so both `./scripts/quickstart.sh`
# and `pnpm quickstart` run the same hardened Docker Compose quickstart flow.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  echo "Error: node (>=24.11) is required to run ./scripts/quickstart.sh." >&2
  exit 1
fi

ARGS=()
for arg in "$@"; do
  case "$arg" in
    --up)
      # scripts/quickstart.mjs always runs `docker compose up -d --build --wait`.
      ;;
    *)
      ARGS+=("$arg")
      ;;
  esac
done

if [[ ${#ARGS[@]} -gt 0 ]]; then
  exec node "${SCRIPT_DIR}/quickstart.mjs" "${ARGS[@]}"
fi
exec node "${SCRIPT_DIR}/quickstart.mjs"
