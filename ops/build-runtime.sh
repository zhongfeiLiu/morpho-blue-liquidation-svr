#!/bin/zsh
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd -- "${0:A:h}" && pwd)"
PROJECT_ROOT="$SCRIPT_DIR/.."
RUNTIME_ROOT="${LIQUIDATOR_RUNTIME_ROOT:-$HOME/Library/Application Support/MorphoBlueLiquidator}"
ESBUILD="$PROJECT_ROOT/node_modules/.pnpm/esbuild@0.25.1/node_modules/esbuild/bin/esbuild"

# Workspace packages resolve through dist/, so bundling before their build can
# silently package stale config, provider, venue, or pricer code.
cd "$PROJECT_ROOT"
pnpm build

mkdir -p "$RUNTIME_ROOT"
temporary_bundle="$(mktemp "$RUNTIME_ROOT/.liquidator.XXXXXX")"
trap 'rm -f "$temporary_bundle"' EXIT

"$ESBUILD" "$PROJECT_ROOT/apps/client/src/script.ts" \
  --bundle \
  --platform=node \
  --format=cjs \
  --target=node22 \
  --outfile="$temporary_bundle" \
  --log-level=warning

chmod 600 "$temporary_bundle"
mv "$temporary_bundle" "$RUNTIME_ROOT/liquidator.cjs"
if [[ ! -f "$RUNTIME_ROOT/.env" || "${REPLACE_RUNTIME_ENV:-false}" == "true" ]]; then
  install -m 600 "$PROJECT_ROOT/.env" "$RUNTIME_ROOT/.env"
else
  echo "Preserving existing runtime .env (set REPLACE_RUNTIME_ENV=true to replace it)"
fi
install -m 700 "$PROJECT_ROOT/ops/runtime-launcher.sh" "$RUNTIME_ROOT/runtime-launcher.sh"
shasum -a 256 "$RUNTIME_ROOT/liquidator.cjs" > "$RUNTIME_ROOT/liquidator.cjs.sha256"
chmod 600 "$RUNTIME_ROOT/liquidator.cjs.sha256"
trap - EXIT
