---
category: Fixed
---

Claude Code no longer stops recording to Delta once the plugin's saved state
outgrows the 4 MiB store Claude Code gives each plugin. Delta keeps each
session's state in files of its own, moves what earlier versions saved into
them, and removes the state of sessions Claude Code can no longer resume.
Only one Claude process records a session at a time.
