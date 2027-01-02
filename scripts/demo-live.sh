#!/usr/bin/env bash
set -euo pipefail

# Run a live end-to-end demo against the running Archway Reviews API and local
# PostgreSQL 18 instance with zero external credentials.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

ENV_FILE="${REPO_ROOT}/.env"
PRODUCT_ID="prod-001"
API_URL_OVERRIDE=""
PUBLIC_KEY_OVERRIDE=""

usage() {
  cat <<'EOF'
Usage: ./scripts/demo-live.sh [--product-id <id>] [--api-url <url>] [--public-key <key>] [--env-file <path>]

Exercises a live local Archway Reviews stack (API + PostgreSQL 18) in one command
with zero Studio OIDC or Shopify credentials:

  1. Reads local ports and database settings safely from .env (if present).
  2. Verifies GET <api-url>/readyz.
  3. Provisions or reuses a local demo tenant (demo-local.example.com) in
     PostgreSQL 18 with auto-publish enabled for clean reviews.
  4. Submits a product review via POST /v1/<publicKey>/reviews.
  5. Reads the published review back via GET /v1/<publicKey>/products/<productId>/reviews.
  6. Prints copy-paste curl commands for the provisioned tenant.

Options:
  --product-id <id>   Product ID to review (default: prod-001).
  --api-url <url>     API base URL (default: http://127.0.0.1:${PORT:-3000}).
  --public-key <key>  Reuse an existing tenant public key and skip PostgreSQL provisioning.
  --env-file <path>   Path to .env file (default: ./.env).
  -h, --help          Show this help message.
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --product-id)
      [[ $# -ge 2 ]] || { echo "Error: --product-id requires a value." >&2; exit 1; }
      PRODUCT_ID="$2"
      shift 2
      ;;
    --api-url)
      [[ $# -ge 2 ]] || { echo "Error: --api-url requires a value." >&2; exit 1; }
      API_URL_OVERRIDE="$2"
      shift 2
      ;;
    --public-key)
      [[ $# -ge 2 ]] || { echo "Error: --public-key requires a value." >&2; exit 1; }
      PUBLIC_KEY_OVERRIDE="$2"
      shift 2
      ;;
    --env-file)
      [[ $# -ge 2 ]] || { echo "Error: --env-file requires a value." >&2; exit 1; }
      ENV_FILE="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Run ./scripts/demo-live.sh --help for usage." >&2
      exit 1
      ;;
  esac
done

if [[ ! "$PRODUCT_ID" =~ ^[A-Za-z0-9._:-]+$ ]]; then
  echo "Error: --product-id must match ^[A-Za-z0-9._:-]+$" >&2
  exit 1
fi

if [[ -n "$PUBLIC_KEY_OVERRIDE" && ! "$PUBLIC_KEY_OVERRIDE" =~ ^pk_[A-Za-z0-9_-]{8,64}$ ]]; then
  echo "Error: --public-key must match ^pk_[A-Za-z0-9_-]{8,64}$" >&2
  exit 1
fi

load_env_file() {
  local file="$1"
  [[ -f "$file" ]] || return 0
  local line key val
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    while [[ "$line" == " "* || "$line" == $'\t'* ]]; do
      line="${line#?}"
    done
    [[ -z "$line" || "$line" == \#* ]] && continue
    if [[ "$line" == export\ * ]]; then
      line="${line#export }"
      while [[ "$line" == " "* || "$line" == $'\t'* ]]; do
        line="${line#?}"
      done
    fi
    [[ "$line" == *=* ]] || continue
    key="${line%%=*}"
    val="${line#*=}"
    case "$val" in
      \"*\") val="${val#\"}"; val="${val%\"}" ;;
      \'*\') val="${val#\'}"; val="${val%\'}" ;;
    esac
    case "$key" in
      PORT)
        if [[ -z "${PORT:-}" ]]; then PORT="$val"; fi
        ;;
      POSTGRES_PORT)
        if [[ -z "${POSTGRES_PORT:-}" ]]; then POSTGRES_PORT="$val"; fi
        ;;
      POSTGRES_DB)
        if [[ -z "${POSTGRES_DB:-}" ]]; then POSTGRES_DB="$val"; fi
        ;;
      POSTGRES_USER)
        if [[ -z "${POSTGRES_USER:-}" ]]; then POSTGRES_USER="$val"; fi
        ;;
      POSTGRES_PASSWORD)
        if [[ -z "${POSTGRES_PASSWORD:-}" ]]; then POSTGRES_PASSWORD="$val"; fi
        ;;
      MIGRATION_DATABASE_URL)
        if [[ -z "${MIGRATION_DATABASE_URL:-}" ]]; then MIGRATION_DATABASE_URL="$val"; fi
        ;;
    esac
  done <"$file"
}

load_env_file "$ENV_FILE"

if ! command -v curl >/dev/null 2>&1; then
  echo "Error: curl is required to run ./scripts/demo-live.sh." >&2
  exit 1
fi

API_URL="${API_URL_OVERRIDE:-http://127.0.0.1:${PORT:-3000}}"
API_URL="${API_URL%/}"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/reviews-demo-live.XXXXXX")"
trap 'rm -rf "${TMP_DIR}"' EXIT

COMPOSE_FILE="${REPO_ROOT}/compose.yaml"
DEFAULT_POSTGRES_USER="reviews_owner"
if [[ ! -f "$COMPOSE_FILE" && -f "${REPO_ROOT}/docker-compose.yml" ]]; then
  COMPOSE_FILE="${REPO_ROOT}/docker-compose.yml"
  DEFAULT_POSTGRES_USER="postgres"
fi

compose_postgres_running() {
  if ! command -v docker >/dev/null 2>&1; then
    return 1
  fi
  if [[ ! -f "$COMPOSE_FILE" ]]; then
    return 1
  fi
  local services
  services="$(docker compose -f "${COMPOSE_FILE}" ps --status running --services 2>/dev/null || true)"
  printf '%s\n' "$services" | grep -qx 'postgres'
}

run_psql() {
  if compose_postgres_running; then
    docker compose -f "${COMPOSE_FILE}" exec -T postgres \
      psql -v ON_ERROR_STOP=1 -Atq \
      -U "${POSTGRES_USER:-${DEFAULT_POSTGRES_USER}}" \
      -d "${POSTGRES_DB:-reviews}"
    return $?
  fi
  if command -v psql >/dev/null 2>&1; then
    if [[ -n "${POSTGRES_PASSWORD:-}" ]]; then
      PGHOST="127.0.0.1" \
      PGPORT="${POSTGRES_PORT:-5442}" \
      PGUSER="${POSTGRES_USER:-postgres}" \
      PGDATABASE="${POSTGRES_DB:-reviews}" \
      PGPASSWORD="${POSTGRES_PASSWORD}" \
        psql -v ON_ERROR_STOP=1 -Atq
      return $?
    elif [[ -n "${MIGRATION_DATABASE_URL:-}" ]]; then
      psql -v ON_ERROR_STOP=1 -Atq "${MIGRATION_DATABASE_URL}"
      return $?
    else
      PGHOST="127.0.0.1" \
      PGPORT="${POSTGRES_PORT:-5442}" \
      PGUSER="${POSTGRES_USER:-postgres}" \
      PGDATABASE="${POSTGRES_DB:-reviews}" \
        psql -v ON_ERROR_STOP=1 -Atq
      return $?
    fi
  fi
  echo "Error: Neither a running Docker Compose postgres service nor a local psql binary was found." >&2
  echo "Start Docker Compose (\`docker compose up -d --build --wait\`), install psql, or pass --public-key <key>." >&2
  return 1
}

parse_post_response() {
  local body_file="$1"
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      if (!data || typeof data.reviewId !== "string" || !data.reviewId || typeof data.state !== "string") {
        process.exit(1);
      }
      process.stdout.write(data.reviewId + "|" + data.state + "\n");
    ' "$body_file"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)
rid = data.get("reviewId") if isinstance(data, dict) else None
state = data.get("state") if isinstance(data, dict) else None
if not isinstance(rid, str) or not rid or not isinstance(state, str):
    sys.exit(1)
print(f"{rid}|{state}")
' "$body_file"
  elif command -v jq >/dev/null 2>&1; then
    local parsed
    if ! parsed="$(jq -er 'select(type == "object") | select(.reviewId | type == "string" and length > 0) | select(.state | type == "string") | "\(.reviewId)|\(.state)"' "$body_file")"; then
      echo "Error: Invalid POST review response JSON." >&2
      return 1
    fi
    printf '%s\n' "$parsed"
  else
    echo "Error: node, python3, or jq is required to parse JSON responses." >&2
    return 1
  fi
}

verify_get_response() {
  local body_file="$1"
  local expected_id="$2"
  local expected_state="$3"
  local require_published="$4"
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const expectedId = process.argv[2];
      const expectedState = process.argv[3];
      const requirePublished = process.argv[4] === "1";
      if (!data || !Array.isArray(data.reviews) || !data.summary || typeof data.summary !== "object") {
        console.error("Invalid product reviews response shape.");
        process.exit(1);
      }
      if (requirePublished && expectedState !== "published") {
        console.error("Expected published state for default demo tenant, got " + expectedState + ".");
        process.exit(1);
      }
      const found = data.reviews.some((r) => r && r.id === expectedId);
      if ((expectedState === "published" || requirePublished) && !found) {
        console.error("Submitted review " + expectedId + " was not returned by GET product reviews.");
        process.exit(1);
      }
      const count = data.summary.count ?? data.reviews.length;
      const avg = data.summary.averageRating ?? data.summary.average ?? null;
      if (expectedState === "pending") {
        process.stdout.write(JSON.stringify({
          state: "pending",
          publicReadbackExpected: false,
          publishedCount: count,
          averageRating: avg,
        }, null, 2) + "\n");
      } else {
        process.stdout.write(JSON.stringify({
          reviewIdFound: found,
          publishedCount: count,
          averageRating: avg,
          latestReview: data.reviews.find((r) => r && r.id === expectedId) ?? data.reviews[0] ?? null,
        }, null, 2) + "\n");
      }
    ' "$body_file" "$expected_id" "$expected_state" "$require_published"
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c '
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    data = json.load(fh)
expected_id, expected_state, require_published = sys.argv[2], sys.argv[3], sys.argv[4] == "1"
if not isinstance(data, dict) or not isinstance(data.get("reviews"), list) or not isinstance(data.get("summary"), dict):
    print("Invalid product reviews response shape.", file=sys.stderr)
    sys.exit(1)
if require_published and expected_state != "published":
    print(f"Expected published state for default demo tenant, got {expected_state}.", file=sys.stderr)
    sys.exit(1)
reviews = data["reviews"]
found = any(isinstance(r, dict) and r.get("id") == expected_id for r in reviews)
if (expected_state == "published" or require_published) and not found:
    print(f"Submitted review {expected_id} was not returned by GET product reviews.", file=sys.stderr)
    sys.exit(1)
summary = data["summary"]
if expected_state == "pending":
    print(json.dumps({
        "state": "pending",
        "publicReadbackExpected": False,
        "publishedCount": summary.get("count", len(reviews)),
        "averageRating": summary.get("averageRating", summary.get("average")),
    }, indent=2))
    sys.exit(0)
latest = next((r for r in reviews if isinstance(r, dict) and r.get("id") == expected_id), reviews[0] if reviews else None)
print(json.dumps({
    "reviewIdFound": found,
    "publishedCount": summary.get("count", len(reviews)),
    "averageRating": summary.get("averageRating", summary.get("average")),
    "latestReview": latest,
}, indent=2))
' "$body_file" "$expected_id" "$expected_state" "$require_published"
  elif command -v jq >/dev/null 2>&1; then
    if ! jq -e 'type == "object" and (.reviews | type == "array") and (.summary | type == "object")' "$body_file" >/dev/null; then
      echo "Invalid product reviews response shape." >&2
      return 1
    fi
    if [[ "$require_published" == "1" && "$expected_state" != "published" ]]; then
      echo "Expected published state for default demo tenant, got ${expected_state}." >&2
      return 1
    fi
    if [[ "$expected_state" == "published" || "$require_published" == "1" ]]; then
      if ! jq -e --arg id "$expected_id" 'any(.reviews[]; type == "object" and .id == $id)' "$body_file" >/dev/null; then
        echo "Submitted review ${expected_id} was not returned by GET product reviews." >&2
        return 1
      fi
    fi
    if [[ "$expected_state" == "pending" ]]; then
      jq '{
        state: "pending",
        publicReadbackExpected: false,
        publishedCount: (.summary.count // (.reviews | length)),
        averageRating: (.summary.averageRating // .summary.average // null)
      }' "$body_file" || return $?
    else
      jq --arg id "$expected_id" '{
        reviewIdFound: any(.reviews[]; type == "object" and .id == $id),
        publishedCount: (.summary.count // (.reviews | length)),
        averageRating: (.summary.averageRating // .summary.average // null),
        latestReview: ((.reviews | map(select(type == "object" and .id == $id)) | .[0]) // .reviews[0] // null)
      }' "$body_file" || return $?
    fi
  else
    echo "Error: node, python3, or jq is required to verify JSON responses." >&2
    return 1
  fi
}

echo "1/4 Checking Reviews API readiness at ${API_URL}/readyz ..."
READY_FILE="${TMP_DIR}/readyz.json"
READY_STATUS="$(curl -sS --max-time 5 -o "${READY_FILE}" -w '%{http_code}' "${API_URL}/readyz" 2>/dev/null || echo "000")"
if [[ "$READY_STATUS" != "200" ]]; then
  echo "Error: Reviews API is not ready at ${API_URL}/readyz (HTTP ${READY_STATUS})." >&2
  if [[ -s "${READY_FILE}" ]]; then
    cat "${READY_FILE}" >&2
    echo "" >&2
  fi
  echo "Start the local stack first:" >&2
  echo "  ./scripts/quickstart.sh" >&2
  echo "  docker compose up -d --build --wait" >&2
  exit 1
fi

TENANT_ID=""
PUBLIC_KEY="$PUBLIC_KEY_OVERRIDE"
if [[ -z "$PUBLIC_KEY" ]]; then
  echo "2/4 Provisioning or reusing local demo tenant in PostgreSQL 18 (:${POSTGRES_PORT:-5442}) ..."
  PROVISION_OUT="$(run_psql <<'SQL'
BEGIN;
DO $$
DECLARE
  v_tenant_id uuid;
BEGIN
  INSERT INTO public.tenant (host, shop_key, public_key, created_at)
  VALUES ('commerce', 'demo-local.example.com', 'pk_demo_local_reviews_v1', now())
  ON CONFLICT DO NOTHING;

  SELECT id INTO v_tenant_id
  FROM public.tenant
  WHERE host = 'commerce'
    AND shop_key = 'demo-local.example.com'
    AND uninstalled_at IS NULL
    AND redact_requested_at IS NULL
    AND redacted_at IS NULL
  LIMIT 1;

  IF v_tenant_id IS NULL THEN
    RAISE EXCEPTION 'Local demo tenant demo-local.example.com exists but is inactive or redacted';
  END IF;

  PERFORM set_config('app.workspace_id', v_tenant_id::text, true);

  INSERT INTO public.publish_policy (tenant_id, version, config, approved_by_id, approved_by_role, created_at)
  VALUES (
    v_tenant_id,
    1,
    '{"checks":{"profanity":true,"personal_info":true,"spam_links":true,"duplicate":true},"auto_publish_clean":true,"decision_sla_hours":48,"deadline_days":14}'::jsonb,
    'demo-live',
    'lead',
    now()
  )
  ON CONFLICT (tenant_id, version) DO NOTHING;

  INSERT INTO public.request_policy (tenant_id, version, config, approved_by_id, approved_by_role, created_at)
  VALUES (
    v_tenant_id,
    1,
    '{"enabled":false,"delayBasis":"delivered","delayDays":7,"fallbackDays":14,"reminders":1,"reminderDelayDays":7,"dedupWindowDays":7,"maxProductsPerRequest":7,"consentMode":"subscribed_only","excludedProductIds":[],"senderName":null,"senderDomain":null,"postalAddress":null,"senderAdapter":"capture"}'::jsonb,
    'demo-live',
    'lead',
    now()
  )
  ON CONFLICT (tenant_id, version) DO NOTHING;
END $$;

SELECT id::text || '|' || public_key
FROM public.tenant
WHERE host = 'commerce'
  AND shop_key = 'demo-local.example.com'
  AND uninstalled_at IS NULL
  AND redact_requested_at IS NULL
  AND redacted_at IS NULL
LIMIT 1;
COMMIT;
SQL
)"
  PROVISION_LINE="$(printf '%s\n' "$PROVISION_OUT" | tail -n 1 | tr -d '[:space:]')"
  TENANT_ID="${PROVISION_LINE%%|*}"
  PUBLIC_KEY="${PROVISION_LINE#*|}"
  if [[ -z "$TENANT_ID" || "$TENANT_ID" == "$PROVISION_LINE" || ! "$PUBLIC_KEY" =~ ^pk_[A-Za-z0-9_-]{8,64}$ ]]; then
    echo "Error: Failed to provision or resolve local demo tenant (got: ${PROVISION_LINE})." >&2
    exit 1
  fi
else
  echo "2/4 Using supplied tenant public key ${PUBLIC_KEY} ..."
fi

RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$$"
POST_BODY_FILE="${TMP_DIR}/post-review.json"
POST_PAYLOAD="$(printf '{"productId":"%s","rating":5,"title":"Great fit","body":"Arrived fast and holds up well (demo run %s).","authorDisplayName":"Alex"}' "$PRODUCT_ID" "$RUN_ID")"

echo "3/4 Submitting product review via POST ${API_URL}/v1/${PUBLIC_KEY}/reviews ..."
POST_STATUS="$(curl -sS --max-time 10 -o "${POST_BODY_FILE}" -w '%{http_code}' \
  -X POST "${API_URL}/v1/${PUBLIC_KEY}/reviews" \
  -H "content-type: application/json" \
  -d "${POST_PAYLOAD}")"
if [[ "$POST_STATUS" != "201" ]]; then
  echo "Error: POST /v1/${PUBLIC_KEY}/reviews failed with HTTP ${POST_STATUS}." >&2
  cat "${POST_BODY_FILE}" >&2
  echo "" >&2
  exit 1
fi

if ! PARSED_POST="$(parse_post_response "${POST_BODY_FILE}")"; then
  exit 1
fi
REVIEW_ID="${PARSED_POST%%|*}"
REVIEW_STATE="${PARSED_POST#*|}"

REQUIRE_PUBLISHED="0"
if [[ -z "$PUBLIC_KEY_OVERRIDE" ]]; then
  REQUIRE_PUBLISHED="1"
fi

if [[ "$REQUIRE_PUBLISHED" == "1" && "$REVIEW_STATE" != "published" ]]; then
  echo "Error: Default demo tenant (${PUBLIC_KEY}) configures auto_publish_clean=true; expected POST /v1/${PUBLIC_KEY}/reviews to return state 'published', got '${REVIEW_STATE}' for review ${REVIEW_ID}." >&2
  exit 1
fi

if [[ "$REVIEW_STATE" != "published" && "$REVIEW_STATE" != "pending" ]]; then
  echo "Error: POST /v1/${PUBLIC_KEY}/reviews returned unexpected state '${REVIEW_STATE}' for review ${REVIEW_ID}." >&2
  exit 1
fi

echo "4/4 Reading back reviews via GET ${API_URL}/v1/${PUBLIC_KEY}/products/${PRODUCT_ID}/reviews ..."
GET_BODY_FILE="${TMP_DIR}/get-reviews.json"
GET_STATUS="$(curl -sS --max-time 10 -o "${GET_BODY_FILE}" -w '%{http_code}' \
  "${API_URL}/v1/${PUBLIC_KEY}/products/${PRODUCT_ID}/reviews")"
if [[ "$GET_STATUS" != "200" ]]; then
  echo "Error: GET /v1/${PUBLIC_KEY}/products/${PRODUCT_ID}/reviews failed with HTTP ${GET_STATUS}." >&2
  cat "${GET_BODY_FILE}" >&2
  echo "" >&2
  exit 1
fi

if ! SUMMARY_JSON="$(verify_get_response "${GET_BODY_FILE}" "${REVIEW_ID}" "${REVIEW_STATE}" "${REQUIRE_PUBLISHED}")"; then
  exit 1
fi

echo ""
if [[ "$REVIEW_STATE" == "published" ]]; then
  echo "Live local demo succeeded."
else
  echo "Review submitted for moderation (state=pending; public readback not expected until approved)."
fi
if [[ -n "$TENANT_ID" ]]; then
  echo "  Tenant ID:  ${TENANT_ID}"
fi
echo "  Public key: ${PUBLIC_KEY}"
echo "  Product ID: ${PRODUCT_ID}"
echo "  Review ID:  ${REVIEW_ID} (state: ${REVIEW_STATE})"
echo ""
echo "Live API summary:"
printf '%s\n' "$SUMMARY_JSON"
echo ""
echo "Try it yourself:"
cat <<EOF
  # Submit another review to this local PostgreSQL 18 tenant
  curl -fsS -X POST ${API_URL}/v1/${PUBLIC_KEY}/reviews \\
    -H "content-type: application/json" \\
    -d '{"productId":"${PRODUCT_ID}","rating":5,"title":"Solid build","body":"Second test review from curl.","authorDisplayName":"Sam"}'

  # Read published reviews and aggregate rating back from the API
  curl -fsS "${API_URL}/v1/${PUBLIC_KEY}/products/${PRODUCT_ID}/reviews"
EOF
