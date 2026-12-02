---
category: Added
---

You can now run `/delta-share` from outside Git, such as a folder that holds
several repos. Delta syncs the conversation without syncing any checkouts.

To share the session and a checkout in one step, run `/delta-share <path>`.
Use `/delta-attach <path>` to add another checkout, or `/delta-detach <name-or-path>`
to remove one from the thread without deleting local files. If the session
isn't syncing yet, `/delta-attach` opens the share dialog first.

A fork of a session started outside Git syncs just its conversation until you
attach a checkout. Delta won't add a checkout configured for a different team
than the thread's, whether you use `/delta-attach` or `/add-dir`.
