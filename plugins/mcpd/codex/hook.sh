#!/bin/sh
# Codex runs this at each hook event, with the event as JSON on standard input.
event=$(cat)
case $event in
  *'"PostModelRequest"'*'"failed"'* | *'"failed"'*'"PostModelRequest"'*) ;;
  *'"PostModelRequest"'*) exit 0 ;;
esac
if command -v node >/dev/null 2>&1; then
  printf '%s' "$event" | node "${PLUGIN_ROOT}/codex/hook.js"
  exit 0
fi
case $event in
  *'"SessionStart"'*)
    echo '{"systemMessage":"mcpd needs Node.js 20 or newer to record this session. Install it and start Codex again."}'
    ;;
esac
