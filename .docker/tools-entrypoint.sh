#!/bin/sh
set -eu

workspace_uid="$(stat -c '%u' /workspace)"
workspace_gid="$(stat -c '%g' /workspace)"

if [ "${1:-}" = "make" ] && ! command -v make >/dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update
  apt-get install -y --no-install-recommends make
  rm -rf /var/lib/apt/lists/*
fi

# Run toolchain commands as the checkout owner so bind-mount writes stay host-owned.
if [ "$(id -u)" = "0" ] && [ "$workspace_uid" != "0" ]; then
  home_dir=/tmp/pi-kit-home
  cache_dir=/tmp/pi-kit-npm-cache
  mkdir -p "$home_dir" "$cache_dir"
  chown "$workspace_uid:$workspace_gid" "$home_dir" "$cache_dir"
  if ! awk -F: -v uid="$workspace_uid" '$3 == uid { found = 1 } END { exit !found }' /etc/passwd; then
    printf 'pi-kit:x:%s:%s:pi-kit:%s:/bin/sh\n' \
      "$workspace_uid" "$workspace_gid" "$home_dir" >> /etc/passwd
  fi
  if ! awk -F: -v gid="$workspace_gid" '$3 == gid { found = 1 } END { exit !found }' /etc/group; then
    printf 'pi-kit:x:%s:\n' "$workspace_gid" >> /etc/group
  fi
  if setpriv --reuid=0 --regid=0 --clear-groups true >/dev/null 2>&1; then
    exec setpriv --reuid="$workspace_uid" --regid="$workspace_gid" --clear-groups \
      env HOME="$home_dir" NPM_CONFIG_CACHE="$cache_dir" \
      GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0=/workspace \
      "$@"
  fi
  exec su-exec "$workspace_uid:$workspace_gid" \
    env HOME="$home_dir" NPM_CONFIG_CACHE="$cache_dir" \
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0=/workspace \
    "$@"
fi

exec "$@"
