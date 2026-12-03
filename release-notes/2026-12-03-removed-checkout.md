---
category: Fixed
---

A shared Claude Code session keeps syncing after its checkout folder is removed or
moved. When a worktree Claude entered is removed without ExitWorktree, the next
prompt moves the session back to the checkout it came from. When that checkout is
gone too, `/delta-share` from the folder you work in now syncs that folder instead
of refusing.
