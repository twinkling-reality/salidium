# Changelog

## 0.12.0 - 2027-01-01

The first start is a setup that fills the screen, with five choices and a picture of what each one does.

**To update,** run `npx salidium@latest` once, also if Salidium starts when you log in to your Mac. Your
sessions, settings and connected agents stay.

- The first time, `npx salidium` opens a setup in your browser and asks nothing in the terminal. Five
  screens ask about the look, your agents, the start at login, the history and the explanations, and each
  shows what its choice does. Only the look changes at once, the rest with the last press.
- **Start At Login** is a button now, in the setup and under **Settings > Recording**. It took a command
  before.
- `npx salidium@latest` also updates a Salidium that starts at login. It asked for a second command
  before.
- The setup says how much room your sessions take each year at your pace, when your agents wrote
  something in the last 7 days.
- **Settings > Help > Setup** opens the setup again. It does not come by itself after this update.
- Without a browser, as over SSH or with `--no-open`, the terminal asks as before.

## 0.11.0 - 2027-01-01

The interface is made anew. A session shows its words on the left and what was recorded on the right, the
list begins with what needs you, and the code of a project opens in the same window.

**To update,** run `npx salidium@latest` once, or `npx salidium@latest service install` if Salidium
starts when you log in to your Mac. Your sessions, settings and connected agents stay. Every stored
session is read again in the background, because sessions are named in a new way. With thousands of
sessions this can take half an hour, and the pages answer meanwhile.

### The list

- **Needs You** stands first, with the sessions of all projects that need something from you, and the
  words below each name say what. Below it stands each project with its sessions.
- A session is named by what you asked. Notices of the agent's program are no longer taken for a request,
  and neither is the older conversation that Codex puts before one.
- A session that began with `/goal` is named by the goal, without the command.
- **Quiet** holds what rests for more than two days, **Empty** holds sessions without a request.

### The page of a session

- Your request and the agent's answer stand in the middle. Beside them stands what was recorded, in the
  order in which it happened, and it begins with the one thing that matters most: what the agent waits
  for, what failed, or what changed after the last check.
- A file or a check opens in its place. The name of a file in the answer leads to its changed lines, and a
  sentence such as "All tests pass" to the run it speaks of, if only one can be meant.
- The explanation stands before your request as a drawing of why and how.
- A session that changed thousands of files and ran many Git commands opens in about half the time.
- **Details**, the three dots over the record, holds the program, the model, the branch and the times, and
  **All Steps**, **Ask Another Agent**, **Copy Handover**, **Save Session**, **Raw Record** and **Delete**.

### Projects

- The name of a project opens its code in the same window, with the views **Map**, **Edits**, **Health**,
  **History** and **Compare**. The map shows each part above what it uses.
- The map says how many smaller parts it leaves out.
- When a project cannot be read, the page says why and what to do.
- On a Mac the list of projects answers in less than half the time, because Salidium starts Git itself and
  not the program of Apple that looks for it first.
- Ctrl+C ends a test run or an index also in the moment in which it is being started.
- Findings, rules for an agent and the topics of a comparison are written in plainer words.
  `salidium diagnostics`, `salidium review` and the tools for agents print the same ones.

### Settings and the Mac window

- Settings are one list. Contrast, transparency and motion follow your system.
- The window on a Mac is made of the system's own glass. It turns solid when you reduce transparency.
- The menu bar, the Dock and the app switcher call the program Salidium, and its dialogs carry its mark.
  Mission Control and VoiceOver name the window after the session that it shows.

### What went away

- The groups of the old list, its order by day, and the agent's name on every row.
- The shaded boxes, the menu **More** and the lines that only counted something.
- The sidebar, themes, colors and density of the Explorer, and the switch for higher contrast.
- The setting `ui.operationsDetail`, which had no effect any more. A file that holds it stays readable.

## 0.10.3 - 2026-12-31

Salidium answers again while it works through a long history. If you have many recorded sessions, 0.10.2
could stop answering after the update, and its menu bar item and pages with it.

**To update,** run `npx salidium@latest` once, or `npx salidium@latest service install` if Salidium
starts when you log in to your Mac. The rules for secrets changed, so stored history is gone over once
more in the background, and the private copies of repositories are made once more.

### Answers

- The status, for which the menu bar asks every few seconds, no longer reads recorded sessions. Until the
  checks of Palate and the captures of Noru are counted, it leaves them out. `salidium setup --json` gives
  `null` for the checks of Palate, which it does not count, and no longer 0. It leaves the captures of Noru
  out when it finds none on the disk, because it does not look into sessions.
- A long session from before an update is read in small pieces when you open it. You wait for that one, and
  other requests are answered meanwhile. Work in the background waits for it. While storage is optimized, it is read after that. On a full disk
  it is still read in one piece.
- The page of a very long session is made faster. For one with 100,000 entries it took a quarter of the time.
- On a Mac the service runs at the standard class. macOS held back the disk reads of a background job for
  seconds while other programs worked. Run `service install` once to get this.
- Going over older history takes about a fifth less processor time.
- Salidium no longer ends when an explanation is to be written and no file descriptor is free.

### Security

- Remote repositories: Salidium connects only to the public addresses that it checked, follows no redirect
  that it did not check, and applies the limit for downloads to git too. With `--mode git` this needs git
  2.37 or newer: an older one looks the address up again by itself. A VPN or proxy that answers with
  addresses from 198.18.0.0/15 is refused.
- A stored index that other users of the computer could have written is made again, and a damaged one can no
  longer point outside its repository. The SCIP index that you imported is used before one that lies in the
  repository.
- More key shapes of AWS and Stripe are hidden in code, and secrets in the names of branches.
- The commands that work with a repository no longer pass control characters in its names and code on to
  your terminal. They print them spelled out, for example as `\u001b`.
- `verify --run-tests` and `scip build` end a program at its time limit even if it ignores the request, with
  what it started. What moved itself to another process group can stay, and on Windows all of it can.
- The first Ctrl+C gives a test runner two seconds to end, also under `npx`, and the next one ends it at
  once.
- A request that waits for a long session is refused when you revoke its credential meanwhile, or remove the
  paired device that asked.
