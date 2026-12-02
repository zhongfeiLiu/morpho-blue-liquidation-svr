#!/bin/zsh
# Public Atlas subscription only. Never source .env or inherit wallet variables.
set -euo pipefail
umask 077
PROJECT="${0:A:h:h}"
cd "$PROJECT"
exec /usr/bin/env -i \
  HOME="$HOME" \
  PATH="/opt/homebrew/opt/node@22/bin:/usr/bin:/bin" \
  LANG="en_US.UTF-8" \
  SVR_MODE="observe" \
  SVR_OUTPUT_DIR="$PROJECT/outputs/svr-public-observer" \
  /opt/homebrew/opt/node@22/bin/node --import tsx \
  "$PROJECT/apps/client/src/svr/observer.ts"
