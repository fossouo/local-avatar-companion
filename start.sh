#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
if [ "${1:-}" = "--self-test" ]; then
  shift
  exec python3 -IB -c 'import sys; sys.path.insert(0, "."); import verify; sys.exit(verify.run())' "$@"
fi
if [ -f models/gnm_openxr_head.npz ] && { [ ! -f web/head.bin ] || [ ! -f web/head.json ]; }; then
  python3 -IB export_head.py
fi
exec python3 -IB server.py "$@"
