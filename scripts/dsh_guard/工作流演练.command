#!/bin/zsh
set -eu
cd "${0:A:h}/../../.."
export TMPDIR="$PWD/_tmp" PYTHONDONTWRITEBYTECODE=1
exec /usr/bin/python3 -B dsh-hub/scripts/dsh_guard/workflows_demo.py "$@"