- A test runner that could not be started for lack of memory or processes no longer counts as a failed test.
- `storage forget` says so when another program still reads the Explorer's records and the deleted words are
  still in the file. It also deletes the result that `verify --session` stored under the agent's own id.

### Hooks and MCP

- `hook install` and `hook uninstall` keep hooks that you added beside those of Salidium, and leave settings
  alone that they cannot read.
- `hook install` no longer switches on a git hook of your own that you had switched off. One that holds only
  the lines of Salidium is switched on again, and the command says so. `hook status` shows a hook that git
  does not start as `switched off`.
- The MCP server answers a request that failed with its own id and the reason.
- `uninstall-hooks` says when the guardrail is still installed, and how to remove it.

### Explorer

- Looking at an old session no longer adds its repository to the list, and a relative path is refused.
- One very long word in a file no longer stops Salidium from answering.

## 0.10.2 - 2026-12-30

A security release. It also repairs checks that passed without having looked, and answers about code
that were wrong or left something out without saying so.

**To update,** run `npx salidium@latest` once, or `npx salidium@latest service install` if Salidium
starts when you log in to your Mac. Your sessions, settings and connected agents stay. Then:

- Run `salidium hook install` and `salidium mcp install` again if you use them. Git hooks and entries of
  an older version keep working, with the faults named below.
- Set locks again: `catalog add --nda-lock` was never stored. `salidium catalog roots` shows what holds.
- If commits are blocked by rules that `invariants init` wrote, run `salidium invariants init --force`.
- In CI, treat the new exit code 3 ("not everything was checked") like a failure.
- The first command in each repository takes longer once. Make exported checkpoints and SCIP indexes again.

### Security

- **Programs from a repository.** A repository can name programs in its own git settings. 0.10.0 and
  0.10.1 could start such a program while they read a folder that came with its own `.git`, for example
  from an archive. A repository that you cloned does not bring such settings along. Salidium now starts
  none of them. It also starts no `git`, indexer or other tool that a project put in front of the PATH.
- `npx salidium` itself still takes a package named `salidium` from the project you are in. In a project
  that you do not trust, use a global installation: `npm install -g salidium`.
- **Clients stay apart.** `catalog add --nda-lock` locks, and a locked repository appears in no list,
  search or comparison of another one. A repository keeps the narrowest zone it was given. Agents over
  MCP get the zone of the repository their server was started in, and are told nothing of recorded
  sessions in another client's or a locked repository. In the Explorer you name the client; until now
  all clients shared one zone.
- **Secrets.** Salidium hides more passwords and keys in the code it reads, such as the item after
  `"--password"` in a list, and fewer ordinary settings such as `partition_key`. More files that usually
  hold secrets are left out. This is a net and no proof: some rarer ways to write such a list are still
  shown, and the text of recorded sessions has rules of its own, which do not know the list form yet.
- The file of `doctor --bundle`, made for bug reports, no longer holds parts of paths with names of people,
  projects or clients.
- **Deletion.** `storage forget` also deletes the copies of source code, takes the names of a repository
  out of what is stored beside other ones, and names what stays. A deletion that could not finish ends
  with exit code 1.

### Checks that passed without looking

- `verify`, and `review` with a `--fail-on-` option, end with exit code 3 when no gate failed but something
  was not looked at: a file that could not be read, a rule that could not be checked, a rules file that is
  missing, broken or ignored, a folder in a rule that is not there, a test runner that is missing, or a
  search that ran out of time. The result names each of them.
- An option that is mistyped or has no value ends every command for a repository with exit code 2. An empty
  `--base=` from a variable in CI passed before, and `tests --bsae=HEAD~1` said "0 tests".
- The pre-commit hook checks what is staged, and the pre-push hook checks the commits that are pushed. One
  that cannot check says so and lets git go on. The guardrail for Claude Code and Codex checks the edit
  itself and stops it when it would break a rule.
- A change is judged by the rules from before it. Rules see path aliases, `import()`, `require()`, workspace
  packages, Python `import a.b`, and Vue and Svelte files.
- Up to 5,000 changed files are reviewed instead of 500.
- `verify --run-tests` runs up to 100 test files, needs at least one test that ran, and names the one that
  failed. `verify --patch` ends with 1 when the patch is blocked.
- `verify_change`, the tool for agents, fails when a `must` rule is broken, also when no gate was asked for.

### Answers about code

- A change inside a function whose return type is written out was called low risk with no affected file.
- The risk of a change counts only files that are surely reached, and a high risk says why. An edit of
  comments reaches no file. A deleted file or a removed export that is still used is a high risk.
- `graph impact` lists up to 2,000 places instead of 24, and what uses a constant or a type. It sets the
  files apart that a name alone points to, and names what it leaves out.
- `salidium tests` finds tests through path aliases, `import()`, workspace packages, Python modules and Go
  packages.
- `review` and `tests` agree on which changed files have tests, also after several edits, and say when only
  a name points to a test. `review` counts all it finds and says how much its lists leave out.
- Data flows are found in many more places: request handlers without a name (Express, Koa, Hono), Next.js
  pages and routes, NestJS, FastAPI and Flask, gin, echo, fiber and `net/http`, axum and actix, raw queries
  of Prisma, Knex and Django, and long files. A result with none says which code the search knows.
- New finding `open-redirect`: a redirect to an address from the request. It counts for `--fail-on-dataflow`.
- `OrderForm(` in a Django project is no longer a file operation, and a request to a fixed host no longer
  a danger.
- `verify` lists the data flows with their places. It gave only their number.
- `diagnostics` counts all it finds and no longer stops at 12 of each kind. It no longer takes `case 'x':` for
  an event that nobody sends, or `new Doc()` in built JavaScript for a gRPC client. In the Explorer, the
  number at Repo health leaves out what only describes the code, such as hotspots.
- "Complete" and "proved unused" are not said when something was cut, left out or used in another way.
- Users that were missing without a word: TypeScript without semicolons, functions that go out in a default
  object, Python names taken through their package or in an f-string, types in the results of Go functions,
  and Rust paths without `use`.
- `diagnostics` lists far fewer exports as unused that are used, and no interface that an edit deleted.
- Rust: a repository with a type named `Value` (serde_json, serde_yaml) no longer runs without end.
- `review` of files with thousands of functions, and `graph impact` for a file that many others use, took
  up to two minutes and now take seconds.
