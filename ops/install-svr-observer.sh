#!/bin/zsh
# Reversible read-only service; no changes to the LIVE liquidator or its .env.
set -euo pipefail
umask 077
LABEL='dev.morpho.svr-public-observer'
PROJECT="${0:A:h:h}"
TARGET="$HOME/Library/LaunchAgents/$LABEL.plist"
DOMAIN="gui/$(id -u)"
OUTPUT="$PROJECT/outputs/svr-public-observer"
case "${1:-}" in
  check)
    /bin/zsh -n "$PROJECT/ops/svr-observer-launcher.sh"
    cd "$PROJECT"
    /usr/bin/env -i HOME="$HOME" PATH="/opt/homebrew/opt/node@22/bin:/usr/bin:/bin" \
      /opt/homebrew/opt/node@22/bin/node --import tsx --input-type=module \
      -e 'await import("./apps/client/src/svr/observer.ts"); console.log("Public observer imports successfully; no wallet loaded.")'
    ;;
  status)
    service="$(/bin/launchctl print "$DOMAIN/$LABEL")"
    printf '%s\n' "$service" | /usr/bin/grep -E 'state =|pid =|last exit code ='
    pid="$(printf '%s\n' "$service" | /usr/bin/awk '$1 == "pid" && $2 == "=" { print $3; exit }')"
    cd "$PROJECT"
    /usr/bin/env -i HOME="$HOME" PATH="/opt/homebrew/opt/node@22/bin:/usr/bin:/bin" \
      /opt/homebrew/opt/node@22/bin/node --import tsx --input-type=module -e '
        import fs from "node:fs";
        import { SVR_OBSERVER } from "./apps/config/src/svrAtlas.ts";
        const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        const ageMs = Date.now() - Date.parse(state.observedAt);
        const healthy = Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= SVR_OBSERVER.staleStatusMs &&
          state.pid === Number(process.argv[2]) && state.running === true && state.gatewayReady === true &&
          state.mode === "observe" && state.tradingEnabled === false && state.privateKeyLoaded === false;
        console.log(JSON.stringify({ ...state, ageMs, status: healthy ? "ok" : "unhealthy" }, null, 2));
        if (!healthy) process.exitCode = 1;
      ' "$OUTPUT/observer-status.json" "$pid"
    ;;
  install)
    "$0" check
    if /bin/launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
      echo 'Already loaded; use uninstall before replacing this service.' >&2; exit 1
    fi
    if [[ -e "$TARGET" ]]; then echo 'Existing plist must be reviewed before replacement.' >&2; exit 1; fi
    /bin/mkdir -p "$OUTPUT" "$HOME/Library/LaunchAgents"
    /usr/bin/python3 - "$TARGET" "$PROJECT" "$OUTPUT" "$LABEL" <<'PY'
import os, plistlib, sys
target, project, output, label = sys.argv[1:]
config = {
    'Label': label,
    # Invoke the same Node binary as the working market observer directly.
    # A launchd-owned shell cannot necessarily read Documents under macOS TCC.
    'ProgramArguments': [
        '/usr/bin/env', '-i', 'HOME=' + os.path.expanduser('~'),
        'PATH=/opt/homebrew/opt/node@22/bin:/usr/bin:/bin', 'LANG=en_US.UTF-8',
        'SVR_MODE=observe', 'SVR_OUTPUT_DIR=' + output,
        '/opt/homebrew/opt/node@22/bin/node', '--import', 'tsx',
        project + '/apps/client/src/svr/observer.ts',
    ],
    'WorkingDirectory': project,
    'RunAtLoad': True, 'KeepAlive': True, 'ThrottleInterval': 30,
    'ExitTimeOut': 10,
    'StandardOutPath': output + '/service.out.log',
    'StandardErrorPath': output + '/service.err.log',
}
with open(target, 'xb') as file: plistlib.dump(config, file)
PY
    /usr/bin/plutil -lint "$TARGET"
    /bin/chmod 644 "$TARGET"
    /bin/launchctl bootstrap "$DOMAIN" "$TARGET"
    /bin/launchctl enable "$DOMAIN/$LABEL"
    echo 'Persistent PUBLIC SVR observer installed. Signing, bids and funding are disabled.'
    ;;
  uninstall)
    if /bin/launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
      /bin/launchctl bootout "$DOMAIN/$LABEL"
    fi
    /bin/rm -f "$TARGET"
    echo 'Public SVR observer uninstalled; recorded reports preserved. LIVE liquidator unchanged.'
    ;;
  *) echo "Usage: $0 check|status|install|uninstall" >&2; exit 2;;
esac
