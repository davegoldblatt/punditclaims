#!/usr/bin/env bash
# The bot's X OAuth 2.0 token bundle (access_token + rotating refresh_token),
# kept in private Cloudflare R2 storage, never in git, logs, or the public
# digest branch. Follows the same pattern as scripts/ci/codex-login.sh.
#
#   scripts/ci/x-login.sh fetch [--optional]
#       Download s3://robots-private/logins/pundit-x/oauth2.json to
#       $RUNNER_TEMP/x-oauth/oauth2.json and export PC_X_TOKEN_FILE.
#       With --optional, exits 0 without exporting if the object does not exist
#       yet (so digest/dry-run skip cleanly before first authorization).
#   scripts/ci/x-login.sh save
#       Upload the local token file back to R2 if it changed, refusing to write
#       a file that has no refresh_token.
#
# Needs R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and R2_ENDPOINT in this step's
# environment only. Every workflow job that touches this token MUST sit in the
# shared `pundit-x-oauth` concurrency group so overlapping runs cannot lose a
# rotated refresh token.
set -euo pipefail
mode="${1:?fetch or save}"
opt="${2:-}"
dir="${PC_X_TOKEN_DIR:-${RUNNER_TEMP:-/tmp}/x-oauth}"
file="${PC_X_TOKEN_FILE:-$dir/oauth2.json}"
key="${PC_X_R2_KEY:-s3://robots-private/logins/pundit-x/oauth2.json}"
export AWS_ACCESS_KEY_ID="${R2_ACCESS_KEY_ID:?}" AWS_SECRET_ACCESS_KEY="${R2_SECRET_ACCESS_KEY:?}" AWS_DEFAULT_REGION=auto
export AWS_RETRY_MODE=standard AWS_MAX_ATTEMPTS=10
s3() { aws s3 "$@" --endpoint-url "${R2_ENDPOINT:?}" --only-show-errors; }

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

check_refresh() {
  node --no-warnings -e '
    const fs = require("node:fs");
    const d = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    if (typeof d.refresh_token !== "string" || !d.refresh_token.trim()) {
      console.error("x-login: token file has no refresh_token");
      process.exit(1);
    }
  ' "$1"
}

case "$mode" in
  fetch)
    mkdir -p "$dir" && chmod 700 "$dir"
    if [ "$opt" = "--optional" ]; then
      if ! aws s3api head-object --bucket robots-private --key "${key#s3://robots-private/}" --endpoint-url "${R2_ENDPOINT:?}" >/dev/null 2>"$dir/.head.err"; then
        if grep -qE '\(404\)|Not Found' "$dir/.head.err"; then
          echo "x-login: no stored OAuth 2.0 token in R2 yet"
          exit 0
        fi
        cat "$dir/.head.err" >&2
        exit 1
      fi
    fi
    s3 cp "$key" "$file"
    chmod 600 "$file"
    check_refresh "$file"
    sha256_file "$file" > "$dir/.fetched"
    if [ -n "${GITHUB_ENV:-}" ]; then
      echo "PC_X_TOKEN_FILE=$file" >> "$GITHUB_ENV"
    fi
    echo "x-login: fetched token bundle"
    ;;
  save)
    [ -f "$file" ] || { echo "x-login: no local token file to save"; exit 0; }
    now=$(sha256_file "$file")
    if [ "$now" = "$(cat "$dir/.fetched" 2>/dev/null || true)" ]; then
      echo "x-login: token bundle unchanged"
      exit 0
    fi
    check_refresh "$file"
    s3 cp "$file" "$key"
    printf '%s\n' "$now" > "$dir/.fetched"
    echo "x-login: rotated token bundle saved to R2"
    ;;
  *)
    echo "usage: $0 fetch [--optional] | save" >&2
    exit 2
    ;;
esac