- Commands no longer end with "re.names.has is not a function", and one uncommitted line no longer stops
  them in a repository with more than about 120,000 declarations.
- `--precise` and `checkpoint build` say that the compiler index is not part of this version. They said
  that a build had failed.

### Explorer, storage and sessions

- The Explorer finds what you just edited, notices another commit, and no longer shows the map of one
  repository under the name of the next. It stays usable while a large project is read.
- `stop` and `storage forget` work with a full disk. `salidium storage` counts the copies of source code.
- On Linux, Salidium no longer ends when the system allows no more file watches. What is new then comes up
  to a minute late, and `doctor` says what to raise.
- A damaged repository, or one that is deleted while it is read, no longer ends the service.
- A file is no longer listed twice in a session whose state was made again.
- `doctor` accepts the hooks of other tools in any order. Node 24.0 to 24.14 no longer prints a warning
  about SQLite with every command.

## 0.10.1 - 2026-12-27

A refined two-pane layout for the session page and session list, built on the same 0.10.0 data and
recording layer.

- Full-height left sidebar with three groups (`Needs you`, `Working`, and `Recent`), collapsible
  `Empty` and `Archived` sections, single-line rows, and status tags only on sessions that need you.
- Right-aligned top utility bar inside the main pane (`Explorer`, `Map`, `Archive`, `More`,
  `Settings`, and theme toggle) with accessible icon labels and 36px touch targets on narrow screens.
- Centered session hero with project, branch, commit, agent, and model chips, a single verdict bar
  that keeps ambiguous multi-check failures neutral, and underline tabs for `Overview`, `Files`,
  `Checks`, `Activity`, and `Turns`.
- Restored architectural `WHY` and `HOW` explanation diagrams with WCAG AA contrast in both light
  and dark themes, aligned proportional file-churn summary bars, and full recorded facts (`Plan`,
  `Git`, `Steps`, and `Agent`) on the `Checks` tab.
- Preserved honest notices for ended waits, ambiguous checks, and unavailable second opinions, plus
  keyboard focus handoff when asking another agent or closing panels.
- Updated `apps/site` screenshots, GIFs, WebP films, and docs captures to match the 0.10.1 interface.

## 0.10.0 - 2026-12-27

Each session of your coding agents now has one page: what you asked, what the agent answered, and what
Salidium recorded. The list starts with the sessions that need you. Many views of 0.9.0 are gone, and
so are its warnings about risky commands: see "What went away". What each of them became stands at
https://salidium.com/docs/update.

**To update,** run `npx salidium@latest` once. If Salidium starts when you log in to your Mac, run
`npx salidium@latest service install` instead. Your sessions, settings and connected agents stay.
Salidium then processes the stored sessions again in the background.

**Check one setting** if you ever changed how long sessions are kept. 0.9.0 could forget that choice at
a restart. Run `npx salidium retention` and see whether the line "Policy" shows the limit you want.
Sessions that 0.9.0 already deleted because of this do not come back.

## The new page and list

- Beside your full request and the full answer you see how the last run of each check (a test, a
  build) ended and which files changed after that run. "Activity" lists every step.
- Salidium no longer marks a session as verified. The page says: "Neither this page nor passing tests
  show whether something you asked for is missing."
- At the top of the list are sessions that wait for you, are at work (less than 15 minutes since the
  last activity), have a question in the last answer, ended without a final answer, have a failed
  check, or have files that changed after the last check. "Archive" takes a session out of the list
  and deletes nothing.
- "Search all sessions" also looks in requests, answers, commands, results, file paths, branch, and
  changed lines. Salidium prepares this in the background after the update. Until then it finds a
  session by its name, project and folder.
- The page lists the files that a shell command changed, where the agent recorded them or the command
  names them. Version 0.9.0 left them out.

## Ask another agent

- **Ask another agent** starts a second agent in your own Claude Code, only when you press it. It
  reads the conversation of the session and the files of the project, changes nothing, and writes on
  the page what is missing or still open. **Stop** ends it. It has five minutes at most.
- The conversation goes to Anthropic with known kinds of secrets removed. The files it reads go there
  as they are. Each question counts toward your plan or credits, like one in a new chat.
- Files that by their name can hold credentials, such as `.env`, are closed to it, and the page says
  which changed files it could not see.
- The button is there for sessions of Claude Code on a Mac once explanations are turned on (not in
  "Local only", the default, and not with a local model). Where it is missing, the page says why and
  offers **Copy the question**. Its answer can be wrong.

## What went away

- The views Overview, Steps and Why & How. Written summaries are now under "Explanation".
- Rewind (a session at an earlier moment) and the count of what is new since your last visit.
- History and its filter. "Activity" has no filter.
- The drawings of changed files and their connections. The project map is under "More" (and is hidden
  when a session changed no files).
- Evidence, with the table of all checks and the files each one covered. The page shows the last run
  of each check. You find earlier runs under "Activity".
- The marks "Verified" and "Unverified", the coverage in percent, and the list of points to review.
- Warnings. Salidium no longer points out risky commands, such as a recursive force delete. When the
  agent claims passing tests or checks and none is recognized, the page prints:
  "The agent reports passing tests: “<quote>” Salidium recognized no passing run in this session."
- Personalize, the summaries in your own terms. "Delete saved terms" in Settings removes yours.
- Customize, with your own colors, spacing and exported styles. Light and dark stay.
- In the list: the old groups Review and Recent (Working remains only for sessions with activity in
  the last 15 minutes), "14h ago", the number of changed lines, and the icons of agents and apps.
- The newest session no longer opens by itself, and the key `h` does nothing.

## Your history

- Your limit for old sessions is kept across restarts.
- A session that you continue is no longer deleted because of its older date.
- What your agents do while the disk is full is kept and stored later. Salidium says at once that the
  disk is full, and no longer stops because of it.
- What they do after `npx salidium pause` is never recorded, not even after you resume. Only its time or
  `npx salidium resume` ends a pause. In 0.9.0, looking at the status ended it.
- After a normal stop and start, Salidium no longer warns that something was not recorded.
- `npx salidium storage compact` no longer needs as much memory as the history is large. When the history
  reaches its warning size, 5 GB by default, Salidium says how much can be freed, and how.
