#!/bin/bash
# PreToolUse guard for Bash commands. The rules live in guard-bash.mjs (same folder).
# Managed centrally in the workspace root .claude/hooks/; synced to repos by harness/sync.sh.
# Exit 2 = block (stderr is shown to the agent). Exit 0 = allow. If node or the rules are missing or crash: block, never silently allow.
command -v node >/dev/null 2>&1 || { echo "BLOCKED by harness guard: node is not on PATH, so commands cannot be checked. Tell the user." >&2; exit 2; }
node "$(dirname "$0")/guard-bash.mjs"; rc=$?
[ "$rc" -eq 0 ] && exit 0
[ "$rc" -eq 2 ] || echo "BLOCKED by harness guard: the guard itself failed (exit $rc), so commands cannot be checked. Tell the user." >&2
exit 2
