#!/bin/zsh
set -euo pipefail

SCRIPT_DIR="$(cd -- "${0:A:h}" && pwd)"
PROJECT_ROOT="$SCRIPT_DIR/.."
export PATH="/opt/homebrew/opt/node@22/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"

cd "$PROJECT_ROOT"
exec /opt/homebrew/opt/node@22/bin/pnpm liquidate