- A session with many thousands of steps no longer holds up Salidium for minutes.
- For the search, Salidium keeps up to 60 KB of text for each session on your computer (covering
  requests, answers, commands, results, file paths, branch, and changed lines), so 1,000 long sessions
  add about 65 MB. That text is erased with its session. You cannot turn the search off, but a limit
  for old sessions also limits this text.
- When you delete a session, its text is erased from Salidium's database. The agent's own file of the
  session stays.

## Test results

- No longer counted as passed: output that was cut off, a run without any tests, and a result that is
  older than the last change a command made to the files. A run of only some tests is named as such.
- No longer counted against a session: documentation that changed after the tests, and a test program
  that is not installed. "The tests fail" is no longer mistaken for a claim that they pass.

## Secrets

- Salidium removes more passwords and keys before it stores anything: from changed lines, and from
  what commands and scripts read from or write to a `.env` or key file. After the update it reads
  your stored commands and their output once more with these rules. The agents' own files are not changed.
- It does not find all of them. A password made of ordinary words stays, and so does a secret that
  reaches the file in a less direct way (`exec > .env`, `awk`) or goes to a tool such as
  `gh secret set`.
- Old text from 0.9.0 can remain in the database file. Salidium rewrites the file once in a worker
  thread to remove it, but not if it is larger than 2 GiB (2.15 GB) or the disk lacks room for the
  live store plus headroom (and another copy if temporary storage shares the filesystem). Then run
  `npx salidium storage compact` yourself.

## Repairs

- Several open windows no longer block each other. In 0.9.0 three were enough, and the next one stayed
  empty.
- In Firefox, a second window now updates too.
- Sessions of the newest Codex (0.151) show their requests and answers.
- An explanation that Codex 0.151 writes no longer uses its web search.
- If you remove the version of Node that always-on mode was installed with, Salidium cannot start any
  more. `npx salidium status` and the menu bar now say so, and name the command that repairs it.
- Always-on mode finds a local Ollama on another port, if `OLLAMA_HOST` was set when you installed it.
- One damaged settings file no longer keeps Salidium from being connected to your other agent.
- A model named `<synthetic>` no longer appears.

## New commands

- `npx salidium setup` connects your agents, and `npx salidium uninstall` removes Salidium from them.
- `npx salidium companion pair` lets a phone or tablet on your network read your sessions. It asks
  first. The connection is not encrypted unless you give it a certificate.
- `npx salidium check-session` tells a script what is unresolved in a session.
  `npx salidium mcp install all` gives your agents the same information.
- Commands accept part of a session's id or words from its name. Only `forget` needs the full id.
- Experimental: `npx salidium explore` shows a repository as a map of its folders and files.

## Good to know

- `npx salidium show --brief`, the short report for agents, and "Save as a file" still use 0.9.0
  terminology, such as "unverified" and `verdict`, so tools built on those outputs keep working.
- `npx salidium restart` no longer prints the sign-in key when a script runs it.
  `npx salidium consumer create` makes a read-only key for scripts.
- If 0.9.0 wrongly recorded a subagent's tests as passed, that stays until the subagent runs again. The
  page can then say: "The records of this run contradict each other."
- We have not tried the new page with a screen reader or on a real phone.
- You can go back to 0.9.0. Archived sessions are then in the list again. If you deleted sessions,
  start 0.10 once more first. Otherwise their text can remain in the database.

## 0.9.1 - unreleased

Not released on its own; its repairs are included in 0.10.0 above.

## 0.9.0 - 2026-11-10

- Read Codex homes and OpenCode stores that another local tool keeps for the agents it runs, beside
  your own. `SALIDIUM_EXTRA_CODEX_HOMES` and `SALIDIUM_EXTRA_OPENCODE_STORES` each take absolute
  paths separated by `:`, and one part of a path may be a `*` pattern so a folder per task needs one
  entry. A pattern matches real folders and files only, never links, and new matches are found
  while the daemon runs. The default Codex home and OpenCode store are always read and nothing
  changes when the settings are absent. Sessions are still looked up by the agent's own session id,
  so the consumer contract is unchanged; a tool can tell from `salidium.version` in the discovery
  document, 0.9.0 or later, that the installed Salidium reads these settings. Each OpenCode store
  is polled and backs off on its own, so one unreadable store holds back no other.
- The report opens with an interactive session canvas that adapts its layout to what the session
  did. **View** switches between **Overview**, **Steps**, and **Why & How**; **Detail** moves
  between **Summary**, **Standard**, and **Full**; and **Customize** sets layout direction, density,
  connector style, colors, and which blocks show. Colors are checked for perceptual contrast across
  the backdrop, container, and card tiers, and a style can be exported and imported. With a mapped
  repository, **Overview** places changed files in their modules with their dependency edges and
  nearest dependents.
- See and reclaim storage: `salidium storage` reports total size, reusable space, layout, and
  projects. `salidium storage forget --project <path>` and `salidium storage forget --all` preview,
  then delete, one project's sessions or every session while keeping settings, consumer credentials,
  and hooks. `salidium storage compact` coordinates a brief pause and returns reusable pages to the
  operating system. Every deletion records tombstones so deleted transcripts are not imported again.
- On macOS, **Open Salidium**, **See What Happened**, **Storage...**, and **Local Operations...** in
  the menu open a native window that shows in the Dock and `Cmd+Tab` while it is open; **Open in
  Browser** remains. The menu's status reads the size of the session history it is recording.
- A pause set by `salidium stop` now lasts across inspection and configuration commands until you
  start, open, or resume Salidium, instead of being cleared by the next ordinary command.
- A link on another site can open Salidium's interface. Only a top-level navigation to the shell
  page with no query is allowed; the page holds no session data, cannot be framed, and severs the
  page that opened it. Every other cross-site request is still refused.
- Every tab shares one sign-in while the daemon runs, so a link that names a session opens it
  without a terminal step. A token from an earlier daemon run is refused once and forgotten in
  every tab.

## 0.8.3 - 2026-10-08

- Rewind is a tray revealed beneath the report instead of a scrubber at its foot. One horizontal
  rail shows each turn as a pastel band that keeps its color, and badges with icons for activity,
  checks and commits; a badge with a count groups nearby events, and a failed check takes priority
  in its icon. Choose a turn or badge to jump there, or drag the playhead or use the arrow keys to
  step through changes. **Now** returns to the current report and follows live work, a finished run
  offers **Whole session**, and choosing Rewind again or pressing Escape hides the tray and keeps
  the selected moment.
