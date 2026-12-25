#!/bin/bash
# SessionStart hook: makes the agent's zsh behave the way agents expect. Applies to every Bash call, subagents included.
#  - NO_NOMATCH: `grep --include=*.ts` and `ls foo*` no longer abort with "no matches found" (253 real failures, mostly unnoticed)
#  - NO_EQUALS:  `echo ===` no longer fails with "== not found"
#  - .claude/bin/timeout: macOS has no `timeout`; appended to PATH so a real one still wins
[ -n "$CLAUDE_ENV_FILE" ] || exit 0
BIN="$(cd "$(dirname "$0")/../bin" 2>/dev/null && pwd)"
{
  echo '[ -n "$ZSH_VERSION" ] && setopt NO_NOMATCH NO_EQUALS'
  [ -n "$BIN" ] && printf 'case ":$PATH:" in *":%s:"*) ;; *) export PATH="$PATH:%s" ;; esac\n' "$BIN" "$BIN"
} >> "$CLAUDE_ENV_FILE"
exit 0
