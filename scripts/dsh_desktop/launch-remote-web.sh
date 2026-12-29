set -eu
umask 077
pilot_root="${base:?}"
runtime="$pilot_root/runtime"
test "$(realpath "$pilot_root")" = "$pilot_root"
test -O "$pilot_root"
test "$(stat -c %a "$pilot_root")" = 700
node="$runtime/node-v24.22.3-linux-x64/bin/node"
dsh="$runtime/app/node_modules/@deepseek-ai/dsh/lib/bin.js"
test -x "$node"
test -f "$dsh"
mkdir -p "$pilot_root/catalog" "$pilot_root/ledger" "$pilot_root/preview-workspace"
export PATH="$runtime/node-v24.22.3-linux-x64/bin:$runtime/app/node_modules/.bin:$HOME/.local/bin:$PATH"
if [ -d "$pilot_root/agy/bin" ]; then
    export PATH="$pilot_root/agy/bin:$PATH"
fi
export DSH_HOME="$pilot_root/dsh-home" TMPDIR="$pilot_root/tmp"
export DSH_HISTORY_CATALOG_CONFIG="$pilot_root/catalog/config.json"
export DSH_USAGE_LEDGER_DIRECTORY="$pilot_root/ledger"
export CODINGNS_AUTOMATIC_TURN_DB="$runtime/automatic-turns.sqlite"
export DSH_TELEMETRY_DISABLED=1 AGY_CLI_DISABLE_AUTO_UPDATE=true
subscription_route() {
    case "$1" in
        proxy) test "$2" -ge 1024 && test "$2" -le 65535 || return 1
               printf 'http://127.0.0.1:%s' "$2" ;;
        disabled|direct) printf '%s' "$1" ;;
        *) return 1 ;;
    esac
}
CODINGNS_CODEX_PROXY="$(subscription_route "${DSH_CODEX_MODE:-proxy}" "$codexPort")"
CODINGNS_ANTIGRAVITY_PROXY="$(subscription_route "${DSH_AGY_MODE:-proxy}" "$agyPort")"
export CODINGNS_CODEX_PROXY CODINGNS_ANTIGRAVITY_PROXY
unset DSH_PROJECT_BINDINGS
export XDG_CACHE_HOME="$runtime/cache" XDG_STATE_HOME="$runtime/state"
unset DEEPSEEK_API_KEY OPENAI_API_KEY GEMINI_API_KEY GOOGLE_API_KEY
cd "$pilot_root/preview-workspace"
set -C
printf '%s\n' "$$" > "$runtime/web.pid"
set +C
exec "$node" "$dsh" --profile web --host 127.0.0.1 --port "$port" --no-open > "$runtime/web-startup.private.log" 2>&1
