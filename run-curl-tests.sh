#!/usr/bin/env bash
# run-curl-tests.sh
# End-to-end smoke test of the auth + users endpoints.
# Idempotent: uses a timestamped username so it never collides with
# a previous run's data.
#
# Requires: a running API on :3000, postgres + redis up via mise run up.

set -o errexit
set -o nounset
set -o pipefail

API="${API:-http://localhost:3000}"
STAMP="$(date +%s)"
USERNAME="alice_${STAMP}"
EMAIL="alice_${STAMP}@example.com"
PASSWORD="correct-horse-battery-staple"

JAR_A="/tmp/chat-curl-a-${STAMP}.cookies"
JAR_B="/tmp/chat-curl-b-${STAMP}.cookies"
# rm: POSIX/BSD rm has no --force long-form; -f is the portable spelling.
rm -f -- "${JAR_A}" "${JAR_B}"
trap 'rm -f -- "${JAR_A}" "${JAR_B}"' EXIT

# ---- pretty printing -------------------------------------------------------
# TTY-aware: colors only when stdout is a terminal.
if [ -t 1 ]; then
  C_RESET=$'\033[0m'
  C_BOLD=$'\033[1m'
  C_DIM=$'\033[2m'
  C_CYAN=$'\033[36m'
  C_GREEN=$'\033[32m'
  C_RED=$'\033[31m'
  C_YELLOW=$'\033[33m'
  C_GRAY=$'\033[90m'
else
  C_RESET=''; C_BOLD=''; C_DIM=''; C_CYAN=''; C_GREEN=''; C_RED=''; C_YELLOW=''; C_GRAY=''
fi

pass_count=0
fail_count=0

rule() { printf '%s%s%s\n' "${C_GRAY}" '────────────────────────────────────────────────────────────────────────' "${C_RESET}"; }

section() {
  printf '\n%s%s# %s%s\n' "${C_BOLD}" "${C_CYAN}" "$1" "${C_RESET}"
  rule
}

# call LABEL EXPECTED_STATUS CURL_ARGS...
# - Prints the invocation (redacting cookie values)
# - Captures status + body
# - Pretty-prints the status against the expectation
# - Shows the body (jq if available, raw otherwise, head-trimmed)
call() {
  local label="$1"; shift
  local expected="$1"; shift

  local body_file
  body_file="$(mktemp)"

  printf '%s▶ %s%s\n'   "${C_BOLD}" "${label}"   "${C_RESET}"
  printf '%s  $ curl %s%s\n' "${C_DIM}" "$(printf '%q ' "$@" | sed 's/[[:space:]]*$//')" "${C_RESET}"

  local status
  status="$(curl --silent --output "${body_file}" --write-out '%{http_code}' "$@" || true)"

  local status_color
  if [ "${status}" = "${expected}" ]; then
    status_color="${C_GREEN}"
    pass_count=$((pass_count + 1))
  else
    status_color="${C_RED}"
    fail_count=$((fail_count + 1))
  fi
  printf '  status: %s%s%s (expected %s)\n' "${status_color}" "${status}" "${C_RESET}" "${expected}"

  # Body: jq if it's valid json and jq exists; otherwise head-trimmed raw.
  if [ -s "${body_file}" ]; then
    if command -v jq >/dev/null 2>&1 && jq . "${body_file}" >/dev/null 2>&1; then
      jq --color-output . "${body_file}" | sed 's/^/  /'
    else
      # head: BSD/POSIX have no --bytes long-form; -c is the portable spelling.
      head -c 400 "${body_file}"
      printf '\n'
    fi
  else
    printf '%s  (empty body)%s\n' "${C_GRAY}" "${C_RESET}"
  fi

  rm -f -- "${body_file}"
  printf '\n'
}

# ---- tests -----------------------------------------------------------------

printf '%sChat API smoke test%s\n' "${C_BOLD}" "${C_RESET}"
printf '  API:       %s\n' "${API}"
printf '  username:  %s\n' "${USERNAME}"
printf '  cookiejar: %s\n' "${JAR_A}"

section 'health'
call 'GET /health' 200 \
  --include \
  "${API}/health"

section 'register'
call 'POST /api/auth/register (new user)' 201 \
  --cookie-jar "${JAR_A}" \
  --header 'Content-Type: application/json' \
  --data "{\"username\":\"${USERNAME}\",\"email\":\"${EMAIL}\",\"password\":\"${PASSWORD}\"}" \
  "${API}/api/auth/register"

call 'POST /api/auth/register (duplicate)' 409 \
  --header 'Content-Type: application/json' \
  --data "{\"username\":\"${USERNAME}\",\"email\":\"${EMAIL}\",\"password\":\"${PASSWORD}\"}" \
  "${API}/api/auth/register"

section 'login'
call 'POST /api/auth/login (correct password)' 200 \
  --cookie-jar "${JAR_B}" \
  --header 'Content-Type: application/json' \
  --data "{\"identifier\":\"${USERNAME}\",\"password\":\"${PASSWORD}\"}" \
  "${API}/api/auth/login"

call 'POST /api/auth/login (wrong password)' 401 \
  --header 'Content-Type: application/json' \
  --data "{\"identifier\":\"${USERNAME}\",\"password\":\"wrong\"}" \
  "${API}/api/auth/login"

section '/me (authenticate middleware)'
call 'GET /api/users/me (no cookie)' 401 \
  "${API}/api/users/me"

call 'GET /api/users/me (tampered cookie)' 401 \
  --cookie 'access_token=not.a.valid.jwt' \
  "${API}/api/users/me"

call 'GET /api/users/me (valid cookie)' 200 \
  --cookie "${JAR_B}" \
  "${API}/api/users/me"

section 'refresh rotation + theft detection'
# Snapshot the current refresh cookie so we can replay it after rotation.
OLD_REFRESH="$(awk '$6 == "refresh_token" {print $7}' "${JAR_B}")"

call 'POST /api/auth/refresh (valid)' 200 \
  --cookie "${JAR_B}" --cookie-jar "${JAR_B}" \
  --request POST \
  "${API}/api/auth/refresh"

call 'POST /api/auth/refresh (replay old token)' 401 \
  --cookie "refresh_token=${OLD_REFRESH}" \
  --request POST \
  "${API}/api/auth/refresh"

section 'logout'
call 'POST /api/auth/logout' 200 \
  --cookie "${JAR_B}" \
  --request POST \
  "${API}/api/auth/logout"

# ---- summary ---------------------------------------------------------------
rule
if [ "${fail_count}" -eq 0 ]; then
  printf '%sAll %d checks passed.%s\n' "${C_GREEN}" "${pass_count}" "${C_RESET}"
  exit 0
else
  printf '%s%d passed, %d FAILED.%s\n' "${C_RED}" "${pass_count}" "${fail_count}" "${C_RESET}"
  exit 1
fi