- Find `git` and the other programs Salidium runs when the daemon runs as the macOS service. The
  service's working directory is `/`, and the check that keeps a project's own binaries away from
  the daemon read that directory as containing every path, so `/usr/bin/git` and every other
  executable were refused. Under the service, sessions recorded no git snapshots, so reports and
  the "Where it sits" panel had no commit to anchor work to, the project map could not read a
  repository, and the explainer could not find `claude` or `codex`. A Windows drive root such as
  `C:\` no longer matches every path on that drive either.
- Show an OpenCode tool call as soon as it is running or finished, rather than once the whole step
  finishes. A read, edit or command now appears while the model is still working through the step.
  Its text, reasoning and usage still wait for the step to finish, so a partial message is never
  stored, and reading the finished step again does not duplicate what was already shown.
- An OpenCode session with a hosted explainer (Claude or Codex) now says its explanation is
  unavailable instead of that none has been attempted, since a hosted explainer never explains an
  OpenCode session. The local Ollama explainer still can. This is reported on every read,
  including for sessions stored earlier, and a changed explainer choice applies without a restart.
  An explanation that failed or was unavailable is now saved even when the session has no new
  event to store.

## 0.8.2 - 2026-10-02

- Read a session's activities, files and subagents by own entry only, so a call id or path named
  `constructor`, `toString` or `__proto__` is recorded like any other instead of crashing the
  reducer or reaching `Object.prototype`, including in a state scrubbed back on the timeline.
- The consumer boundary no longer gives a secret it finds the number of a placeholder stored in a
  later field. It numbers what it finds past every placeholder stored anywhere in the report or
  list entry it is building, so a placeholder never names two secrets there. It uses one redactor
  per report or entry rather than one for the daemon's life, so numbers no longer depend on which
  session or request came first. A secret found only at the boundary gets a new number even when a
  stored placeholder in the same report stands for it, and placeholders in two list entries are
  numbered by their own sessions. A placeholder number above 1,000,000,000 is not one of
  Salidium's and is not reserved.

## 0.8.1 - 2026-10-02

- Redact credentials written as JSON, YAML, HTTP headers, and environment variables. The key
  rules needed the separator right after the key, so the closing quote of a JSON key hid
  `{"password":"..."}`, `"api_key": "..."` and `{"Authorization":"Bearer ..."}` from them. Now
  covered: quoted keys, including JSON escaped inside a JSON string as a raw provider record holds
  it; quoted values with escaped quotes, replaced whole so a redacted JSON document still parses;
  `Authorization` with a Bearer, Basic or Token scheme, `Proxy-Authorization`, `X-Api-Key`,
  `X-Auth-Token`, `X-Access-Token`, `Private-Token` and `X-Goog-Api-Key` headers, also after a
  prefix such as `HTTP_AUTHORIZATION=`, `requestAuthorization:` or `http.extraheader=`, in curl commands and logs; and
  `NAME=value`, `export NAME="value"` and compose `NAME: value` forms, read to the end of the
  value. A key that names a credential with a quoted value, or an environment variable's name, is
  enough evidence for a value of six characters, so `{"password":"hunter2"}` and
  `DB_PASSWORD=hunter2` are redacted. Other values keep the earlier bar. A repeated secret keeps
  one placeholder whether it is bare, quoted, or escaped, though a header and a key-value pair
  still get separate placeholders. A placeholder already in a text keeps its number when that text
  is redacted again. The consumer boundary redacts a document's fields one at a time, though, so a
  secret it finds first can still share a number with a placeholder stored in a later field.
  Not covered: an unquoted lowercase key with a short value (`password: hunter2` in YAML,
  `password=hunter2` in an ini file); a quoted value containing whitespace beyond the leading run
  the earlier rules read; the part of an unquoted environment value after a `,` or an unclosed
  `[`, which reads as the end of the pair; values made only of letters, `.`, `_` and `-` other
  than a Basic credential; keys after a colon, as in an `.npmrc` `//host/:_authToken=`; YAML
  block scalars; URL query parameters; command-line flags such as `--password value`; and
  cookies.
- Events stored before this release are not redacted again. Stored events are immutable, and
  `salidium reingest --all` re-reads provider files but never rewrites an event it already holds,
  so older rows keep their earlier redaction in the session view, search, the owner API, and what
  the explainer is sent. Text that crosses the consumer contract and raw records opened as
  evidence are redacted with the current rules when they are read, so they are covered. A
  reingested record whose redaction now differs from its stored event is not fingerprinted, and
  its raw evidence may keep asking to be re-ingested. `salidium forget <id>` removes a session
  whose stored text holds a secret.
- Reads of sensitive files stay out of stored events and the raw view however a tool spells the
  path. Salidium used to compare a path as given, so `file:///repo/%2Eenv`, `.ENV`, `.env.`,
  `/repo//./.env`, `src/../.ssh/id_rsa` or `.env::$DATA` read the file without suppression. It now
  compares every spelling a tool might open: as a `file:` URI's path, percent-decoded, with
  separators, `.` and `..` segments, trailing dots and whitespace, NTFS streams and Windows drive
  prefixes normalized, and without regard to case. The comparison is lexical and never touches the
  filesystem. A URI (a `file:` value, or a `uri`, `url` or `href` argument) that cannot be decoded
  counts as sensitive; in an ordinary path a `%` that is not a valid escape is literal, so
  `docs/100%.md` stays visible. This applies to Claude Code, Codex and OpenCode alike.
- More reads count as reads of a sensitive file: a search inside one (Grep over `.env`), a command
  that fails after printing one (`cat .env; exit 1`), a file moved out of a sensitive path, a Codex
  `view_image`, the MCP filesystem tool `read_media_file`, and an MCP path argument too long to keep
  whole.
- More shell commands count as printing a sensitive file: through `sudo`, `env`, `command`, `nice`,
  `time`, `timeout`, `nohup` or `xargs` (option clusters such as `sudo -Eu root` included); with
  readers such as `tac`, `nl`, `base64`, `xxd`, `od`, `hexdump` and `strings`; by input
  redirection (`< .env cat`); across a line continuation; by a glob that carries enough of a
  sensitive name (`.env*`, `.e*`, `*.pem`, `cred*`, `id_*`, `~/.kube/*`, but not `*.json` or
  `package*.json`); as `git show <rev>:.env` or `git cat-file -p <rev>:.env`; and inside `$(...)`,
  `bash -c` or `find -exec`. A grep, sed or awk pattern, `git log -S` or `--grep`, and filters such
  as `--exclude=.env` are not read as paths, and `set -e` or `export FOO=1` no longer hide a
  command's output; only a bare `set` or `export` counts as a dump.
- Known limits: a recursive search of a directory that merely contains a sensitive file
  (`grep -r KEY .`), output lines whose `path:` prefix names a sensitive file, names reached by
  indirection (`f=.env; cat "$f"`), PowerShell, `cmd` and interpreter readers, `yq` given only a
  file (`yq secrets.yaml`, `yq .env`), Claude Code's Grep `glob` argument, `git show :0:.env`, and Windows 8.3
  short names are not recognized.

## 0.8.0 - 2026-10-02

- Experimental: see where a session's work sits in its repository. A session's report gains
  **Where it sits**, which places each changed file in its module, shows what it imports and what
  imports it, and can widen to the modules that depend on them. Everything shown is read from
  committed Git objects at the commit the session was observed at: the latest turn end, else the
  start. Nothing is matched by name, no model is called, and a file that is not in the map at that
  commit says so in plain words. JavaScript and TypeScript are mapped file by file; C# is placed
  by assembly only.
- Salidium reads a repository only after you allow it: `salidium map allow <repository>`,
  `salidium map list`, `salidium map revoke <repository>`, and `salidium map show` to print a
  map. A linked worktree is allowed through its main repository. Allowing records the repository's
  Git directory and a later read is refused if it changed. Tools you have given a consumer
  credential can read the committed structure of a repository you allow, at `/project-map/v0`,
  listed under discovery's `experimental`. Maps are built on request only, never at startup,
  bounded in size and time, and a repository Git could be tricked into reading elsewhere for
  (alternates, a crafted `commondir`, symlinked object stores) is refused.
- The experimental documents `salidium.project-map` v0 and `salidium.execution-links` v0 carry no
  compatibility promise yet. Consumer contract 1.1 is unchanged.
- **Where it sits** stays cheap while it is open: it checks only the text it shows, serves the same
  document again while nothing in the session or the allowed repositories changed, refetches at
  most once every 15 seconds while a session is changing, and rate limits commit lookups, which it
  remembers per allowed repository.
- Two writers can no longer edit `consumer-credentials.json` at once. A lock left by a process that
  died is taken over in one exclusive step instead of being removed by path, and an owner file
  that cannot be read yet is treated as unknown rather than dead. Older releases still respect the
  lock.
- Tests that wait for a canceled Ollama request now wait on what they observe, not fixed delays.

## 0.7.0 - 2026-10-02

- Observe OpenCode 2.x sessions, read only, as the provider `salidium/opencode`. Experimental and
  off by default; turn it on with `salidium config set providers.enabled
  claude-code,codex,salidium/opencode` or the providers setting in Ingest & Storage. Salidium reads
  OpenCode's own store (`$XDG_DATA_HOME/opencode/opencode.db`, else
  `~/.local/share/opencode/opencode.db`) through a read-only connection that cannot reach its
  credential or account tables, and never connects to an OpenCode server, installs a plugin, or
  changes OpenCode's configuration. Reports cover turns, messages, file changes with line counts,
  commands with their exit codes, reads and searches, subagents, and token usage. A consumer looks
  a session up by provider `salidium/opencode` and OpenCode's own `ses_` id. Verified against
  OpenCode 2.0.18. When OpenCode replaces a whole file it does not record what the file held, so
  the removed line count is only a lower bound and consumer contract 1.1 says so
  (`linesRemovedExact: false`).
