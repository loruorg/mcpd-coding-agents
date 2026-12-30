#!/bin/sh
# Codex runs this at each hook event, with the event as JSON on standard input.
if command -v node >/dev/null 2>&1; then
  exec node "${PLUGIN_ROOT}/codex/hook.js"
fi
if grep -q '"SessionStart"'; then
  echo '{"systemMessage":"mcpd needs Node.js 20 or newer to record this session. Install it and start Codex again."}'
fi
