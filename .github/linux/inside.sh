#!/usr/bin/env bash
set -euo pipefail
grep '^PRETTY_NAME=' /etc/os-release
getconf GNU_LIBC_VERSION
node --version
test "$(node -p 'require("node:os").homedir()')" = "$PWD"
if [[ $1 == regression ]]; then
  cd /opt/repo
  export AGY_TEST_TLS_DIR=/opt/tools/certificate
  export NODE_EXTRA_CA_CERTS="$AGY_TEST_TLS_DIR/cert.pem"
  node --no-warnings --test --test-concurrency=1 --test-reporter=tap \
    tests/{bridge-lifecycle,bridge-handoff,bridge-routing,session-controls,summary-bridge,integration}.test.mjs \
    | tee /tmp/regression.tap
  # Only the Windows migration check is platform-specific in this suite.
  grep -Eq '^ok [0-9]+ - Windows migration .* # SKIP' /tmp/regression.tap
  grep -qx '# skipped 1' /tmp/regression.tap
  exit 0
fi

export GEMINI_HOME="$PWD/.gemini"
export SPINE_SHADOW_DIR="$GEMINI_HOME/compaction-spine"
export PLUGIN_ROOT="$GEMINI_HOME/config/plugins/agy-live-compact"
unit=agy-live-compact-bridge.service
suite=/opt/repo/.github/linux
export SYSTEMD_UNIT_PATH="$PWD/manager:$XDG_CONFIG_HOME/systemd/user:/usr/lib/systemd/user:/lib/systemd/user"
export SYSTEMD_LOG_TARGET=console
mkdir -p manager
trap 'for log in manager.log wire.log; do if [[ -f $log ]]; then tail -35 "$log"; fi; done' ERR

manager_start() {
  /usr/lib/systemd/systemd --user --unit=agy-test.target >> manager.log 2>&1 &
  manager_pid=$!
  for i in {1..60}; do
    if [[ -S "$XDG_RUNTIME_DIR/systemd/private" ]] &&
       [[ $(systemctl --user show agy-test.target -p FragmentPath --value) == "$PWD/manager/agy-test.target" ]]; then
      return
    fi
    sleep .1
  done
  tail -35 manager.log
  return 1
}

manager_stop() {
  systemctl --user exit
  wait "$manager_pid"
}

if command -v systemctl >/dev/null; then
  systemctl --version | head -1
  command -v systemd-notify
  printf '%s\n' '[Unit]' 'Description=Isolated test' 'DefaultDependencies=no' 'Wants=default.target' > manager/agy-test.target
  cat > manager/agy-wire.service <<'UNIT'
[Service]
Type=oneshot
WorkingDirectory=%h
Environment=SPINE_SHADOW_DIR=%h/.gemini/compaction-spine
ExecStart=/bin/sh -c '/opt/tools/node /opt/repo/.github/linux/wire.mjs > wire.log 2>&1'
UNIT
  manager_start
  export EXPECTED_LOGIN=systemd
else
  export EXPECTED_LOGIN=xdg
  printf '%s\n' '# Original file' 'export SAVED_VALUE=kept' > .profile
fi

agy --version
(cd /opt/repo
 agy plugin install .)
test -f "$PLUGIN_ROOT/dist/agy-live-compact.mjs"
mkdir -p "$SPINE_SHADOW_DIR"
cat > "$SPINE_SHADOW_DIR/settings.json" <<'JSON'
{
  "codeAssistUpstream": "http://127.0.0.1:37856",
  "geminiApiUpstream": "http://127.0.0.1:37856",
  "upstreamProxy": "direct",
  "billingMode": "metered",
  "minTokens": 3000,
  "chunkMin": 600,
  "keepRounds": 1,
  "keepRoundTokens": 3000,
  "stageFold": false
}
JSON
node "$suite/panel.mjs" enable
if [[ $EXPECTED_LOGIN == systemd ]]; then
  systemctl --user is-active "$unit"
  systemctl --user show-environment | grep '^CLOUD_CODE_URL='
  manager_stop
  manager_start
  for i in {1..90}; do
    if systemctl --user is-active --quiet "$unit"; then break; fi
    sleep .15
  done
  systemctl --user is-active "$unit"
  systemctl --user start agy-wire.service
  cat wire.log
else
  test -f .config/autostart/agy-live-compact-bridge.desktop
  printf '%s\n' '# User edit' >> .profile
  /bin/sh -c '. ./.profile
    test "$SAVED_VALUE" = kept && exec /opt/tools/node /opt/repo/.github/linux/wire.mjs'
fi

check_removed() {
  node "$suite/panel.mjs" "$1"
  if [[ $EXPECTED_LOGIN == systemd ]]; then
    local exported
    exported=$(systemctl --user show-environment)
    [[ "$exported" != *CLOUD_CODE_URL=* ]]
  else
    test "$(cat .profile)" = "$(printf '%s\n' '# Original file' 'export SAVED_VALUE=kept' '# User edit')"
  fi
}
agy plugin disable agy-live-compact
check_removed paused
agy plugin enable agy-live-compact
node "$suite/panel.mjs" resume
agy plugin uninstall agy-live-compact
check_removed off
if [[ $EXPECTED_LOGIN == systemd ]]; then manager_stop; fi
echo 'Login lifecycle PASS'