- Each command in a Codex code-mode session shows once. With hooks on, a command used to appear
  twice, as the code cell and as the hook's own record. From Codex 0.149, which records every
  process it starts, each process is its own command with its own exit code and output, and the
  cell that ran it is a step. So `npm test` and `npm run lint` in one cell pass or fail separately,
  where together they read unknown. Rollouts from Codex builds before 0.149, or that name no
  version, read as before.
- Let a local Ollama model write the Why and How explanation, with nothing leaving the machine.
  Choose **Local model** under Models & Usage, or `salidium config set explainer.backend ollama`,
  then pick one of the models Ollama already has installed; there is no default model and Salidium
  never downloads one. The daemon calls Ollama directly at `127.0.0.1:11434`, accepts `OLLAMA_HOST`
  only when it names a loopback address, refuses redirects, and bounds the reply like the CLI routes.
  `auto` never chooses it, and when it cannot run nothing else is tried in its place. Builds that
  cannot hold an answer to a JSON Schema (Ollama's 501, as MLX builds give) are asked once more with
  the schema in the request. Ollama cloud models, which Ollama forwards to ollama.com, are neither
  offered nor used. Personalize uses the same route when it is selected.
- Opening an older session right after upgrading no longer holds Salidium up. A new release that
  changes how sessions are read used to replay a stored session in one piece the first time it was
  opened, and a large one could stall hooks, the CLI and `salidium stop` for seconds. Salidium now
  brings stored sessions up to date in the background after it starts, newest first, in small
  slices that let everything else run between them, pausing while collection is paused or
  maintenance runs. `salidium status` shows it as "Updating session history: n of m". A session
  you open before it is reached is updated on opening, as before. Checkpoints left by the older
  release are removed as each session is updated. SQLite reuses that space inside the file; run
  `salidium retention compact` if you want the file itself to shrink. On a large store the
  background pass takes minutes, and Salidium answers throughout, more slowly than usual while it
  runs. Once a session has been updated it opens as quickly as before the upgrade.
- Salidium no longer runs `git status` in the repositories agents work in. A repository's own
  configuration can make `git status` run commands, so a repository an agent was working in could
  have run code as Salidium. Repository snapshots now read only the top-level directory, HEAD and
  branch, with an environment that passes no `GIT_` variable, and no longer list uncommitted files.
- A turn end that came right after a commit could go without a repository snapshot. Every turn end
  now gets one, and each snapshot records which boundary it was taken at.
- Stop a full process table from writing hook envelopes that name no provider. The relay built the
  provider part of a queued file's name in a subprocess, and when that fork failed it wrote
  `_<time>-<pid>-<random>.json` and carried on. The drain read those as a disabled provider and
  kept them forever, which held the queue's oldest item at the day they were written. The relay now
  names the provider without a subprocess, and refuses an id with more than one slash. An envelope
  that still names no provider is quarantined unread with an `.unattributed` suffix, up to 1,000
  quarantined files, and each drain pass that quarantines any records one collection gap without a
  loss count.
- Recover the relay's quota lock after a sender dies while reclaiming it. A reaper that the shell
  abandoned mid-reclaim, for example when it could not fork under a full process table, left its
  reaping directory in the spool for good, and every later sender that met a dead owner's lock then
  waited out its whole attempt budget. The daemon now removes a reaping directory dated more than
  five minutes from now in either direction and leaves the lock itself to the relay's owner check.
  Recovery needs the daemon running; while it is down, spooling senders still spend their attempt
  budget. A reaper paused for longer than five minutes, by SIGSTOP or a sleeping laptop, could
  overlap another, which at worst puts a few files over the pending ceiling and never loses data.
- Count quarantined files apart from waiting work in `salidium maintenance queue`, and measure queue
  age, the drain result, and the storage optimization precondition from waiting work only.
- Consumer contract 1.1, for tools that read Salidium's reports (`@salidium/consumer-contract`
  1.1.0, additive to 1.0). A report says which commit a session started from and stood at after
  its latest turn, in which repository, and which Git working tree holds each changed file,
  including a linked worktree outside the directory the session started in. Salidium reads that
  from Git's own pointer files while the change happens, without running git or reading file
  contents, under the same setting as git snapshots. Line counts say when a removed count is only
  a lower bound. Discovery lists the agents the daemon watches and any experimental local
  contracts it serves.
