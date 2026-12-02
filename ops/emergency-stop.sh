#!/bin/zsh
set -euo pipefail

LABEL="${LIQUIDATOR_LABEL:-dev.morpho.liquidator}"
PLIST="${LIQUIDATOR_PLIST_PATH:-$HOME/Library/LaunchAgents/$LABEL.plist}"
SOURCE_ENV="${LIQUIDATOR_SOURCE_ENV_PATH:-./.env}"
RUNTIME_ENV="${LIQUIDATOR_RUNTIME_ENV_PATH:-$HOME/Library/Application Support/MorphoBlueLiquidator/.env}"
LAUNCHCTL="${LIQUIDATOR_LAUNCHCTL_BIN:-launchctl}"

# Editing a config file only affects the next launch. bootout is the action
# that stops the currently running process, so both results must be verified.
service_stopped=false
bootout_output=""
if bootout_output=$("$LAUNCHCTL" bootout "gui/$(id -u)" "$PLIST" 2>&1); then
  service_stopped=true
  echo "LaunchAgent stopped."
else
  bootout_status=$?
  if [[ "$bootout_output" == *"No such process"* || \
        "$bootout_output" == *"Could not find specified service"* || \
        "$bootout_output" == *"service not found"* ]]; then
    service_stopped=true
    echo "LaunchAgent was already not loaded."
  else
    echo "Failed to stop LaunchAgent (exit $bootout_status): $bootout_output" >&2
  fi
fi

config_disabled=true
config_files=0
for env_file in "$SOURCE_ENV" "$RUNTIME_ENV"; do
  if [[ -f "$env_file" ]]; then
    config_files=$((config_files + 1))
    if ! /usr/bin/sed -i '' \
      's/^[[:space:]]*LIVE_TRADING[[:space:]]*=.*$/LIVE_TRADING=false/' "$env_file"; then
      echo "Failed to update trading configuration: $env_file" >&2
      config_disabled=false
      continue
    fi
    if ! chmod 600 "$env_file"; then
      echo "Failed to secure trading configuration: $env_file" >&2
      config_disabled=false
      continue
    fi
    if ! /usr/bin/grep -Eq '^LIVE_TRADING=false$' "$env_file"; then
      echo "Could not verify LIVE_TRADING=false in $env_file" >&2
      config_disabled=false
    fi
  fi
done

if (( config_files == 0 )); then
  echo "No trading configuration file was found; LIVE_TRADING=false cannot be verified." >&2
  config_disabled=false
fi

if [[ "$service_stopped" == true && "$config_disabled" == true ]]; then
  echo "Liquidator stopped; LIVE_TRADING=false verified."
  exit 0
fi

echo "Emergency stop incomplete; investigate the errors above." >&2
exit 1
