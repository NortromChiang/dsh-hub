#!/bin/zsh
# Keep the registered path for the desktop profile.
set -eu
target="${0:A:h:h}/dsh-hub/scripts/open_dsh_usage.command"
[[ "${target:A}" == "$target" && -O "$target" && -x "$target" ]] || exit 1
exec /bin/zsh "$target" "$@"
