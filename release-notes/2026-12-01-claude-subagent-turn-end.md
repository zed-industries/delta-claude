---
category: Fixed
---

Delta for Claude Code no longer fails a subagent's turn end when part of
recording it fails. It reports the failure and finishes the rest of the run's
cleanup, instead of Claude reporting that the plugin's hook was skipped.
