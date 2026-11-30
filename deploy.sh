#!/usr/bin/env bash
# Update Vexto Pulse on the Pi: pull, install, build, restart.
# The checker timer is paused while dist/ is rebuilt, so no check runs a half-written build.
set -euo pipefail
cd "$(dirname "$0")"

git pull --ff-only

sudo systemctl stop vexto-pulse-checker.timer
# Start the timer again however the script ends, so a failed build never stops monitoring.
trap 'sudo systemctl start vexto-pulse-checker.timer' EXIT
# Let a check that's already running finish.
while systemctl is-active --quiet vexto-pulse-checker.service; do sleep 1; done

npm ci
npm run build
sudo systemctl restart vexto-pulse-web
sudo systemctl start vexto-pulse-checker.timer
trap - EXIT
systemctl --no-pager --lines=0 status vexto-pulse-web vexto-pulse-checker.timer