- To bring sessions recorded before this release in line, run `salidium reingest --all`. For Codex
  code-mode sessions it adds each process's exit code without adding a second row. Sessions
  stored before this release keep their cells as commands, and where a hook had already recorded a
  process, those older sessions keep the duplicate they had: removing it would mean retracting
  checks and history already derived from it. If you use the macOS always-on service, run
  `salidium service install` first so the service runs the new copy.
- Downgrade note: once the explainer backend is set to `ollama`, Salidium 0.6.x cannot read
  `operations-config.json`. It uses the previous saved copy when that is readable and otherwise
  falls back to safe defaults for every setting, with explanations off. Set the backend back to
  `auto`, `claude` or `codex` before downgrading to keep your choices.

## 0.6.1 - 2026-10-02

- Record file changes from current Codex builds. Since Codex 0.144, applied patches are written as
  `FileChange` items instead of patch events, so sessions from those builds reported "No files
  changed" even when they made commits. Salidium now reads those items, including patches applied
  inside code-mode cells and file moves.
- Read each Codex command's exit code from its `CommandExecution` item, so a test, build, or lint
  run in a recent Codex session shows whether it passed instead of unknown. Commands in code-mode
  cells written with a quoted `"cmd"` key are recognized too.
- After upgrading, run `salidium reingest --all` so sessions recorded before this release are read
  again with these rules. If you use the macOS always-on service, run `salidium service install`
  first so the service runs the new copy.
- Add a validation record for an evidence-linked project map, `docs/project-map-validation.md`,
  with its prototype scripts. It is an experiment: nothing in the CLI or daemon serves it.

## 0.6.0 - 2026-09-26

- Add a read-only consumer contract, so a tool on the same machine can read Salidium's session
  reports without the owner token. It lives under `/consumer/v1` with its own credential, created
  with `salidium consumer create <label>`, listed with `salidium consumer list`, and revoked with
  `salidium consumer revoke <id>`. The credential survives restarts and cannot write, delete,
  configure, ingest hook events, or cause a model call. A report carries findings with their
  provenance and no prompts, full messages, command lines, or output. Discovery is
  `~/.salidium/consumer.json`, which holds no secret. See ADR 0005.
- Add `@salidium/consumer-contract` with the contract's types, runtime schemas, generated JSON
  Schema, and retained fixtures, published separately from the CLI as a `1.0.0` release candidate.
- Say how Salidium knows a session is waiting. A permission request, a notification, or a question
  tool call is observed; a question Salidium only read in the agent's final message is the agent's
  word, and the verdict now labels it reported instead of observed.

## 0.5.0 - 2026-09-09

- Add `--no-resume`, so a caller can run a command without clearing a pause the reader asked for.
  Implicit resume exists to clear a marker whose owner has died: a pause is a lease that the running
  daemon expires, so a daemon that crashed while paused leaves collection stopped with nothing able
  to restart it, and ADR 0003 makes the next ordinary command that recovery step. The flag is for a
  caller that has already seen the daemon answer, and so cannot be in that case, and whose surface
  cannot show the reader that recovery happened.
- Never resume collection from a private worker entrypoint. The daemon schedules that work itself,
  so it must not be a way to begin recording again on a Salidium that was deliberately paused.
- Stop the menu bar from resuming a pause you asked for. It only offers actions after a live health
  response, so it can never be in the crashed-daemon case implicit resume recovers from, and it
  sends command output to the null device, so choosing **Open Salidium** on a paused Salidium
  started recording again with nothing anywhere saying so. It now passes `--no-resume`. **Store One
  Batch Now** no longer appears while paused either, where draining is a no-op and only appeared to
  work because running the command resumed collection first.
- Say what is happening in the menu bar instead of reporting readings. It led with a row naming the
  application, which the icon it was opened from had already established, and then six equal rows of
  internal state, one of which was the daemon's own process id and another of which was a queue
  depth whose normal value is zero. It now leads with one sentence in the words the alert already
  uses, followed by the action that answers it. A finished maintenance operation is no longer shown
  as though it were still running, the queue row appears only when work is actually waiting, and the
  alert count is replaced by what the alert says.
