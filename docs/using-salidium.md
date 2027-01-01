# Using Salidium

## Start locally

Salidium requires Node.js 24 or newer because its daemon uses the built-in `node:sqlite` module.

```bash
npx salidium
```

Do not run this inside a project that you do not trust. npx starts programs that the project brings,
also before Salidium itself has started. Run it in another folder, or install Salidium with
`npm install -g salidium` and run `salidium`. See [Which programs Salidium
starts](../SECURITY.md#which-programs-salidium-starts).

The first time, a setup opens in your browser. Press any key to begin, and Enter on each screen to
take what is chosen:

| Screen | What you choose | Chosen at first |
| --- | --- | --- |
| Look | Light, dark, or as your computer is set. | As your computer |
| Agents | Which agents Salidium connects, with the settings files that change. | All that were found |
| Background | Whether Salidium starts when you log in, with an icon in the menu bar. macOS only. | Start At Login |
| History | How long sessions are kept. | Forever |
| Explanations | Whether a model writes why and how the work was done. | Off |

Only the look changes at once. Everything else is done when you press **Start** on the last screen, and
**Esc** goes back. **Skip Setup** on the first screen changes nothing. The setup comes once. It does not
come after an update, in a folder that Salidium used before, or on a paired device. **Settings > Help >
Setup** opens it again, with what is set now.

A shorter history can have something to delete at once. The setup then says how many sessions go, and the
button of that screen deletes them: this does not wait for **Start**, and going back does not bring them
back. A session that you opened within the last day is not counted. It goes later, when its time is over.

**At Your Pace** on the screen for the history is an estimate of the room your sessions take each year,
from what Salidium recorded of the last 7 days. It is left out when that is nothing. Salidium does
not limit the room it takes: it warns you at 5 GB, and deletes only what the history you chose allows.

Salidium detects Claude Code and Codex from their local commands or state directories. Approved
connections are merged with existing settings; unrelated hooks are preserved. A settings file that is
a link, as in a dotfiles folder, stays a link, and the file behind it is the one that changes. If that
file is missing or read-only, Salidium says so and changes nothing. If Salidium changes Codex hooks,
approve them once in `/hooks` before Codex runs them. Salidium cannot see that approval: only Codex
knows it, and Salidium never starts Codex to ask.

A model may write an explanation of each session: why the work was done and how. **Off** makes no model
calls. **When Done** makes one call after a session ends or goes quiet. **Each Reply** writes a new
explanation after every reply of the agent. The calls go through your installed agent and count toward
your usage.

Where no browser can open, as over SSH, the terminal asks about the agents and the explanations
instead. So it does with `--no-open`. With `--yes` Salidium connects the agents it finds, keeps
explanations off and leaves the setup out.

Later runs start or find the daemon and reopen the interface. A non-interactive terminal never waits
for input or changes provider settings unless `--yes` is present. The setup then comes up once somebody
opens the page.

The browser tab is a control panel, not the background service. Closing it does not stop Salidium
or collection. Run `salidium open` to return to the same local service, `salidium status` to see its
process ID, loopback address, state directory, queue, store size, and alerts, or
`salidium status --watch` for a live terminal view. After an upgrade that changes how sessions are
read or what is hidden as a secret, status also shows "Updating session history: n of m" while
Salidium goes over the stored sessions in the background. That can take minutes with a history of
several gigabytes. You can use Salidium meanwhile, and a stop or a restart loses nothing. Pause, resume, drain, restart, and stop remain
available from the CLI without a browser window.

### Always-on mode on macOS

Closing the browser leaves an already-running daemon alone, but by itself it cannot restart a
process after a crash or the next login. Turn on **Start At Login**, in the setup or under **Settings >
Recording**, to cover those cases. The menu-bar icon appears at once, and the process that runs now stays
until you log in the next time. To have it supervised at once, run:

```bash
salidium service install
```

The menu-bar icon is the Salidium mark, drawn as a template image so macOS renders it correctly on
a light or dark menu bar and while its menu is open. State is a change of shape rather than of
colour alone: the bare mark while recording, a pause glyph while paused, a dot when something needs
you, a slash when Salidium is running but not recording, and a dimmed mark when it is not running.

The menu leads with one sentence saying whether your agent work is being captured, and it uses the
same words the alert would: "Recording · 5.1 GB of session history", "Salidium is falling behind",
"Claude Code needs repair", "Paused, recording resumes at 4:30 PM". Below that are the actions that
answer it, then one storage row showing what Salidium is using on this Mac against its warning size,
with the growth per day at the current rate and a **Storage…** action that opens the storage panel
directly. Readings are exact when they can be observed within the safety ceiling and say unavailable
rather than displaying a partial count as fact.

Choosing an item closes the menu, so an action that takes time says so in two places: the mark
fades slowly while it runs, and the next time you open the menu its first line is what is
happening, such as "Storing waiting work". The fade is skipped when Reduce Motion is on; the line
is not, because it is the part that carries the information.

Rows appear only when they mean something. The queue row and its **Store Waiting Files Now** action
are shown when work is actually waiting, because an empty queue is the steady state rather than a
stage work passes through. Maintenance is shown while a phase is running, not after it finished.
**Open Salidium**, **See What Happened**, **Storage…**, and **Local Operations…** open a native
macOS window (`WKWebView`) backed by the local daemon: while that window is open Salidium switches
to regular app activation so it appears in `Cmd+Tab` and the Dock, and closing the window releases
the web view and returns to menu-bar-only accessory mode. **Open in Browser** remains in the menu
when you want a browser tab instead. **Pair Companion Display (iPad)…** lets a tablet read your
sessions, after a question. **Local Operations…** opens the panel that holds storage,
retention, alert thresholds and provider settings, so the menu does not carry a second copy of them.
Native alert notifications remain a separate opt-in setting; always-on mode does not enable
lock-screen notifications.

When a menu action fails, the alert names what you asked for, gives the reason the command
reported, and offers **Show Log**. The reason stays in the menu after you dismiss it, until you try
again or the daemon starts, so a refused start does not disappear the moment you press OK.

A provider is reported only when Salidium can see it and something is actually wrong with its
hooks. A provider you disconnected on purpose,
or never installed, is not a fault and is not mentioned.

The menu shows aggregate operational state only. It does not list sessions, projects or paths, and
it does not read events or transcript payloads.

The service starts at login and macOS relaunches it after an unsuccessful exit. A deliberate
`salidium stop` is a successful exit and stays stopped; **Start Salidium** in the menu or
`salidium start` starts that same supervised service again. `salidium status` includes its loaded
state, and `salidium service status` reports the login service and menu bar directly.

The installer copies the current packaged CLI and UI into `~/.salidium/service/current`, then
compiles the small AppKit menu helper locally with Apple's Swift compiler. It fails before changing
the active login service if the compiler is unavailable; install Xcode Command Line Tools and retry
in that case. The first `npx salidium@latest` after a new release replaces the copy too.
The service starts with the Node.js of that installation. If you remove that Node.js, for example an
old version in nvm, Salidium cannot start any more after the next login; `salidium status`,
`salidium service status`, `salidium doctor` and the menu then say so, and
`npx salidium service install` repairs it. What your agents did in the meantime is read at that
start, if it was in the last 7 days.
LaunchAgent files contain only executable and state-directory paths, never the daemon bearer token.
Supported `SALIDIUM_*` environment overrides that are present during installation are copied into
the private LaunchAgent so login startup has the same policy; re-run installation after changing an
environment override.

`salidium service disable` stops both login items but keeps them available for
`salidium service enable`. `salidium service uninstall` removes only the copied service runtime and
Salidium's two LaunchAgent files. Both commands leave your sessions, settings, queues, and the event store
in `~/.salidium`. Version 1 of this always-on layer is macOS-only; the CLI remains the fallback on
other operating systems.

### Upgrading from 0.9.0

Run `npx salidium@latest` once, also if Salidium starts when you log in. It
takes the place of the running version and keeps your sessions, your settings and the connection to
your agents. An open page signs out, as at every start.

Each session then has one page in place of the report with its views, and the list starts with the
sessions that need your attention. [Update from 0.9.0](https://salidium.com/docs/update) says what went
away and where you find the rest.

Every stored session is read again with the new rules, in the background. Sessions of the last 14 days
come first. Until all are done, the list says how many are still being read.

If you ever changed how long sessions are kept, run `salidium retention` and read the line "Policy".
Version 0.9.0 could forget that choice at a restart, and an update cannot know which limit you meant.
`salidium config set retention.days forever` changes it, or 30, 90, or 365 in place of `forever`.

Version 0.9.0 can open the store again. Archived sessions are then in its list again. Before you go
back, let this version run once more after your last deletion: if it was stopped in the middle, 0.9.0
does not erase the rest.

What 0.9.0 deletes stays readable inside the store file until this version runs again and removes it.
For a store larger than 2 GB, run `salidium storage compact` then.

### Upgrading from 0.3.0

Install 0.4.x normally and keep the same `SALIDIUM_HOME`. The first 0.4.x daemon start upgrades the
version 0.3.0 schema in one transaction before hooks or the HTTP listener start. It does not rewrite
the historical event archive as part of that transaction.

After the listener starts, a separate worker prepares the all-time token ledger from historical
events. **Usage** in **Settings** shows **Preparing token history** while this is running; collection,
status, stop, and the local interface remain responsive. Progress is stored durably in bounded
batches, so stopping the daemon or losing the process resumes from the saved cursor on the next
start. Automatic retention is deferred, and retention application, compaction, and storage
optimization refuse to run, until preparation is complete.

An installed macOS always-on service runs a stable copy of the packaged CLI and interface. After
upgrading the package, run `salidium` once: it stages and activates the new copy, as `salidium service
install` does, and the old one runs until then. The update preserves the event store, queue, settings,
and other local data; installation enables and starts the updated login items.

## Running and stopping

Run `npx salidium` again the next day. It starts the background service if needed, reuses it if it is
already running, and opens the page with its current token. When its output is not a terminal, as when
an agent or a script runs it, the address is printed without that token. `salidium status` reports both the service
and the active explanation mode.

`salidium stop` holds collection up before it stops the background service. What your agents do until
the next start is read from their own files at that start; only what a hook alone reports, such as an
open permission question, is not kept. When Salidium did not read for longer
than `history.days`, after a stop or a crash, that leaves a gap, and the gap is reported. Work already in the
queue stays there and the command prints its exact observed file count and bytes. The hold lasts
until you start, open, or resume Salidium (`salidium`, `salidium start`, `salidium open`,
`salidium restart`, `salidium resume`), or until the background service starts again by itself.

Use `salidium pause` to stop new hook and transcript observations without stopping the interface.
The pause lasts until the time it names, 24 hours later, or until `salidium resume`. No other command
ends it, and neither does a crash or a restart of the computer. `salidium status` says until when it
lasts, and a command that starts or opens Salidium says that it goes on. When Salidium was not running
at the time a pause should have ended, the next command or start ends it.

What your agents do during such a pause is never recorded: Salidium keeps the start and end of the
pause, and leaves out everything the transcripts date between them, with the results of calls that
began in it, also after a restart or a new import. A pause set by `salidium stop` or by storage maintenance is different. It only holds
collection up, and the transcripts from that time are read when Salidium runs again.
**Recording** in **Settings** has the same control, and behind it how many files wait to be read and the
collection gaps. **Agents** shows the connection to your agents, **Storage** the size on disk and how it
grows, and **Alerts** what is wrong and from when on you are told. What was not measured is named as
unknown. A pause you asked for stands among those gaps and never raises an alert, and an ordinary stop is
not a gap. Disconnect removes only Salidium-owned hook entries and preserves other
tools in the provider settings.

To prevent model calls and keep everything else, run `salidium explanations off`. The change
applies immediately and survives restarts.
It also cancels an explanation already generating. `salidium explanations when-done` and
`salidium explanations each-reply` opt back in.

### Removing Salidium

`salidium uninstall` takes Salidium out of your agents, the login items and the background. It lists
what it found and asks before it changes anything. Your sessions and settings are kept, and it prints
what stays and how to remove it, such as prompts it did not read yet, and copies of source code from
repositories you opened in the Explorer or with an engine command. It looks in the settings
folders your agents use now. If you connected Salidium with another `CLAUDE_CONFIG_DIR` or
`CODEX_HOME`, run it again with that variable set. To remove everything:

1. `salidium uninstall`, or `npx salidium uninstall`.
2. Restart agent sessions that are still open. A session can keep the hooks it started with. Those
   save nothing from now on, but they fail once the folder is gone.
3. Delete `~/.salidium`, or the folder in `SALIDIUM_HOME`. This deletes every stored session and every
   copy of source code.
4. `npm uninstall -g salidium`, if you installed it that way.

Deleting `~/.salidium` first leaves hooks that fail each time an agent calls them, and login items
with nothing to start. Step 1 still finds and removes both. A Salidium that was running ends by
itself.

When Salidium has not run for 7 days, its hooks stop saving what agents send. The next start lets
them in again and reads recent work from the agents' own session files.

## Read your sessions

Each run of an agent is a session. The interface has a list of all sessions and one page for each of
them. Both update while the agent works. Nothing on them comes from a model, except the part titled
**Explanation** when you turned it on, and the answer of another agent when you asked for it.

### The list

**Needs You** comes first, with the sessions of all projects that need something from you. The words
below the name of a session say what it is:

| In the list | Why a session is there |
| --- | --- |
| **Asks for permission** or **Waiting for you** | The agent waits for your permission, your answer or other input. After three days without activity (`WAITS_AT_MOST_MS`), or once the computer was started again, it no longer counts as waiting. |
| A question in quotation marks | The agent has finished, and its last answer asks you something. |
| **You stopped it**, **Ended with an error** or **Stopped without an answer** | The agent was stopped, ended with an error, or broke off, or a request to you has no recorded answer. |
| **3 tests failed** | The last result of a test, a build or another check is a failure. |
| **2 files changed after the tests** | Code changed after the last run of a check. |

Below it stands each project with its sessions. The projects in which an agent is at work come first,
the others follow by their newest session. A session counts as at work for 15 minutes after its last
activity. After seven days without activity nothing needs you any more. The name of a project opens
its code, see
[Interactive Explorer](#interactive-explorer-and-local-mcp-server).

**Quiet** holds what rests for more than two days, but never the eight newest sessions. **Empty** holds
sessions without a request, and **Archived** those that you put away. All three are folded until you
open them.

The list holds the 500 most recent sessions, and more when there are more from the last 14 days, up to
2,000 sessions.

**Search** covers every stored session. It looks in names, projects, requests, answers,
steps, commands, their results, file names and changed lines. For this, Salidium keeps up to 60 KB of text
for each session in its store, about 65 MB for 1,000 long sessions. The text is made from what is stored
already and is erased with the session. The search cannot be turned off. Of long results and of earlier changes
to a file, only part is kept for the search. The page says how many sessions were searched only in part,
because a request, an answer, a file name or a command is missing from the search, or because the session
has just changed. On the page of a session, `Enter` shows the results in the list.

**Archive** removes a session from the list and deletes nothing. The session returns when new activity
is recorded. Archived sessions stand at the end of the list, where you can restore them.

### The page of a session

In the middle stand the words of the session, from top to bottom:

- **The title**, and the project, the branch or the worktree in which the agent worked.
- **Explanation**, which a model writes when you allow it: why something was done and how it works, as a
  drawing where the steps lend themselves to one. See
  [Local data and optional explanations](#local-data-and-optional-explanations).
- **Your last request** in full, and what you added while the agent worked. Earlier requests are folded
  above it.
- **The agent's last answer** in full. Select the underlined name of a file to see its changed lines.
- **What the agent waits for**, with the command that needs your permission. You answer in the agent's
  own program.

Salidium cannot tell whether a part of your request is missing. **Ask Another Agent** in
[Details](#details) lets another agent compare the files with each part of it. Its answer stands below
the words of the session and can be wrong. See [Ask another agent](#ask-another-agent).

Beside them stands what Salidium recorded. The first sentence is the finding: what the agent waits for
or asks you, what failed, what changed after the last check, or that no check is recorded. Below it
follow the checks, the changed files and the commits in the order in which they happened. Select a line
to open it in its place: a file shows its changed lines, a check what it printed. **All Steps** in
[Details](#details) shows every step in their place: what the agent said, the commands with their
output, and the work of subagents. In a narrow window only the finding is shown, and it opens the rest.

Your requests stand in a box of their own, and what another model wrote names that model. Words that
not everybody knows, such as "flaky test", are explained below the answer.

Salidium does not decide whether the work is complete or correct.

While you read, the page does not jump. A new request of yours is announced, and you choose when to go
to it.

### What the page says about checks and files

A check is a command that Salidium recognizes as a test, a build, a type check or a linter. Its result
comes from what the command printed and from its exit code. When neither proves a result, the page
says why none is known.

- **2 files changed after the tests passed**: these files changed after the check began, so its result
  does not cover the change. They stand below the line of the check. Documents alone do not count:
  Markdown, reStructuredText, AsciiDoc, a log, or a `.txt` file in a `docs` folder. MDX counts as code.
- **Tests passed in cart.test.ts**, or **may have run only in part**: the command names some of the files
  or tests. A run such as `npm test` counts as a run of all tests. What a script of your own leaves out
  is not known.
- **The command itself reported an error**: the tests passed, and the command still ended with an
  error.
- **The records of this run contradict each other**: do not rely on its result. Run the check again.
- **At least +12 lines**: more lines may have changed, because the record of some changes has none.
- **Possibly 2 more**, and **Whether it was changed is not recorded**: a command names these files, and
  no record shows whether it changed them. **Possibly more** without a number: a command that can write
  files ran, and it names none.
- **In no recorded commit of this session**: the files changed, and no commit that Salidium recorded has
  the change. A commit that you made in another window is not recorded.
- **Possibly put back**: a later step, such as a Git command, a script, a generator or a copy, may have
  undone the change or made a deleted file again, and no record shows whether it did.
- **Possibly deleted**, or **possibly removed** for a new file: a later command may have moved or removed
  the file, and no record shows whether it did.
- **Still running in the background**, or **Started in the background, no completion recorded**: subagents
  and commands that went on beside the agent.
- **Changed while another command or session was also at work**: the change is recorded, and who made
  it is not.
- **May have modified more files**: a command or a tool that can write files ran, and nothing lists
  which ones it wrote.

**Copy Command** in an open check copies the command to run it again. **Copy Failure** copies a failed
check with its output, ready to paste.

### Ask another agent

**Ask Another Agent** starts a second agent in your own Claude Code, only when you press it. It reads
the conversation of the session and the files of the project, and writes on the page what is missing
or still open. **Stop** ends it. It has five minutes at most.

- It can read the conversation and inside the project, and nothing else. It cannot write, run commands
  or use other tools. Files that by their name can hold credentials, such as `.env`, are closed to it,
  and the page says which changed files it could not see.
- The conversation goes to Anthropic with known kinds of secrets removed. The files that it reads go
  there as they are. Each question counts toward your plan or credits, like one in a new chat.
- Its answer is stored with the session and deleted with it.

The button is in **Details**, for sessions of Claude Code on a Mac. It also depends on **Explanations** in
**Settings**:

| Setting | Written explanations | **Ask Another Agent** |
| --- | --- | --- |
| **Off**, the default | None. Salidium makes no model calls. | Not there |
| **When Done** | One call after the session ends | There, unless a local model writes |
| **Each Reply** | One call after each reply | There, unless a local model writes |

Another agent cannot be started when:

- the page is opened on a paired companion device,
- the conversation is not stored in a file that another agent could read,
- the session worked in a wide folder (such as your home folder or above it, a Codex/Claude/OpenCode
  store, `SALIDIUM_HOME`, or Claude Code's temporary folder), or its folder is gone,
- Claude Code is not found, cannot be restricted to reading in the installed version, or is set up for
  another service (such as Bedrock or a gateway), or the session lives under `SALIDIUM_EXTRA_CLAUDE_DIRS`,
- a folder on the way to the project (or `SALIDIUM_HOME`) has `~` and a digit in its name, ends with
  a dot or a space, or has a segment ending in a Windows reserved name (`.con`, `.prn`, `.aux`,
  `.nul`, `.com0`-`.com9`, `.lpt0`-`.lpt9`). Claude Code opens no files there.

Where another agent cannot be started, the page says why and offers **Copy Question**. Paste the text into a
new chat in the folder of the project. Use a large model: in our trials, a small one reported problems
that did not exist.

### Details

The three dots over the record open **Details**: the program and the model, the branch and the commits,
the time, what may have changed without being recorded, and what you need less often.

- **All Steps** shows every step in the place of the record, until you close them.
- **Ask Another Agent** leads to the question. See [Ask another agent](#ask-another-agent).
- **Copy Handover** copies the last request, its answer and the recorded facts, so that another
  agent can go on. **Copy Summary** copies only what was recorded.
- **Save Session** saves the session as versioned JSON. The file holds text from your requests, but
  no records of the agent's program. Its field names are those of version 0.9.0, such as `verdict`.
- **Raw Record** opens the newest entry as Salidium stored it, beside the line in the agent's own file.
  A step opens its own record.
- **Project Map** shows where the changed files sit in the repository and which files use them. It is
  missing when a session changed no files, and it needs your consent for that repository. See
  [Map a repository](#map-a-repository-experimental).
- **Archive** and **Delete**. See [Deleting what Salidium recorded](#deleting-what-salidium-recorded).

### Settings

The gear over the list opens one list of settings. A row with more behind it opens a page of its own.

- **Appearance** follows your system, or stays light or dark. It is saved in your browser. For larger
  text, use the zoom or the font size of your browser. More contrast, less transparency and less motion
  follow the settings of your system.
- **Shortcuts** lists the keys and turns the single ones off.
- **Explanations** and **Explanation Model** say when a model writes and which one. **Usage** holds the
  token counts.
- **Recording**, **Agents**, **Storage**, **Keep History** and **Alerts** hold what is collected, how much
  space it takes, how long it is kept, and gaps.

### Keys

| Key | In the list | On the page of a session |
| --- | --- | --- |
| `j`, `k` | Next, previous session | Next, previous session |
| `Enter` | Open the session | |
| `e` | Archive | Archive |
| `/` | Search | Search |
| `l` | | Show or hide the list |
| `a` | | Expand all |
| `Esc` | Clear the search | Close what is open |

`Cmd+,` or `Ctrl+,` opens Settings. **Single Keys** in **Settings**, **Shortcuts**, turns the single
keys off. `Esc` and the keys with `Cmd` or `Ctrl` stay on.

### In the terminal

`salidium show` prints the page of the newest session as text, and `salidium show <session>` that of
another one. `--detail=summary` quotes less, `--detail=source` quotes everything.

`salidium check-session` is for scripts and agents. It prints what is recorded, and below it what is
unresolved: checks that failed and have not passed since, and files that no later check covers. With
`--fail-on-drift` it then exits with 2. When the record of another session at work in the project is
damaged, the answer says that what it changed is not known. With `--json` this is the field
`unreadSessions`, with the ids of these sessions and a note. The field is absent when there are none.

`salidium show --brief` and the files of **Save Session** keep the older words of version 0.9.0, such
as "unverified", because other tools read them.

## Local data and optional explanations

The daemon, the SQLite event store, and the interface run on your machine. Salidium
has no telemetry. Existing provider transcripts from the last seven days are imported on first run;
set `SALIDIUM_HISTORY_DAYS` to a whole number zero or greater to change that window. State lives in
`~/.salidium` with private directory and file permissions.

### Local operations and policy

`salidium status` is a one-shot health snapshot. `salidium status --watch` refreshes the same view;
use `--interval=SECONDS` from 0.5 to 60 to choose the display interval. Queue depth, oldest item,
store and recovery-log bytes, gaps, daemon and pause state, maintenance, and hook configuration are
observations. Queue velocity, drain rate, storage growth, and time to empty appear only when enough
bounded samples exist and are labelled estimates. `Store outlook` restates two of those as a
decision: roughly how much the store gains in a day at the rate just measured, and how far it is
from the size that raises the `alerts.databaseSizeBytes` notice. Both halves are projections, and a
rate measured while agents are busy does not continue overnight. `--json` returns the version 1
operations contract; `--quiet` returns only its exit meaning.

`salidium config show` prints each effective setting and whether it came from a shipped default, the
stored file, or an environment override. Change one supported value with
`salidium config set KEY VALUE`; remove that choice with `salidium config reset KEY`, or restore all
shipped defaults with `salidium config reset`. Environment overrides remain in force and are named
as such. History window, Git enrichment, and enabled-provider changes take effect after restart;
retention, alert thresholds, health history, and explainer choices apply live.
**Settings** exposes the most useful safe preferences. Low-level relay, trust, payload, SQLite, and compression limits are intentionally
not preferences.

Provider lists use comma-separated identifiers, for example
`salidium config set providers.enabled claude-code,codex`. Use `none` to disable every provider
adapter after restart without changing provider-owned hook files.

### What is using the space

`salidium storage composition` measures what the store is made of and prints it by part and by
project, and **Breakdown** in **Settings**, **Storage** shows the same measurement with the largest
projects beneath it.
The parts are recorded sessions, saved states, where each entry came from, freed space, and the
remainder, which is indexes and metadata. That last one is a subtraction rather than its own
measurement, and it is labelled that way wherever it appears: naming what each index costs needs a
scan of every page in the file, which takes longer than the answer is worth.

Two of the parts are worth knowing about. Saved states are derived from the events and make a session
open quickly, one for each session that is not in use, and `salidium storage optimize` rebuilds them
more compactly. Freed space is pages
that deleted history has already freed inside the file but that have not gone back to the disk;
**Free Up Space** on that page or `salidium storage compact` returns them to the operating system.
Salidium does not answer until that is done, and then reads what your agents did meanwhile. It needs
free disk for about twice what the store still holds, and says so before it starts when that is not
there.

The measurement reads the header of every stored event, so it takes about ten seconds on a store of
a few gigabytes. It is never run on a timer and never as part of health. The daemon runs it on a
worker with its own connection, so collection and control are unaffected while it works, and the
answer carries the moment it was true rather than presenting itself as live.

### Deleting what Salidium recorded

Before anything is deleted, the page and `salidium storage forget` say what will go: how many
sessions and events, how many bytes, and from when to when.

- **One session:** **Delete** in **Details** on its page, or
  `salidium forget <id> --yes`. Without `--yes` the command names the session and removes nothing.
- **One project:** **Delete** in its row in **Settings**, **Storage**, or
  `salidium storage forget --project <path> [--yes]`. The copies of its code go too, and its entry in
  the Explorer.
- **Everything:** **Clear History** on the same page, or `salidium storage forget --all [--yes]`.
  All copies of source code go too, and what the catalog read from your repositories. Your settings,
  the credentials of other tools, and the connection to your agents stay.
- **By age:** **Keep History** in **Settings**, or
  `salidium config set retention.days 90`. The values are `forever`, 30, 90, and 365. A session you
  pinned with `salidium pin` stays.

The copies of the code go first, which makes room on a full disk. When that is not enough, the command
says so and can be run again. When a file cannot be removed, it names the file with the reason, removes
the rest and ends with 1.

All of these work while Salidium runs. The two commands of `salidium storage forget` also work when no
session was ever recorded, as when you only used the engine commands.

The list of folders in the catalog and the list of repositories in the Explorer are settings, because
they hold your trust zones and NDA locks. Forgetting everything keeps them, with their paths, and says
so. To delete them as well, run `salidium stop` and delete the folder `engine` in `~/.salidium`. To
take one folder out of the catalog, use `salidium catalog remove` with its path or its id from
`salidium catalog roots`. Forgetting one project names the folder that still has it.

A repository that stays in the list of the Explorer is copied again when you open it there, and
`salidium catalog rescan` reads the folders again.

Deleting changes only what Salidium recorded. The agent's own file of the session stays where the
agent keeps it, with everything in it. Salidium remembers which sessions you deleted, so it does not
read them in again from there.

A deletion overwrites what it removes, in the store file and in its write-ahead log, and also
removes the Explorer's record of those sessions and any hook payload set aside that belongs to
them. Forgetting everything removes all set aside payloads too. If something there cannot be removed, the command and the storage page name it.

The sessions leave every list at once. What they recorded is then erased in small steps while
Salidium goes on recording, so a deletion needs only a little free disk, and the command and the
storage page say that it is done when nothing is left. If Salidium is stopped in the middle, it goes
on at its next start. A command that was stopped in the middle can also be given again, and then says
that it erased the rest.

After an upgrade from version 0.9.0 or earlier, fragments of old text can stay inside the store file,
as SQLite moves rows between pages. So once nothing was recorded for 30 seconds, Salidium writes the
file anew in a worker thread. That needs free disk for the live store plus headroom (and another copy
when temporary storage shares the same filesystem). Read routes and the page shell keep answering
during the rebuild; routes that write to the store return 503 until it finishes, and what the agents
do in that time waits to be written afterwards. A store larger than 2 GiB (2.15 GB), or one on a disk
without that room, is left as it is: `salidium storage compact` writes it anew when you choose, and is
then the step that leaves none.

A session you forgot stays forgotten. If you continue it in the agent, its new work is not recorded
either, and Salidium adds an entry to **Collection gaps** to say so. A session that a 30, 90, or
365 day limit removed is different: when you resume it, Salidium records the new work from there and
leaves the old part out.

### Secrets in your history

Salidium looks for secrets before it writes into its history, so what it finds is missing everywhere:
on the page, in the terminal, in an export, and in what a model gets for an explanation. The page can
also show the original line from the agent's own file, and the same rules apply to it.

- **A string that looks like a key or a password** is replaced by a mark such as `[GITHUB_TOKEN#1]`.
- **A file that holds secrets**, such as `.env`, `prod.env`, a private key, or the credentials of a
  cloud tool: what a command prints of it and what is written into it are left out, also through
  `ssh` or in a container, and also where the command says only `config` and runs in `~/.aws`. The same
  holds for what the agent reads, writes or changes there with its own tools for files. Of a line
  `API_KEY=value` in a short command that writes a `.env` the name stays. A diff of `.env.example`,
  `.env.sample` or `.env.template` is shown, and a value in it that looks like a real secret is hidden
  like any other.
- **A command that prints a sign-in key or a password**, such as `gh auth token`, `printenv` or `bw get
  password`: its output is left out.
- **A password that a command gives to a program**, such as `docker login -p`, `--password` or an `echo`
  for `sudo`, when the agent runs the command or you type it in Codex or OpenCode: only the password is
  left out, so you can still see what ran.
- **A password that you type** in Claude Code behind `!`, such as `docker login -p`, or into a question
  that asks for one: the command is left out up to the name of its program, and the answer is left out.
  Whatever you type there is also left out when it looks like a password, as `Mango7river` does.
- **A value that was hidden once** is hidden in the rest of its session too, wherever it stands: in
  what a later command prints, in a request, an answer, a changed line or the name of a file, in the
  original record, and in the conversation that another agent gets. The name of a file or a folder that
  the session had before Salidium recognized the password in it stays readable, also in a command that
  names the file. An ordinary word such as `production` or `test1234`, the name of the project, and a
  value of less than eight characters are not looked for: they stand in many places that have nothing to
  do with the password.

Salidium keeps these values in memory only and never writes them down, so it forgets them when it
stops. It knows them again when the session goes on and what its agent recorded is read anew. Until then
the original record of an older step can show such a value where it stands alone.

Not every secret can be recognized. These stay readable in your history:

- a password in ordinary words, for example in a request you typed, or one made of ordinary words, such
  as `correct-horse-battery`, where it stands alone
- a password in ordinary words that you type behind `!` for a program, or into a question, that Salidium
  does not know to take one: it knows the options of common programs, and the words for a password and
  a key in some forty languages
- a password that is broken over two lines or written in base64, and one that is a part of a longer word
- a password that such a command gives in a way that Salidium does not know: it knows the options of
  common programs and, for any program, a name that says it (`--db-password X`, `DB_PASSWORD=X`), and not
  `PASS=X ./deploy.sh`, or ordinary words in a text that is sent (`curl -d '{"password": "quiet-heron"}'`)
- a file that is read by a script (`python3 -c`, `node -e`) or by a name in a variable
  (`f=.env; cat "$f"`)
- a line of such a file that a search through a whole folder finds (`grep -r KEY .`)
- a password that a command creates and prints itself
- what came before the step in which Salidium first recognized a password: the password stays readable
  there
- the value of a setting whose name does not say that it is a secret, unless it looks as if it was made
  at random (`Wq8821k`), and also then when a file or a folder that the session had before is named after
  it, such as `Wq8821k/` or `src/backup.Wq8821k.sql`: then it is taken for a name and stays readable
  everywhere

If a secret got in, change the secret first, then delete the session. The agent's own file of the
session still holds it.

When a new version recognizes more kinds of secrets, the daemon goes through the stored history once
in the background and applies the new rules to it. Only the text changes: every event keeps its id,
order, time and source. The log says when it is done and how many events changed.

### Maintenance and alerts

`salidium maintenance queue` lists bounded queue metadata without reading payloads. Its totals count
envelopes waiting to be stored. Quarantined files, an oversized payload or an envelope that names no
provider, are listed after them with their own count: they are kept as evidence until you
forget the session they belong to or everything, each was recorded as a collection gap, and no drain
will store them.
`salidium maintenance drain` asks the running daemon to make bounded batches durable; repeat or add
`--wait=SECONDS` to wait for empty. `salidium maintenance optimize --dry-run` reports the queue and
free-space preflight. The actual optimize flow drains, pauses, stops, checkpoints, performs the
verified copy and replacement, restarts, and returns collection to its prior state. The older
`salidium storage optimize` spelling is an alias. `salidium maintenance status` shows the durable
phase after completion, failure, or crash recovery.

Local alerts are visible in `salidium status` and in **Alerts** in **Settings**. They cover an aging or growing queue, database
size, new collection gaps, daemon health, failed maintenance, and hook-trust changes. A disk that
takes no writes, for example because it is full, is said as soon as a write fails. Less than 100 MB of
free room on it, or less than a tenth of a small disk, is said before that. The one about the
database size says what can be freed and names one command for it: `storage optimize` for a store
first made before version 0.4.0, `storage compact` when a tenth of it is free space, and otherwise
`retention 90`, or, when a limit is already set, `storage composition`, which shows the projects that
take the most. An alert carries wording for both of its edges, so a recovery is announced in its own words rather than in
the ones that raised it. Choose **Dismiss**
there, or run `salidium maintenance acknowledge ALERT_ID`. The alert then stays away until
recovery, or until a warning has become critical; repeated samples do not create repeated alerts. An
episode that begins within the cooldown notifies when that is over and it still stands. When it ended
before, its end does not notify either.

Native desktop notifications are opt-in because notification previews can appear on a lock screen.
Turn on **Notifications** in **Settings**, **Alerts**, or use
`salidium config set alerts.nativeNotifications true`. Notifications contain only the minimized
alert title and detail, never transcript text, prompts, commands, tokens, or filesystem paths, and
fire only for a new or recovered episode and for one that has become critical. Salidium uses the
operating system's local notification facility on macOS, Windows, and Linux when one is available.
Delivery is best effort and respects OS notification permissions. A daemon cannot report its own
crash after it has exited. On macOS, always-on mode supplies crash recovery and a separately
supervised menu-bar status; elsewhere use `salidium status --watch` or the operating system's
service supervisor when that guarantee is required.

Preview diagnostic contents with `salidium doctor --bundle --dry-run`. Generate the private JSON
bundle with `salidium doctor --bundle`; use `--output=PATH` to choose its destination. Its manifest
lists the version data, effective configuration, aggregate health and alerts, integrity result, and
bounded operational log tails it includes. Raw events, transcripts, prompts, commands and output,
tokens, secrets, and identifying paths are excluded or redacted by default. Existing output files
are never overwritten.

Written explanations use the installed Claude Code or Codex CLI you select. When they are on,
Salidium sends that CLI a bounded, locally redacted summary of your request, statements of the agent,
file names, and results of checks, as often as you chose. Only turns that end while Salidium runs start
a call by themselves, never sessions it reads in from earlier.

The CLI may contact its provider and consume your plan or API allowance. Salidium starts it without
tools, treats the summary as untrusted data, and accepts only a bounded answer of the expected form.
The page shows the text as **Explanation**, with the name of the model, and says that it can be wrong.
It changes nothing in what Salidium recorded.

**Explanations** in **Settings** chooses when they are written, and **Explanation Model** which model
writes them. Its list adapts to the agents on this computer: the current coding model and known choices
of each are shown when they apply. **Other Model** takes the name of one that Salidium has not seen.
**Usage** keeps the tokens of the open session separate from those of all explanations. The same rows
are there before the first session exists, so defaults can be set up front.

### A local model in Ollama

Choose **Local Model** in **Explanation Model** to have a model you already run in Ollama on the same
machine write the explanation. It is still a model call, so it is not the same as **Off**, but nothing
leaves the machine on this route: Salidium sends the same bounded, redacted summary to Ollama's
`/api/chat` at `127.0.0.1:11434` and calls nothing else. The explanation is labelled with the model
that wrote it, for example `qwen3.6:35b-a3b-nvfp4 · Ollama`.

- There is no default model. The list then shows the models Ollama already has installed, read
  from its `/api/tags` only while this route is selected. Salidium never pulls a model.
- Ollama cloud models are excluded. Ollama can present a model that runs on ollama.com under a
  `cloud` tag and forward requests to it, so Salidium neither offers nor uses one: it refuses
  `cloud`-tagged names, and before each call it asks Ollama's `/api/show` about the model and
  refuses one Ollama describes as remote.
- The promise covers Salidium's own connection. Whatever answers on that loopback port is trusted
  as Ollama; a proxy or tunnel you run there would receive the summary.
- `OLLAMA_HOST` may move the port, and is accepted only when it names a loopback address:
  `127.0.0.1`, `::1`, or `localhost`, which Salidium reads as `127.0.0.1` without consulting a name
  server. Any other value, including `0.0.0.0`, is refused, Settings say why, and nothing is called.
  The always-on service copies an accepted value when it is installed; re-run
  `salidium service install` after changing it. A refused value is not copied, so the service uses
  the usual port.
- A redirect is refused rather than followed. A reply over the same 128 KB ceiling the CLI routes have
  is cut off and recorded as a failure, and the call shares their two-at-a-time limit, timeout, and
  cancellation.
- **Same As Coding** never chooses the local model, and choosing it never falls back to Claude or
  Codex. When Ollama is not running or the model is missing, nothing is sent anywhere.

Salidium first asks Ollama to constrain the answer to the explanation's JSON Schema. Some local builds,
including MLX ones, answer HTTP 501 "structured output is unavailable". Salidium then asks once more
with the schema stated in the request instead, and remembers that for the model until the daemon
restarts. The answer is validated the same way in both cases; one that does not fit is a failure.
Ollama calls create no agent transcript, so they do not appear in the explanation token ledger.

While **Explanations** is **Off**, no model can be chosen, because none is used.

Claude explanations default to the named Haiku model shown in the list. Without an exact choice,
Codex chooses its own model, and the list calls that **Codex Default** instead of guessing a name.

Session usage belongs to the coding-agent session being read. Explanation usage is explicitly
labelled all-time. Token figures are observed counts, not a currency estimate.

Set `SALIDIUM_EXPLAINER` to `auto`, `claude`, `codex`, `ollama`, or `off` to enforce a helper choice when the
daemon starts. `SALIDIUM_EXPLAIN_MODEL` similarly enforces a model override. Environment choices
lock the matching controls in the interface until the override is removed. With explanations off,
Salidium sends nothing to an agent, and everything else on the page of a session stays.

Version 0.9.0 could rewrite an explanation in terms that you saved. This version does not use them any
more. If you saved any, **Settings** has a button **Delete Saved Terms**, which also removes
the file `~/.salidium/personalization.json`.

## Let another local tool read reports

A tool on the same machine, such as one that launches agent sessions for you, can read Salidium's
reports through the read-only consumer contract. It needs your consent first, as a credential you
create for that tool:

```bash
salidium consumer create "my launcher"
```

The command prints a token once. Give it to the tool; Salidium keeps only a digest and cannot show it
again. The credential reads session lists, reports, and change notifications. It cannot change
settings, delete sessions, send hook events, or ask a model for an explanation, and the token that
opens the Salidium interface is unaffected. It keeps working across restarts until you revoke it:

```bash
salidium consumer list
salidium consumer revoke <id>
```

Revoking takes effect on the tool's next request and closes an open change feed within seconds. One
credential can have 64 change feeds open. One more ends the oldest.

A report read this way carries Salidium's findings: the verdict, changed files, checks, review items,
what remains, and the optional generated Why and How, each labelled with how Salidium knows it.
Since contract version 1.1 it also says which commit the session started from and stood at after
its latest turn, and which Git working tree holds each changed file, including a worktree outside
the directory the session started in. Salidium reads that from Git's own files while the change
happens, without running git or reading file contents, and only when Git observation is on. It does
not carry your prompts, the agent's full messages, command output, or raw records. Of command lines
it carries only two things: the piece that a warning is about, such as `rm -rf dist`, and, while the
agent waits for your permission, the step it wants to run.

While Salidium runs, the tool finds it through `~/.salidium/consumer.json`, which contains no
secret. That file also lists the agents this Salidium watches, so the tool knows which sessions it
can expect to find, and any experimental local contracts it serves, which carry no compatibility
promise. Enabling or disabling an agent shows there after Salidium restarts. The contract itself is described in
[ADR 0005](decisions/0005-read-only-consumer-contract.md) and in the
`@salidium/consumer-contract` package.

### Agents a tool runs in folders of its own

Some tools run Claude Code, Codex or OpenCode with state folders of their own instead of yours, so
their sessions are not in `~/.claude`, `~/.codex` or OpenCode's data folder and Salidium does not see
them. Name those folders
and Salidium reads them too, beside your own:

| Setting | What it names |
| --- | --- |
| `SALIDIUM_EXTRA_CLAUDE_DIRS` | Claude folders, each read like `CLAUDE_CONFIG_DIR`: its `projects` folder |
| `SALIDIUM_EXTRA_CODEX_HOMES` | Codex homes, each read like `CODEX_HOME`: its `sessions` and `archived_sessions` folders |
| `SALIDIUM_EXTRA_OPENCODE_STORES` | OpenCode `opencode.db` files, each opened read only through the same restricted connection as the default store |

Each is a list of absolute paths separated by `:` (`;` on Windows). One part of a path may be a pattern with a single
`*`, which stands for any name not starting with a dot, so a tool that makes one folder per task
needs a single entry for all of them:

```bash
export SALIDIUM_EXTRA_CODEX_HOMES="$HOME/.tool/codex-home:$HOME/.tool/codex-confined/*"
export SALIDIUM_EXTRA_OPENCODE_STORES="$HOME/.tool/opencode-sandbox-*/data/opencode/opencode.db"
```

A path named as it is, is read exactly as the default is. What a pattern finds was not named by you,
so it must be real: the folder that matched, every folder below it, and the home or store itself,
never a link. A pattern reads at most 256 matches, the most recently modified when there are more,
and a setting holds at most 32 entries. New matches are picked up while Salidium runs, within about a second for a Claude folder or a Codex home
and on the next poll for an OpenCode store. Your own `CLAUDE_CONFIG_DIR` (or `~/.claude`), your
own `CODEX_HOME` (or `~/.codex`) and your own OpenCode store are always read; these settings only add to them, and when they are absent nothing
changes. OpenCode stores are read only while `salidium/opencode` is in `providers.enabled`. A
session in an extra folder is looked up as any other, by the agent's own session id, so the
consumer contract does not change. The always-on service copies these settings when it is installed,
like the other `SALIDIUM_*` overrides; re-run `salidium service install` after changing them.
Salidium 0.9.0 and later read the Codex and OpenCode settings, and versions after 0.9.0 the Claude
one, which a tool can tell from `salidium.version` in the discovery document.

## Read your sessions on another device

An iPad or another device on your network can show your sessions while an agent works. Start
Salidium, then run:

```sh
salidium companion pair "Kitchen tablet"
```

Salidium says what it is about to open and asks first. After a yes it prints a QR code and a link for
that device. A paired device can read every session, raw records included, and can change nothing.
Run it yourself in a terminal: the link is a key, so Salidium does not print it when an agent or a
script runs the command. Only `--json --yes` together print it there, for a program you trust with it.

**The connection is not encrypted unless you give a certificate.** Anyone who can watch the network
can read what the device shows, your prompts and replies included, and can copy its key and use it.
On a network you do not trust, use one of these:

- `--tls-cert=PATH --tls-key=PATH` encrypts it with your own certificate. A renewed certificate at the
  same place is taken up without a restart.
- `--url=https://NAME` with no certificate is for something that already forwards https to this
  computer, such as `tailscale serve`. Salidium then listens on `127.0.0.1` only and opens nothing to
  the network. Forward to the companion port it prints, never to Salidium's own port.

What stays open, and how to close it:

- Salidium listens for paired devices on one address and on the port after its own, `47823` by
  default. `--host=IP` and `--port=N` choose others, and what you chose is kept until you name another.
  If this computer's address changes, as it can on another network, pair again with `--host`.
- `salidium companion status` says whether anything is open, and where.
- `salidium companion revoke ID` unpairs one device. `salidium companion disable` closes the listener
  for all of them. Both work at once, with no restart.
- A device's key does not expire, and disabling does not unpair. `salidium companion list` shows them.

Your system's firewall may ask whether to accept incoming connections for Node. Salidium does not
change firewall settings.

## Map a repository (experimental)

Salidium can map a repository at one commit: its tracked files, the modules its `package.json`,
`.csproj` and Unity `.asmdef` manifests declare, and the imports between its JavaScript, TypeScript,
Python and Go files, each edge with the rule that resolved it and the line that states it. C# is read
at assembly level only. An import that leads to no tracked file is listed as unresolved, never linked
to something near it. The map is read from committed Git objects, and never with a model. On the page
of a session, Salidium also reads the files that this session changed and that are not committed yet.
`salidium check-session` and the tool `salidium_file_impact` also read other source files that are changed
or new, 64 at most, and name the ones they could not read. `salidium map show` and `/project-map/v0` hold only what is committed. The map is built when something asks for it, never in the background, and only for a
repository you allow:

```bash
salidium map allow ~/code/my-repository
salidium map show ~/code/my-repository
```

A linked worktree, or any directory inside a repository, allows the repository it belongs to, and
`allow` prints the git directory its objects are read from. If the repository's `.git` later points
somewhere else, maps are refused until you allow it again.
`salidium map show` prints a summary at `HEAD`, or at a full commit id given after the repository;
`--json` prints the whole map. Tools you've given a consumer credential can read the committed
structure of every repository you allow: file paths, sizes, blob ids, imports and manifests, not file
contents. They read it at `/project-map/v0`, listed in discovery's `experimental` array. To stop:

```bash
salidium map list
salidium map revoke ~/code/my-repository
```

Revoking takes effect on the next request and deletes the repository's cached maps. A map says what
it covered: a repository over its bounds (20,000 tracked entries) is refused, and a file too large to
read, or past the build's byte budget, is listed and counted as not parsed rather than silently
skipped. A repository whose objects live outside its own git directory, through Git alternates, a
`commondir` file or a symbolic link, is refused.
The map's format is experimental and may change in any release. When a repository is mapped,
**Project Map** in **Details** on the page of a session shows the changed files in their modules, the
files that import them, and the modules that depend on those.

## Commands

Where a command takes a session, name it by its id, by the start or end of that id (at least four
characters), or by words of its name, repository or path, in quotes when there is more than one:
`salidium pin "fix login"`. When two fit, the command names both and does nothing. Two commands
differ: `salidium show` takes the newest session that fits the words, and `salidium forget` deletes
only by the whole id, because that cannot be undone.

`salidium pin`, `unpin`, `forget`, and setting a retention limit with `salidium retention <limit>`
also work while Salidium runs. `salidium reingest`, `salidium retention apply`, and
`salidium retention compact` need it stopped; `salidium config set retention.days 90` also changes
the limit while it runs.

| Command | Purpose |
| --- | --- |
| `salidium` | Start and open Salidium. The first time, its setup opens in your browser. |
| `salidium start` / `salidium daemon` | Start in the background or run in the foreground. |
| `salidium setup [--companion]` | Connect the agents found here, start Salidium, and pair another device if you ask for it. |
| `salidium open` | Open the running interface with the current token. `--no-open` prints its address instead. |
| `salidium install-hooks` | Connect detected agents manually. |
| `salidium uninstall-hooks` | Remove only Salidium-owned hook entries. |
| `salidium doctor` | Check the local setup and report problems. |
| `salidium doctor --bundle [--dry-run]` | Preview or write a redacted local diagnostic bundle. |
| `salidium pause` / `salidium resume` | Pause or resume every new collection path. |
| `salidium show [session]` | Print the page of a session as text. |
| `salidium check-session [session]` | Print what is recorded and what is unresolved in a session, for a script or an agent. |
| `salidium audit-claims` | Inspect classifier behavior against your local store. |
| `salidium reingest --all` | Re-read provider files after adapter improvements. |
| `salidium retention` | Preview or set local history retention. |
| `salidium retention apply` | Apply one bounded cleanup batch while the daemon is stopped. |
| `salidium retention compact` | Integrity-check and reclaim reusable database pages offline. |
| `salidium storage` | Inspect total store size, reusable space, layout, and projects. |
| `salidium storage composition` | Measure what is using the space, by part and by project. |
| `salidium storage forget --project <path> [--yes]` | Preview or delete every stored session for one project. |
| `salidium storage forget --all [--yes]` | Preview or delete all stored sessions while keeping settings and hooks. |
| `salidium storage compact` | Return reusable SQLite pages to disk. |
| `salidium config show` / `set` / `reset` | Inspect or change versioned policy with effective-value sources. |
| `salidium maintenance queue` / `drain` | Inspect bounded queue metadata or drain durable work safely. |
| `salidium maintenance optimize [--dry-run]` | Preflight or run the coordinated verified storage workflow. |
| `salidium maintenance status` | Show durable maintenance completion, failure, or recovery state. |
| `salidium maintenance acknowledge <alert>` | Acknowledge one alert episode until it recovers. |
| `salidium storage optimize` | Alias for the coordinated lossless optimization workflow. |
| `salidium pin [session]` / `unpin [session]` | Add or remove an automatic-retention exemption. |
| `salidium forget [session]` | Remove a session and prevent source-file resurrection. |
| `salidium status [--watch]` | Show or monitor daemon, hook, queue, store, estimate, alert, and gap state. |
| `salidium service install` / `status` | Install or inspect macOS login startup, crash recovery, and menu-bar control. |
| `salidium service enable` / `disable` | Turn installed macOS always-on mode on or off without deleting data. |
| `salidium service uninstall` | Remove only the macOS service runtime and LaunchAgents; keep local data. |
| `salidium explanations` | Show or change model-call frequency. |
| `salidium consumer create <label>` / `list` / `revoke <id>` | Manage read-only credentials for local tools. |
| `salidium companion pair [name]` / `status` / `list` / `revoke <id>` / `disable` | Let another device on your network read your sessions. Asks before it opens anything. |
| `salidium map allow <repository>` / `list` / `revoke <repository>` | Choose which repositories Salidium may map (experimental). |
| `salidium map show <repository> [commit]` | Print a summary of a repository's map at a commit. |
| `salidium review [path]` | Run structural change review over working-tree edits or `--base <ref> [--head <ref>]`, emit `--format text\|json\|markdown\|sarif` (with a SARIF rule for each kind of data flow), enforce CI gates (`--fail-on-invariant`, `--fail-on-risk medium\|high`), attach cross-service `--repo <path>`, or use a SCIP index with `--precise` (see [Names, SCIP and the compiler index](#names-scip-and-the-compiler-index)). |
| `salidium verify [path]` | Run unified deterministic verification combining `ChangeReview`, `InvariantRegistry`, the search for data flows, and `AffectedTests` over working-tree edits, `--base <ref> [--head <ref>]`, or `--patch <file>`. Supports `--fail-on-invariant`, `--fail-on-dataflow`, `--fail-on-risk=medium\|high`, `--precise`, `--session=<id>`, and opt-in `--run-tests` (executes only `provedTests` via a strict local runner allowlist: `vitest`, `node --test`, `cargo test`, `pytest`, `go test`, started without a shell, and records verified outcomes in `session_attributions`). |
| `salidium invariants [init\|check\|drift]` | Bootstrap `.salidium/invariants.json` from deterministic baselines, enforce architectural rules in CI (`--format sarif`), and record or inspect longitudinal coupling and soundness drift (`drift --record`). |
| `salidium checkpoint [build\|inspect\|export\|import]` | Build, inspect, export and restore a stored compiler index (`SLCP`). The compiler index is not part of the npm package yet, so `build` says that there is nothing to build. |
| `salidium scip [build\|import\|inspect] [arg] [path]` | Detect local SCIP indexers (`rust-analyzer scip`, `scip-python`, `scip-go`, `scip-typescript`) and start the one that fits. For Rust the indexer runs the build scripts of the project, so use it only in a repository you trust (`scip build [--lang=rust\|python\|go\|ts\|auto] [--timeout-ms=N] [--no-in-repo] [--json]`), validate generated or imported binary indexes through `scip.ts`, and atomically install `.salidium/index.scip` (auto-detected by `--precise`). |
| `salidium tests [path] [--base <ref>] [--head <ref>]` | Name the tests that a change can affect: the ones that import it over any number of files, the ones that only a name points to, and the changed entrypoints without a test. It follows path aliases, `import()`, `require()`, workspace packages, Python modules and Go packages. When an import could not be followed, the answer names it and claims no reduction (read-only; never runs tests). |
| `salidium diagnostics [path]` | List seven kinds of findings: extension points, contracts without a counterpart, soundness, churn, test gaps, data flows into a dangerous call ([what the search knows](#what-the-search-for-data-flows-knows)), exports that nothing seems to use, multi-repo `--repo <path>` contracts, and `--precise` mode. |
| `salidium graph [overview\|expand\|trace\|impact]` / `salidium explore [path]` | Explore Depth 0..3 verified understanding graphs with optional `ComprehensionLens`, `--precise`, and multi-repo `--repo <path>` flags. |
| `salidium pack [path]` | Build deduplicated, token-budgeted code slices with `--already-shown` range subtraction and `--budget-tokens`. |
| `salidium catalog` / `salidium compare` | Manage opt-in portfolio roots under fail-closed `TrustZone` / `--nda-lock` isolation and build dual-snapshot comparisons. See [Trust zones and the NDA lock](#trust-zones-and-the-nda-lock). |
| `salidium tour [path]` | Generate a commit-pinned `GuidedTourView` for this repository, or a sandboxed read-only one for a public repository (`oss-reference`): `--list-curated` and `--curated=<id>` for one that Salidium knows, `--url=<address of a .tar.gz>`, or `--url=<address of a repository> --mode=git`. |
| `salidium mcp` | Run the local stdio MCP server exposing read-only session and path-scrubbed engine tools (supporting opt-in `precise`, `baseRef`/`headRef`, `workspaceRepos`, `affected_tests`, pre-write `check_patch`, and read-only `verify_change`). |
| `salidium mcp install [claude-code\|cursor\|codex\|antigravity\|all]` | Safely and idempotently register the local Salidium MCP server for coding-agent clients (`--dry-run` previews without writing, `--with-guardrails` also installs the [guardrail for Claude Code and Codex](#checks-in-git-and-in-coding-agents)). |
| `salidium uninstall [--yes]` | Remove Salidium from every agent, the login items and the background, and keep your data. See [Removing Salidium](#removing-salidium). |
| `salidium mcp uninstall [claude-code\|cursor\|codex\|antigravity\|all]` | Take the MCP server out of those agents again (`--dry-run` previews). |
| `salidium hook [install\|uninstall\|status] [pre-commit\|pre-push\|claude-code\|codex\|all] [path]` | Add or remove a check of each commit or push, and of each edit of Claude Code and Codex, or show which git hooks have it (`--dry-run`, `--fail-on-risk=medium\|high`, `--shared-hooks`, `--agent-hooks=claude-code\|codex\|all`). See [Checks in git and in coding agents](#checks-in-git-and-in-coding-agents). |
| `salidium restart` | Restart Salidium and reopen the interface. |
| `salidium stop` | Pause collection, account for the queue, and stop the local daemon. |
| `salidium --version` | Print the installed version. |

## Edits that are not read

`review`, `verify`, `tests`, the tools for agents and the Explorer look at the edits that your own
`git status` shows. Your ignore file, your line ends and your setting for new files count. They read the
files as they are in the folder. What is staged and differs from that is looked at only by the check of a
commit.

Some edits are not read: a file that is not UTF-8 text or is larger than 1 MB, a link, a hard link, a
submodule, a file whose name or folder says that it may hold secrets, and what is over 5,000 changed
files. A file under a filter of git is read only when git stores it as it is on disk, because Salidium
starts no program that a repository names. A file in Git LFS is compared with what git expects, so an
unchanged one is no edit. Each edit that is not read is named with the reason, in JSON in the list
`notRead`. When `git status` gives no answer, the result says that the edits are not known.

Salidium also follows the calls in every edited file and in the files that use it. A gate gives this
60 seconds, a page and every other answer 2 seconds. A file that was not finished in that time is in
`notRead` too, because what depends on the edit can be missing. `graph`, `pack`, `diagnostics` and the
Explorer say it in a note, in JSON in `indexNotes`.

No gate passes over such a file in silence. `verify`, and `review` with a `--fail-on-` option, end with:

| Code | Status | Meaning |
| --- | --- | --- |
| 0 | `pass` | No gate failed, and everything that was asked for was looked at to the end. |
| 1 | `fail` | A gate failed. |
| 2 | | The command line is wrong. An option that the command does not have is one, and the message names the nearest one. So is an option without its value, such as `--base=`, and `--head` without `--base`. |
| 3 | `incomplete` | No gate failed, and a file that may hold code, a rule or a test was left out or not looked at to the end. |

`verify` and the tool `verify_change` fail for what a `--fail-on-` option or a `failOn` argument asks for.
Without one `verify` still says `pass`, and the line below the status says how many rules are broken.
`verify_change` fails without one when a `must` rule is broken, and `gates.ran` names what it was judged
by. A patch also fails when `check_patch` blocks it. `review --json` holds the same `status`. When `--prefix` names a folder that is not there, nothing was looked at, and
the status is `incomplete`. A picture, a document, an archive, a lock file or a key is named and stops no
gate. The [checks in git](#checks-in-git-and-in-coding-agents) say what was left out and let git go on.

`graph`, `pack`, `diagnostics`, `invariants check` and the tools for agents beside them answer about the
files as they are now. A line of an edited file has the mark `uncommitted` in JSON and names no commit,
because another text stands in that line of the commit.

### What makes a risk

The risk of a change comes from what is in it, such as broken rules, removed contracts, new cycles and data
flows, and from how far it reaches. It is `high` when a removed name is still in use, a `must` rule is
broken, a new cycle is there or a serious data flow was found, or when enough of the others come together.
The answer says why.

- **An edit of comments reaches nothing.** The same holds for blank lines and spaces. A comment that
  steers a tool counts as code, such as `@ts-ignore`, `eslint-disable`, `//go:build` or `# type:`.
- **Only what is surely reached counts.** The list of affected files stays complete. A file that only
  a name points to is in it, marked "by name only", and does not raise the risk.
- **Reach alone makes a high risk only when it is wide**: 25 files or more in three other folders.

### Rules, tests and patches

`salidium invariants check` has the same statuses and codes, for the rules in `.salidium/invariants.json`.
Only a broken `must` rule fails there. `--fail-on-invariant` and the checks in git stop at a broken `should`
rule too. A rule that could not be checked stops a gate only when it is a `must` rule.
A repository without that file has no rules, and nothing fails there. `salidium invariants init` writes
only rules that hold now, and names the ones that it left out because they do not.

- **A change is judged by the rules from before it.** So a change cannot take out the rule that would
  stop it. When a change edits the rules file, the result names what was added, taken out or changed. New
  rules count too.
- **Rules that were not checked are no pass.** The result is `incomplete` when the rules file is gone,
  is not valid, is too large, has a kind of rule that Salidium does not know, or is ignored by git, and
  when a `must` rule could not be checked. `soundness-ceiling` needs `--precise`. A `fromPrefix` or
  `scopePrefix` that matches no file is such a case. A forbidden folder without files is named by
  `verify`, `review` and `invariants check` and stops nothing, because a build may write it. Only when an
  edited file has an import that may lead there, the rule was not checked.
- **A rule follows its folder.** When a change gives a folder of a rule another name or splits it, the
  result is `incomplete` until the rule names the new folders. When the folder is deleted, take its rule
  out in the same change.
- **There is one rules file**, at the top of the repository. One in a folder below it, such as
  `packages/a/.salidium/`, is named and not used.
- **Rules about imports and cycles follow every import** of JavaScript, TypeScript, Vue, Svelte, Python,
  Go, Rust, Java, Kotlin and C: relative ones, the aliases in `tsconfig.json`, packages of the workspace,
  `import()` and `require()`. When an import that could break the rule leads to no file that was read,
  the rule was not checked, and the result names the import. To go on, correct the alias, give the rule
  a `scopePrefix` without the folder in question, or set its severity to `should`. Not seen are a name that
  is put together while the program runs, `import.meta.glob`, `require.context` and
  `importlib.import_module`, a Rust or Java path that stands in the code without an import, and imports in
  MDX files.
- **Tests are left out.** A rule about imports does not hold for files in folders named `test`, `tests`,
  `__tests__`, `spec`, `e2e`, `fixture` or `fixtures`, nor for names such as `a.test.ts`, `a_test.go` and
  `test_a.py`. Data flows are not looked for in them, nor in folders for mocks, examples, samples and docs.

`salidium verify --run-tests` runs the tests that surely cover the change, up to 100 files in two minutes,
each file on its own with vitest, `node --test`, pytest, `go test` or `cargo test`. The status is
`incomplete` when code changed and no test ran, when a runner is missing or found nothing to run, and when
tests were skipped or left out for time. The result names the test that failed. With `--session`, a
session gets `passed` only when these tests ran and passed. A file that node ran without a test in it
is no test. A test runs with your rights, like any program you start, and what it leaves running is ended
with it. What moved itself to another process group can stay, and on Windows all of it can. Comments, dot
files, how CI runs and the scripts in `package.json` need no test, unless one is linked to them or other
code uses them.

`salidium verify --patch` and the tool `check_patch` take what `git diff` writes, with new, deleted, renamed
and empty files, changes of mode and names in quotes. A binary file, a link or a submodule in a patch is
named and not judged. The combined diff of a merge is refused. When `check_patch` says `block`, `verify`
says `fail`.

## Names, SCIP and the compiler index

Salidium finds what uses a function by its name and by the imports around it. This works in every
language it reads and needs nothing installed. It can miss a use, for example a call through a
variable, and it can count a function of the same name. So an answer from names never says that it is
complete.

`--precise` asks for an index that resolves each call:

- A SCIP index, when you have built or imported one (`salidium scip build`, `salidium scip import`).
  It speaks only for files that have not changed since it was made. For the others Salidium uses
  names and tells you that the index is old. Run `salidium scip build` again to renew it. An index
  that version 0.10.1 or older stored has to be made again once.
- The compiler index for TypeScript and JavaScript. It is not part of the npm package yet. The
  command says so and uses names instead.

An answer is not called complete, and an export is not called proved unused, when Salidium could not
look at everything: a file that may hold code was too large, private or not readable, the list was
cut, or the name also stands in a template, a script or a workflow. A line under the answer says what
was left out.

`salidium graph impact` follows calls backward, 5 steps by default and up to 8 with `--max-hops`. It
lists up to 2,000 places and says how many more there are at least. Tests, examples and
documentation that use one of them are named apart and not followed. Start it with `--symbol`, `--file` or `--contract`, or with `--symbol` and `--file`
together when several files have a function of that name. A name or file that is not in the
repository is an error with exit code 1 and shows names that are close to it. `salidium graph trace` follows one way forward in the same
manner.

The files that calls and imports surely reach come first. The others are listed under "By name only":
they call something of the same name, and Salidium could not tell which one is meant.

In JavaScript, TypeScript, Python, Go, Rust, Java and Kotlin, `graph impact` also lists the places that
use a constant, a type or a function without a call, and in JavaScript and TypeScript it goes through path
aliases, `import()` and `require()`. These places are found by name, so such an answer is never called
complete.

Very large repositories: names are read for at most 30 seconds, for a gate 60, and up to 256 MB, which
is about 1.5 million lines of code. When files are left out, the answer says how many, and a gate ends
as `incomplete`.

## What the search for data flows knows

`diagnostics`, `review`, `verify` and the Explorer look for input from outside that reaches a dangerous
call. This is a search for known names. It is no proof: a flow that it does not know is missing, and a
flow that it reports can be harmless.

| | What is known |
| --- | --- |
| Requests in JavaScript and TypeScript | Express, Fastify, Koa, Hono and Next.js handlers: `req.query`, `req.body`, `ctx.params`, `c.req.param()` and the like, also in a handler that is written inside the call or kept in a const. In Next.js also `params` and `searchParams` of a page, a layout or a route in the `app` folder, and the context of `getServerSideProps`. In a controller of NestJS `@Param`, `@Query`, `@Body` and `@Headers`. `event.data` of a window or a worker, and `process.argv`. |
| Requests in Python | Django, Flask and FastAPI: `request.GET`, `request.args`, `request.data`, `request.files`, `request.cookies`, and the text parameters of a route. `sys.argv`. |
| Requests in Go and Rust | `r.URL.Query()`, `r.URL.Path`, `r.FormValue()`, `r.PathValue()`, `r.Header.Get()` and `os.Args`. In gin, echo and fiber `c.Query("id")`, `c.Param("id")` and the like, by the name that the handler gives to its context. Tauri commands, `env::args`, and in axum and actix a parameter such as `q: Query<Q>` or `Query(q): Query<Q>`. |
| Dangerous calls | SQL as text (`query`, `execute`, `prepare`, `$queryRawUnsafe`, `knex.raw`, `db.raw`, `sql.unsafe`, Django's `raw`), a shell (`exec`, also under another name, `os.system`, `subprocess` with `shell=True`), file paths, HTML that is not escaped, requests to a server that the value chooses, `eval` and `pickle.loads`, and a redirect (`res.redirect`, `ctx.redirect`) whose address begins with the value. |
| Checks that count | A number made of the value, a bound parameter, an escape for the same purpose, and a check with an early return. In an address a fixed host, and for a redirect any question that is asked of it. In NestJS a pipe that makes or checks the value, the type of a number, and a decorator such as `@IsIn` on the field of a class. |

Not followed: a value in a loop over a list, a callback for each element, a body that is taken apart in
two levels, the arguments of an `ipcMain` handler in Electron, in Go a value that comes together with an
error (`id, err := ...`) and a body that is read into a variable (`Decode(&in)`, `c.Bind(&in)`), and a
redirect in Python or Go or with `NextResponse`. What a function gives back for a parameter of Next.js,
NestJS, gin or axum, as in `await getPost(params.slug)`, counts as an answer and not as the input.
Next.js hands a part of the address to a page encoded, so a file name made of it is only named once it
is decoded. In gin, echo and fiber one part of the address cannot hold a `/`, so a file name made of it
is only named when it stands behind a star in the same file or is called a path. From one function to
another a value is followed only when the called one is written with `function`, `def`, `func` or `fn`
or is a method. Of a Vue or a Svelte file the scripts are read, and not what the template does with a
value. Java, Kotlin, C#, PHP and Ruby files are not read. When nothing is found, the answer says so and
names how many files it did not read.

A changed file that was not searched, or not to its end, is named with the reason, in JSON in
`dataflowNotRead`: another language, a template that writes HTML, a statement of more than 1,024 characters,
a line of more than 10,000, or a function of more than 20,000 statements. With `--fail-on-dataflow` the
status is `incomplete` then.

## Interactive Explorer and Local MCP Server

The local web interface includes an interactive Explorer view at `#/explore`, backed by loopback
`/api/explorer/*` endpoints on the local daemon. The name of a project in the list or in the head of a session opens it
in the same frame. A paired device does not have it. It has five views:

- **Map** shows the parts of the project at one commit, each above what it uses, with the files that a
  session or your own edits changed named in their boxes. Select a part to see its files, what it uses
  and what uses it. The lines of a file and the way of a call open beside the map.
- **Edits** shows what is not committed yet: the code that it can reach, where **unsure** marks a way
  with calls that could not be followed for certain, the tests it affects, and the entry points that no
  test covers. The command for these tests can be copied. **Copy Agent Rules** copies what an agent should
  keep to when it goes on, and the review can be saved as SARIF 2.1.0 or Markdown.
- **Health** shows the findings of `salidium diagnostics`, and each data flow step by step from its
  `source` to its `sink`, for `sql`, `shell`, `fs-path`, `raw-html`, `ssrf`, `dynamic-exec` and
  `open-redirect`. **Unused Exports** are proved to be unused, **Perhaps Unused** are those of which that
  is not proved.
- **History** shows how coupling, dependency cycles, contracts and findings changed from commit to
  commit, and which recorded sessions changed which parts.
- **Compare** sets another repository beside this one. One with an NDA lock is compared with no other,
  and personal ones are offered only when you ask for them.

`Cmd+K` or `/` searches parts, symbols, files, contracts and findings through a bounded, path-scrubbed
`/api/explorer/search` endpoint over the persisted `SLIX` index. An authenticated `/api/explorer/events`
stream with a bounded, symlink-safe file watcher keeps **Edits** current. A SCIP index is loaded in the
background, and the three dots over the map say which index is in use. Every request looks whether
another commit is checked out, and an open page does so every two seconds.

`salidium mcp` exposes 13 read-only, TrustZone-isolated, path-scrubbed engine tools over stdio
(`graph_overview`, `graph_expand`, `graph_trace`, `context_pack`, `change_review`, `check_patch`,
`verify_change`, `export_constraints`, `repo_diagnostics`, `affected_tests`, `catalog_recall`,
`catalog_compare`, `remote_tour`) alongside the local session tools. Use
`salidium mcp install --dry-run` (optionally with `--with-guardrails`) to preview safe idempotent
registration and the guardrail for Claude Code and Codex, `salidium hook install` to check each commit
or push, and
[`docs/ci/salidium-review.yml`](ci/salidium-review.yml) for zero-API-key GitHub Actions SARIF 2.1.0
CI scanning.

### Checks in git and in coding agents

`salidium hook install pre-commit` checks each commit, and `salidium hook install pre-push` each push.
Git stops when a rule in `.salidium/invariants.json` is broken, and with `--fail-on-risk=high` or
`medium` also at that risk.

- The check of a commit reads what is staged, and the check of a push reads the commits that are sent:
  each branch and tag against what the other side has. Files in your folder that are not part of it do
  not count. A branch for an empty repository has nothing to be compared with, so there only the rules
  are checked.
- The rules are the ones from before the change, and the new ones in it. A rules file that git does not
  have yet is read from the folder.
- The hook starts the `salidium` command, so install it with `npm install -g salidium`. It takes no
  program from the repository or from `node_modules/.bin`.
- **When something cannot be checked, the hook says so and git goes on.** This is so when the command is
  missing or ends with an error, at the first commit of a repository, with more than 2,000 staged files,
  and for more than 20 branches and tags in one push. `git commit --no-verify` leaves the check out.
  To require a check, run `salidium review` in a pull request.
- Salidium adds its lines at the top of a hook that you have, and leaves the rest as it is. A command
  below them that changes files, such as a formatter, runs after the check. With Husky 9 the lines go
  into `.husky/pre-commit`, which is part of the repository. A hook that is not a shell script is not
  changed. Let it start `salidium hook run pre-commit` itself: 20 means stop, 0 means go on.
- `hook install` names the file it wrote. If `core.hooksPath` names a folder outside the repository,
  every repository that uses the folder would get the check, so it writes there only with
  `--shared-hooks`.
- Git does not start a hook that is not executable, and `salidium hook status` shows it as `switched off`.
  `hook install` leaves such a hook as it is and says so. When the file holds only the lines of Salidium, it
  is switched on again.
- Hooks from version 0.10.1 and earlier look at your folder and not at the commit or the push. `salidium
  hook status` names them, and `salidium hook install` renews them.

`salidium hook install claude-code` and `salidium hook install codex` add a guardrail to the settings of
the agent. Before the agent changes a file, Salidium puts the edit into the code in memory. It stops the
edit and tells the agent why when the edit itself breaks a rule or brings in a serious data flow, such as
input from a request in a shell command, and with `--fail-on-risk` when the edit has that risk. What was
wrong before does not count.

- It sees the tools that edit files: `Edit`, `Write` and `MultiEdit` in Claude Code, `apply_patch` in
  Codex. It does not see files that the agent changes with a shell command.
- When Salidium cannot judge an edit, the edit is made. Claude Code shows the reason.
- Codex runs a new hook only after you trust it in `/hooks`.
- On Windows, the guardrail for Codex says what it found but does not stop the edit.
- The guardrail of version 0.10.1 and earlier stopped no edit. Run the same command again to renew it.

### Trust zones and the NDA lock

A folder that you add with `salidium catalog add <path> --trust-zone=<zone>` can be found and compared
from your other repositories. The zone says from which ones:

- `client:<id>`: only from repositories of the same client.
- `personal`: only when you ask for it, with `--allow-personal`, `--trust-zone=personal`, or the box in
  the Explorer. This is the zone when you name none.
- `oss-reference`: from every repository, those of all clients included.

**A repository keeps the narrowest zone it was given.** When you add a client's folder and later the
folder around it as `oss-reference`, the client's repository stays with the client, in whatever order
you add them. The same holds after a rescan, when you move it, and for a second clone or a linked
worktree. A zone that you choose in the Explorer counts here as well. When two clients claim one
repository, neither sees it. To open a repository on purpose, add its folder again with `--widen`. The
command says which repositories changed and which kept their zone.

**In the Explorer you name the client.** When you add a repository there and choose **Client**, a field
asks for the name of the client and suggests one from the folder. Repositories see each other only when
you gave them the same name. Capitals and spaces make no difference: `Quokka Ltd` is
`client:quokka-ltd`. In version 0.10.0 this choice put every repository in one zone, `client:default`.
Those repositories keep it, and while more than one has it, the Explorer names them. To separate them,
add each one again with the name of its client.

**The NDA lock hides a repository from all others.** Set it with `salidium catalog add <path>
--nda-lock`, or when you add the repository in the Explorer. A locked repository appears in no list,
search, recall or comparison of another one, and cannot be compared with another one from its own side
either. That is the same on the command line, in the MCP tools and in the Explorer.
`salidium catalog add <path> --no-nda-lock` takes a lock of the catalog off. The Explorer asks a second
time before it takes one off. Your own list in the Explorer still shows the repository.

**An agent cannot choose its zone.** Over MCP the zone comes from the repository that the server was
started in. A request can name another zone, but only gets what both have in common. In a repository
without a zone an agent finds only what is `oss-reference`. Give it one with
`salidium catalog add . --trust-zone=personal`, or `client:<id>`. On the command line you are the one
who asks, so `--trust-zone` on `salidium catalog repos`, `search` and `recall` shows any zone you name.

The answers of `salidium_check_session`, `salidium_file_impact` and `salidium_repo_coordination` have the
field `unreadSessions` when the record of another session is damaged and could not be read. All three
scan within the 1,000 most recent sessions across all projects and stop once their limit is reached:
the first two check sessions that were at work in the last 15 minutes (up to 30), and the third uses
`limit` (default 20, max 100).

The server speaks MCP 2024-11-05, 2025-06-18 and 2025-11-25, which begin with `initialize`, and
2026-07-28, which has no handshake.

`salidium mcp install` changes only the command and arguments of the `salidium` entry in each agent's
configuration. The file as it was is kept beside it as `.salidium-backup`, a linked file stays a link,
and a file Salidium cannot read or change safely is left alone with the reason. When `salidium` is not
installed as a command, as with `npx salidium`, it registers `npx -y salidium@VERSION mcp` with the
version you ran, so run it again after an update. An agent starts that in the folder of your project,
where npx would take a program or a package of the project before the real one. So on a Mac and on
Linux the entry is a line for `/bin/sh` that goes out of the project first. An entry that version
0.10.0 or an earlier one made does not do that until you run `salidium mcp install` again.
`salidium mcp uninstall` removes the entry. Both leave an entry of that name that Salidium did not add as it is. If you chose a command with
`--command`, name it again.

`all` covers the agents found on this machine; name one to add it anyway. `CLAUDE_CONFIG_DIR` and
`CODEX_HOME` are followed, by the background service too, and `--config-dir=PATH` overrides them.

## Classifier behavior

Files that an agent changes with commands count like files it edits. Claude Code records them itself
when it runs in auto or bypass mode, and in every mode when `bashEditDiffEnabled` is `true` in its
settings. Salidium never changes that setting. Where there is no such record, the files are read from
the words of the command (redirections, `sed -i`, `mv`, scripts that name what they write). Their
lines are then not known, and a program that writes files without naming them is told as a command
that may have changed more files.

Words can be wrong: a branch is not taken, or a pattern matches nothing. So a change that only the
words of a command name is shown and takes no check away. The exception is a file of the session that
a command surely moved or removed: it needs a new check. When neither the output nor the exit code
proves that, the page says that whether the file was changed is not recorded. Where a session has no
other record of its changes, the page lists the named files as possibly changed.

The claim classifier is deliberately conservative. A statement it cannot place remains available in
the original record but appears under no unsupported heading. `salidium audit-claims` reports the
distribution by rule, messages that produced no claim, and deterministic samples for human review.
Its behavior can vary across providers and writing styles, so local measurement is more honest than
a universal accuracy claim.

```bash
salidium audit-claims --only=discovery --sample=20
salidium audit-claims --json
```

## Current limitations

Claude Code and Codex own their session formats, so adapters may need updates. Native Windows
history import works, but the live hook relay currently requires POSIX `sh` and `curl`. Raw evidence
can be inspected only while the provider-owned source file exists. Exact loss counts are unavailable
when the host is too saturated to record each drop. Local retention is session-level.
Except for the one time after an upgrade that [Deleting what Salidium recorded](#deleting-what-salidium-recorded)
describes, Salidium rewrites the store file only when you ask for it.

New stores use 16 KiB SQLite pages, an ordinary rowid `events` table, gzip BLOB event payloads above
1 KiB, and binary checkpoints. Existing stores are never rewritten during startup. After stopping
Salidium, `salidium storage optimize` builds a sibling copy, verifies every table count, a logical
SHA-256 over events and checkpoints, and both SQLite integrity checks, then swaps the verified file
atomically. The original stays recoverable through the final reopen. Collection is temporarily
paused during the operation and returns to its prior pause state afterward. Use this lossless step
before choosing retention solely to reduce file size.

See [Architecture](architecture.md) for the full evidence and storage model and
[Open-source boundary](open-source-boundary.md) for the exact hosted-service split.
