---
name: threads
description: Search, read, and inspect Delta threads, or trace files and lines back to the threads that wrote them.
---

# Delta threads

Use Zed's `delta` CLI for thread history and file attribution. Check `delta thread --help` first: `delta` on `PATH` may instead be the git-delta diff pager, or may be missing. If needed, use the installed CLI at:

- macOS: `~/Applications/Delta.app/Contents/MacOS/delta` or `/Applications/Delta.app/Contents/MacOS/delta`.
- Linux: `~/.local/delta.app/bin/delta`.
- Windows: `bin\delta.exe` under `InstallFolder` in `Software\Zed Industries\Delta` (HKCU or HKLM).

Use the resolved executable in place of `delta` below.

## Trace file history

- `delta blame <file>` attributes lines to their writing threads. Add `-L START,END` for 1-based inclusive lines, `--revision <rev>` for a committed revision, or `--json=v2` for structured output.
- `delta thread search 'wrote:<path>'` finds threads that wrote a file; `delta thread search 'wrote:<path>#L40-L60'` narrows this to current lines 40–60.

## Find and read threads

- `delta thread search <query>` searches threads. Qualifiers include `repo:`, `from:` (author, such as `from:me`), `body:` (local search only), and `wrote:`.
- `delta thread show <thread> --format summarize` gives an overview. Use `--format messages --messages 1-20` for a message range or `--format comments` for comments.
- `delta thread tree <thread>` shows a thread's place in its tree.
- `delta thread ask --from 'wrote:<path>' '<question>'` asks a focused question across matching threads.

See `delta <subcommand> --help` for full flags and options.