- Tell the truth about whether work is being recorded. `Recording · On` meant only that the pause
  marker was absent, so it stayed on while a provider's hooks were invalid or no longer trusted. The
  menu now reads per-provider hook state and names what is wrong in the words the interface already
  uses, so hooks that need repair are not reported as a provider that is not connected. A provider
  that is not installed, or that you disconnected on purpose, is not a fault and is not mentioned.
- Draw the menu-bar icon as the Salidium mark, as a template image, so macOS renders it on light and
  dark menu bars and while the menu is open. It was a generic filled checkmark with template mode
  turned off and a colour applied by hand, which identified no application and opted out of that
  rendering. State is now a change of shape, not of colour alone, which is also the only option a
  template image leaves: the system paints it one colour, so an amber badge and a red one would
  arrive identical.
- Show what local storage is doing in the menu rather than only how large it is, with a bar against
  the configured warning size and the growth per day at the current rate, which the interface
  already computed and the menu did not.
- Show that a menu action is running. Choosing an item closes the menu, so **Store Waiting Files
  Now** ran the CLI for up to thirty seconds with nothing on screen to say so. The mark now fades
  slowly while a command runs, and reopening the menu leads with what is happening. Reduce Motion
  turns off the fade and keeps the line.
- Answer what is actually using the space. Salidium could say the store was three gigabytes and how
  fast that was growing, but nothing anywhere could say what was in it, so the only available
  response to a large store was to delete history and hope. `salidium storage composition` and the
  **Local operations** panel now measure it: recorded sessions, replay checkpoints, provenance
  records, reusable space, and the remainder of indexes and page overhead, with the projects that
  account for it ranked beneath. The remainder is a subtraction and says so. On the store this was
  built against, replay checkpoints were half a gigabyte of a three gigabyte file, which storage
  optimization rebuilds and nothing had ever reported.
- Measure that composition on a worker. It reads the header of every stored event, which is ten
  seconds on a large store, and `node:sqlite` is synchronous: on the daemon's own loop that would be
  ten seconds of hooks going unanswered and spooling to disk. The daemon spawns that worker through
  the same command surface everything else uses, which is why no private worker entrypoint clears a
  pause: without that, asking what was using the disk would have quietly restarted a deliberate one.
- Measure the store from a worker this package owns when the daemon is embedded. Reaching the
  measurement through the CLI works for the published single file, where the CLI is the only entry
  point that exists, and fails for anything that calls `startDaemon` directly: there
  `process.argv[1]` is the host's own entry point, so the daemon spawned that instead and reported
  that the measurement produced no result. It now prefers a worker beside the compiled daemon and
  falls back to the CLI when that file is absent, which is exactly the packaged case.
- Say why the daemon would not start. A refused start reported only the name of the log file that
  held the reason, so the whole message was an instruction to go and read something; it now carries
  the reason itself, such as `listen EADDRINUSE: address already in use`, and keeps the path.
- Handle a failed menu action as a state rather than a moment. The alert said "Salidium could not
  complete that command" over a sentence ending in an absolute path, named neither what you had
  asked for nor what to do next, and left nothing behind once dismissed: the menu went back to
  "Not running" with no sign that a start had just been refused. It now names the action, offers
  **Show Log**, and keeps the reason in the menu until the next attempt or until the daemon starts.

## 0.4.1 - 2026-09-07

- State a recovered alert in its own words. Every alert now carries wording for both of its edges,
  so the desktop notification and the **Local alerts** list say the condition is over instead of
  repeating the sentence that raised it; the macOS all-clear for a queue backlog read "Recovered:
  The durable queue is growing" and asked the reader to go investigate it. Alert wording is plainer
  throughout, and a notification about a cleared condition no longer asks for anything.
- Report sizes in the decimal units the operating system uses, on every surface. The menu bar and
  the local interface disagreed about one number because one was decimal and the other binary; both
  now agree with each other and with Get Info.
- Show how fast local storage is growing and how much room is left before the warning, in
  `salidium status` and the **Ingest & Storage** rail, rather than only raising an alert on arrival
  at the limit.
- Change the default storage warning from 5 GiB to 5 GB, so the threshold is a round number in the
  units it is now shown in. This warns about seven percent earlier; `alerts.databaseSizeBytes`
  overrides it and a stored choice is unaffected.
- Say why a derived measurement is unavailable. Drain rate and time to empty reported that they
  needed two samples while the line above them reported eighty-four; they are absent because the
  queue is not shrinking or is already empty, which is what they now say.
- Rename the menu-bar drain action to **Store One Batch Now**, which is what one press does, and
  show collection, queue, storage, and alert state in the same words the interface uses. Internal
  state values no longer reach either surface unlabelled.

## 0.4.0 - 2026-09-05

- Add a versioned local-operations contract across the interface and CLI: effective policy with
  source precedence, exact-or-unavailable health measurements, durable maintenance state, alert
  acknowledgement and recovery, opt-in native notifications, and bounded redacted diagnostics.
- Add an optional macOS always-on LaunchAgent and native menu-bar control. The installed runtime is
  copied and versioned, updates roll back safely, launcher logs rotate, and disabling or removing
  the service preserves local reports and settings.
- Bound live collection under backlog pressure with fixed per-payload limits, serialized queue
  ceilings, tiered event shedding, a lifecycle reserve, resumable batched drain, and a durable gap
  ledger whenever loss is observed but cannot be counted exactly.
- Add lossless offline storage optimization, compressed event/checkpoint storage, materialized token
  accounting, and schema 8. An upgrade from 0.3.0 migrates transactionally, then prepares historical
  usage in bounded resumable background batches while the daemon remains responsive; retention and
  optimization wait until the preparation is complete.
- Harden automatic process execution against project-controlled and shared-writable PATH entries,
  pin native OS helpers, bound Codex trust probing, redact identifying diagnostic fields, and retain
  envelopes for temporarily disabled providers.
- Verify the self-contained npm artifact as installed, ship third-party notices and native sources,
  require full-engine CI evidence for protected publication, and expand release checks for upgrades,
  platform lifecycle, the site, secrets, and private-data claims.

## 0.3.0 - 2026-08-24

- Add optional personalization for generated Why and How explanations. Terms stay in an owner-only
  local profile, every model call is explicit, and the original evidence-backed explanation remains
  available.
- Add versioned JSON report export with the projected report and its evidence references, without
  provider transcript records or personalized presentation text.
