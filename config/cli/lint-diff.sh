#!/bin/sh
SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd) || exit $?
REPO_ROOT=$(CDPATH='' cd -- "$SCRIPT_DIR/../.." && pwd) || exit $?
REMOTE=$(git rev-parse --symbolic-full-name --abbrev-ref '@{u}' 2>/dev/null) || REMOTE=

BLUE='\033[0;34m'
GREEN='\033[0;32m'
NOCOLOR='\033[0m'
DIM='\033[2m'

blue() {
    printf '%b\n' "${BLUE}$1${NOCOLOR}"
}

green() {
    printf '%b\n' "${GREEN}$1${NOCOLOR}"
}

dim() {
    printf '%b\n' "${DIM}$1${NOCOLOR}"
}

dim "> eslint --config ./eslint.config.mjs [changed files]"
blue "[Lint]${NOCOLOR} checking..."

if [ -z "$REMOTE" ]; then
    if [ -x "$REPO_ROOT/node_modules/.bin/eslint" ]; then
        "$REPO_ROOT/node_modules/.bin/eslint" --config ./eslint.config.mjs --no-warn-ignored -- .
    else
        eslint --config ./eslint.config.mjs --no-warn-ignored -- .
    fi
    RETURN_CODE=$?
else
    TMPFILE=$(mktemp "${TMPDIR:-/tmp}/lint-diff.XXXXXX") || exit $?
    cleanup() {
        rm -f "$TMPFILE"
    }
    trap cleanup 0
    trap 'exit 130' INT
    trap 'exit 143' TERM

    if git diff --diff-filter=d --name-only --relative -z "$REMOTE" -- '*.js' '*.mjs' '*.cjs' '*.ts' '*.mts' '*.cts' > "$TMPFILE" \
        && git ls-files --others --exclude-standard -z -- '*.js' '*.mjs' '*.cjs' '*.ts' '*.mts' '*.cts' >> "$TMPFILE"; then
        if [ ! -s "$TMPFILE" ]; then
            blue "[Lint]${GREEN} DONE."
            exit 0
        fi

        node "$REPO_ROOT/scripts/lint-diff-files.mjs" "$TMPFILE"
        RETURN_CODE=$?
    else
        RETURN_CODE=$?
    fi
fi

if [ "$RETURN_CODE" -eq 0 ]; then
    blue "[Lint]${GREEN} DONE."
else
    exit "$RETURN_CODE"
fi
