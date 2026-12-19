#!/bin/sh
set -eu

if [ "${1:-}" = "make" ] && ! command -v make >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y --no-install-recommends make
  rm -rf /var/lib/apt/lists/*
fi

exec "$@"
