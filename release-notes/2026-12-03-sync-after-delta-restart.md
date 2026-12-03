---
category: Fixed
---

A shared Claude Code session now resumes syncing on its own after Delta updates
or restarts. It no longer says the folder is attached to a different Delta
thread, and it no longer waits for a prompt or `/delta-share`. The transcript
says "Syncing interrupted. Reconnecting…" and then "Syncing resumed.", and the
band shows `Reconnecting` in between. A Delta command that doesn't
answer in time now says Delta didn't answer, instead of asking you to reinstall
the Delta CLI.
