---
category: Added
---

You can now share a Claude Code session started outside a Git checkout, such as
a folder holding several repositories. `/delta-share` syncs the conversation and
asks which team to use when you're in several. Add a repository's checkout to
the thread with `/delta add <path>`, and stop syncing one with
`/delta remove <path>`. A fork of such a session syncs only its conversation
until you add checkouts to it.

Delta no longer adds a checkout whose Delta settings name a different team than
the thread's, whether you add it with `/delta add` or `/add-dir`.
