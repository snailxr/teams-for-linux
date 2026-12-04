#!/usr/bin/env bash
# Launch the dev build with X11 ozone so window controls (min/max/close) show on Wayland.
cd "$(dirname "$0")" || exit 1

# Teams Bridge (custom feature): localhost HTTP bridge so Claude Code can read the
# open conversation and drop a draft into the compose box. Env vars you can toggle:
#   TFL_BRIDGE=1             REQUIRED to start the bridge (comment out to disable it)
#   TFL_BRIDGE_ALLOW_SEND=1  allow POST /send to click Post. Outward-facing — a sent
#                            message is only deletable by hand. Comment out = draft-only.
#   TFL_BRIDGE_PORT=8790     port the bridge listens on (127.0.0.1 only)
export TFL_BRIDGE=1
export TFL_BRIDGE_ALLOW_SEND=1        # comment out for draft-only (safer)
# export TFL_BRIDGE_PORT=8790

exec ./node_modules/.bin/electron ./app --ozone-platform=x11 --trace-warnings "$@"
