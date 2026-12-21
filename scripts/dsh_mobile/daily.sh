#!/bin/bash
# Registered local daily entrypoint. The private bridge never enters this repository.
set -eu
umask 077
here="$(cd "$(dirname "$0")" && pwd -P)"
exec /usr/bin/python3 -I -B "$here/daily.py" "$@"
