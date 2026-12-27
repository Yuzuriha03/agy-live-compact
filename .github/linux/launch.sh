#!/usr/bin/env bash
set -euo pipefail
mode=$1
if [[ $mode == login || $mode == regression ]]; then
  base="$RUNNER_TEMP/agy-dist"
  # Run a dedicated user manager in the runner's delegated cgroup. Only this
  # subtree is writable. The system bus and the runner's home are not mounted.
  exec sudo systemd-run --collect --quiet --wait --pipe --property=Delegate=yes \
    --property=PrivateNetwork=yes --property=RuntimeMaxSec=360 --uid="$(id -u)" --working-directory="$base" \
    /bin/bash "$base/repo/.github/linux/launch.sh" sandbox "$mode" "$GITHUB_WORKSPACE/node_modules"
fi

test "$mode" = sandbox
uid=$(id -u)
profile=$(getent passwd "$uid" | cut -d: -f6)
cg="/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)"
test "$uid" != 0
test -w "$cg"
[[ "$profile" == /home/* ]]
mkdir -m700 -p "$2/run"
exec bwrap --unshare-user --unshare-pid --unshare-uts --unshare-ipc --die-with-parent --new-session \
  --ro-bind "$PWD/root" / --ro-bind /sys /sys --bind "$cg" "$cg" --proc /proc --dev /dev --tmpfs /dev/shm \
  --tmpfs /tmp --tmpfs /run --dir /run/systemd/system --bind "$PWD/$2/run" "/run/user/$uid" \
  --ro-bind "$PWD/passwd" /etc/passwd --ro-bind "$PWD/group" /etc/group --ro-bind "$PWD/machine-id" /etc/machine-id \
  --bind "$PWD/$2" "$profile" --ro-bind "$PWD/tools" /opt/tools --ro-bind "$PWD/repo" /opt/repo \
  --ro-bind "$3" /opt/repo/node_modules --chdir "$profile" \
  --setenv PATH /opt/tools:/usr/local/bin:/usr/bin:/bin --setenv LANG C.UTF-8 \
  --setenv XDG_RUNTIME_DIR "/run/user/$uid" --setenv XDG_CONFIG_HOME "$profile/.config" \
  --unsetenv DBUS_SESSION_BUS_ADDRESS --unsetenv NOTIFY_SOCKET \
  /bin/bash /opt/repo/.github/linux/inside.sh "$2"
