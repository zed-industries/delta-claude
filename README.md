# Delta for Claude Code

[Delta](https://delta.dev) gives every agent thread a URL. With this plugin, your
Claude Code sessions are recorded to Delta along with the Git checkout they work
in. Anyone on your team can then open the thread and join it, from their
own Claude Code session, from [delta.dev](https://delta.dev), or from the Delta app.

## Installation

You need Claude Code **2.1.303 or newer**. Older versions show a warning but are
not blocked. Inside Claude Code, add the marketplace:

```text
/plugin marketplace add zed-industries/delta-claude
```

Then install the plugin:

```text
/plugin install delta@zed-industries
```

The plugin uses the `delta` CLI. If it isn't installed on macOS, Linux, or Windows, the
plugin installs it the first time you set up syncing, share, or join, and Delta
offers to open your browser to sign in. You don't need to open the Delta app first.
When Delta is missing on Windows, setup first asks you in Claude whether to install it.
Only choosing **Install Delta** downloads and runs the official stable installer for your native architecture.
Choosing **Not now** leaves it uninstalled; retry setup, share, or join when ready, or install from [delta.dev](https://delta.dev).
It uses the installer's default scope; approve a Windows permission prompt if one
appears. If Windows requires a restart, restart before retrying setup. The plugin
finds the installed CLI through the registry, without requiring a PATH refresh.
Background discovery never installs Delta.

At startup the plugin checks an existing Delta installation for updates in the
background, with a ten-second budget. It notifies you when an update is available;
it never installs updates or opens a browser as part of this check. A failed check
does not stop syncing or sharing.

Run `/delta update` to update the installed Delta app and CLI.
A running Delta app, including the one serving synced and shared sessions,
restarts to install the update; those sessions briefly disconnect and reconnect
on their own, and an app that had a window reopens. On Windows, the installer runs
after the Delta CLI exits, and the command waits up to ten more minutes for it;
approve the Windows prompt if one appears. If Windows reports that a restart is
required, restart Windows before using Delta. If the installer outlasts the wait,
it keeps running; let it finish, then run `delta update --check` before retrying.
Download and installation progress appears in the transcript
while the command runs. This does not update the Claude plugin itself.
The startup notice offers this command only when the CLI can install the update.
Otherwise, follow the CLI's platform-specific instructions: for example, run the
Windows installer, or update a package-managed installation through its package
manager. Older CLIs that lack the update command point to [delta.dev](https://delta.dev).

### Plugin updates

At startup and hourly, the plugin checks GitHub for a newer release of itself,
even when the marketplace's auto-update is off. When there is one, the status
band offers **Update**, **Later** (24 hours) and **Mute**; nothing installs
without your action. In a terminal, updating reloads plugins right away
(`/reload-plugins --force`, which reloads every enabled plugin). Desktop may
apply the update when the session is idle; otherwise start a new Code session.

- `/delta-plugin-update` updates the plugin; `/delta-plugin-update check` only
  checks.
- `/delta-plugin-update notifications off` (or `on`) turns the background checks
  and notices off.

Both also work as `/delta plugin-update …`, and the `/delta` menu offers them
under **More actions**. One check an hour is shared by every session.

Installs follow the marketplace branch they were added from (`main`, or
`develop` with `#develop`); local copies, other sources and other refs are left
alone. Checks need a standalone `claude` CLI (2.1.303 or newer) on PATH, and
don't run in headless sessions or when
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set.

If your installed plugin predates the updater, refresh the marketplace and update
once from your shell. For a project or local installation, run it from that
project with `--scope project` or `--scope local`. Then run `/reload-plugins`, or
start a new Desktop Code session.

```sh
claude plugin marketplace update zed-industries && claude plugin update delta@zed-industries --scope user
```

## Usage

### Setup

Run `/delta-setup` in a repository to choose its team and which sessions sync:

- **Private sync**: every new session syncs, and only you can see it until you
  share it.
- **Team sharing**: every new session syncs and is shared with your team.
- **Manual**: a session syncs only when you run `/delta-share`.

Setup can create a team and invite teammates by email. It saves your choice to
`.delta/settings.json` and keeps that file out of Git, since the choice is yours.

The plugin offers setup once per repository: right after you install it, or the
first time you start a session in a repository that isn't set up yet.

If automatic sync needs you to sign in, an interactive session asks before opening
your browser. If Delta's terms still need accepting, it offers to open them too.
You can keep working while you finish; that same session then syncs, including
messages recorded while it waited. To stop waiting, run `/delta-share` again.
Headless sessions never open a browser.

### Sharing

`/delta-share` asks who should see the session: your Delta organization, just you,
or people you name by email address. `/delta-share ada@example.com` invites them directly.
`/delta-unshare` makes the current thread private without stopping sync. People
invited explicitly retain access.

`/delta pause` pauses Delta for the current session. It first sends what it
recorded, then stops recording the conversation and syncing its checkout, and it
stays paused if you resume the session. Who can see the thread doesn't change.
`/delta-share` syncs it again in the same thread and adds what was said meanwhile,
unless Claude compacted the conversation in between. A session that joined a thread
with `/delta-join` can't be paused, since it works in the thread's folder.

A session you start in a Delta thread's own checkout, such as a terminal opened
in a desktop thread's folder, asks at its start how to work there:

- **Continue as a subthread** records the conversation as a subthread of that
  thread, visible to whoever can see it. Claude moves to its own checkout of the
  same files, which stay in sync with the thread's.
- **Don't sync this session** records nothing. Files changed in that folder still
  sync to the thread, as any change there does.

`/delta-share` in such a session offers the subthread instead of a thread of its
own, bringing the conversation so far with it.

### Commands

Each command also works as `/delta <command>`, such as `/delta share`. `/delta` on
its own opens a menu of these actions.

| Command | Description |
| --- | --- |
| `/delta-share [<path> or <email>…]` | Share the current session, optionally attaching a checkout or inviting people by email |
| `/delta-unshare` | Make the current thread private while keeping sync and explicit invitations |
| `/delta-attach <path>` | Add a Git checkout to this Delta thread |
| `/delta-detach [<name-or-path>]` | Remove an added checkout without deleting local files, or list added checkouts |
| `/delta-join <link>` | Join a shared thread in a fresh session, in the thread's checkout |
| `/delta-setup` | Choose this repository's team and which sessions sync |
| `/delta-update` | Update the installed Delta app and CLI |
| `/delta-plugin-update [check \| notifications on\|off]` | Update the Claude Code plugin and reload, check its version, or control update notifications |
| `/delta-org list` | List your Delta organizations |
| `/delta-org current` | Show the selected organization |
| `/delta-org switch <ID>` | Select a different organization |
| `/delta-org invite <email>…` | Invite people to the selected organization |
| `/delta-org manage` | Open the selected organization's members page on the dashboard |

Sharing and joining need an interactive Claude Code terminal or Desktop Code tab.
In Desktop, `/delta-join` opens a new Code session in the thread's first worktree.
Desktop doesn't let the plugin add the thread's other worktrees, so the transcript
gives the `/add-dir` command to run for each, on joining and when one is attached later.

While a session is syncing, accepting `/add-dir` in Claude automatically adds
the Git checkout and its local changes to the Delta thread. Anyone who can
access the thread can see the added worktree. If Delta can't sync the checkout,
it says so and Claude can still use the directory. Startup `--add-dir` is not
recorded by Delta.

A session started outside any Git checkout, such as a folder holding several
repositories, can be shared too: `/delta-share` syncs its conversation without a
checkout, and asks which team to use when you're in several. `/delta-attach <path>`
adds the Git checkout at `<path>` to the thread of any syncing session, without
changing which directories Claude can use. If the session isn't syncing yet,
`/delta-attach <path>` starts the share dialog first. `/delta-share <path>` also
shares first and attaches the checkout once sharing succeeds. Use `./` before
a folder name containing `@` so `/delta-share` doesn't read it as an email
address. Relative paths are resolved from Claude's working directory. Resuming
the session mounts those checkouts again; a fork syncs only its conversation until you add
checkouts to it. `/delta-detach <name-or-path>` stops syncing a checkout added with
`/delta-attach` or `/add-dir` and removes it from the thread, leaving its files as
they are. A bare folder name matches attached checkouts regardless of Claude's
working directory. If the name matches more than one checkout, use a path such
as `./repo` or `~/code/repo`. Run `/delta-detach` without arguments to list
added checkouts. Delta refuses a checkout whose `.delta/settings.json` names a
different team than the thread's, whether it's added with `/delta-attach` or `/add-dir`.

### Thread history

The plugin gives Claude a skill, `delta:threads`, for answering questions from Delta
threads with the `delta` CLI. Ask in your own words, such as "which thread wrote this
function, and why?", "find where we decided to poll instead of using webhooks", or
"summarize" followed by a thread link. Claude then:

- finds the discussions behind specific lines or a topic with `delta thread search`;
- checks who wrote each part with `delta blame` when attribution is available;
- reads the discussion and follows up on related threads to see what changed.

Claude can read what your Delta account can: your threads and the ones shared with
you. These are ordinary shell commands, so Claude Code's permission settings apply
to them. The skill works in any session once Delta is installed and signed in,
whether or not the session is syncing.

## Privacy

Delta stores what a recorded session contains: your conversation, including tool
inputs and outputs and Claude's thinking, plus the files in your checkout
(staged, unstaged, and untracked files that aren't ignored). Nothing is uploaded
until you share or join a session, or the repository's setting syncs it
automatically.

After a recorded turn, the plugin asks Claude Code's `haiku` model to summarize
the turn and maintain a short search summary. It sends bounded turn prose
and the previous description through your Claude Code session's credentials,
not Delta's inference configuration. This uses your Claude plan, API, or configured
provider and may be unavailable if Haiku is blocked or rate-limited. A summary
that cannot finish before Claude Code exits is omitted; recording still works.
The generated title is separate from your visible thread title and never replaces
a manual rename.

A shared or joined session shows you as connected through Claude Code. An open
Delta view takes precedence.

The plugin sends product telemetry to Delta: which integration ran each
command, the plugin version, and when turns start and finish and how they ended.
Telemetry events contain no messages, file paths, tool inputs, or error text.

Live activity telemetry also identifies the external source and the command-line
transport into Delta. It does not identify the person's interface. Several
updates can belong to one tool call, so event rows are not counts of tool calls
or edit operations. Historical imports do not produce these activity events.

## Development

Validate the plugin and run its tests:

```sh
claude plugin validate .
claude plugin validate .claude-plugin/plugin.json
claude plugin test .
npx --yes --package typescript@7.0.2 tsc -p . --verbatimModuleSyntax
python3 scripts/check-cli-setup.py
python3 scripts/check-process-timeout.py
```

On macOS, Linux, or WSL, exercise the real plugin install, update and
same-session reload against a disposable local marketplace, without changing
your installed plugins. Add `--notifications` to also check the startup notice
against GitHub's public release manifest:

```sh
python3 scripts/check-plugin-update.py
```

Run the shell setup check on macOS, Linux, or WSL. On Windows, also exercise the
PowerShell installation orchestration with mocked downloads and installer processes:

```powershell
powershell.exe -NoLogo -NoProfile -NonInteractive -File scripts/check-windows-setup.ps1
```

The type check reads the declarations Claude Code writes into `.claude-plugin/types/` whenever it loads
this folder, as `claude --plugin-dir .` below does.

To try your changes, start Claude Code with the plugin loaded from this checkout:

```sh
claude --plugin-dir .
```

## License

Copyright (C) 2026 Zed Industries.

Licensed under the GNU Affero General Public License, version 3 only
(`AGPL-3.0-only`). See [LICENSE](LICENSE).
