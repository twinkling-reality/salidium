# Architecture

This document describes the technical contract of the public local product. It intentionally omits
private development measurements, personal session data, and operational notes.

## Design principles

Salidium is built around five rules:

1. **Observed facts and agent claims are different things.** A command result can establish that a
   check passed; an agent sentence can only establish that the agent said it passed.
2. **Evidence remains attributable.** Derived facts retain provider, session, record, and source
   references so a reader can inspect the supporting record when it is still available.
3. **Unknown is a valid result.** Missing or ambiguous evidence is not converted into success.
4. **The local product is complete.** Storage, reduction, HTTP serving, and the interface do not
   require a model, a Salidium account or a hosted service.
5. **Provider-specific input stops at the adapter boundary.** The rest of the product consumes a
   canonical event protocol.

## System flow

```text
provider hooks ──▶ failure-safe relay ─┐
                                      ├─▶ adapter ─▶ canonical events ─▶ SQLite
provider session files ─▶ tailer ─────┘                              │
                                                                      ▼
                                                reducer ─▶ run state + change log
                                                                      │
                                           loopback HTTP/SSE ─▶ CLI and interface
```

Hooks give low-latency notification. Provider session files are the durable source and support
history import, restart recovery, and richer records. The reducer reconciles both channels rather
than treating arrival order as truth.

Some providers keep their durable record in a database instead of line files. OpenCode 2.x writes
its sessions to its own SQLite store, so a store tailer polls that file in place of the transcript
tailer. It opens the database read only, through an authorizer that allowlists the tables and
columns the adapter reads and refuses everything else, including the provider's credential and
account tables, pragmas, ATTACH, and writes. Its positions live in the same source-cursor table as
file offsets, and an accepted batch is durable before its cursor advances, exactly as for files.
OpenCode has no hooks in Salidium: Salidium never connects to an OpenCode server, installs a plugin,
or changes OpenCode's configuration.

## Package boundaries

- `packages/protocol` owns runtime-validated events, provenance, semantic changes, and wire shapes.
- `packages/consumer-contract` owns the versioned read-only contract for other local tools. It
  depends on nothing else in the workspace; see [Consumer contract](#consumer-contract).
- `packages/core` owns pure reduction (`state/reducer.ts`, `state/fidelity.ts`,
  `state/fileChanges.ts`, `state/verificationReducer.ts`), the facts and the sentences of a session's
  page (`facts/`), projections, verification parsing, review rules, replay, and redaction. The short
  report for agents is composed in `canvas/composeCanvasSpec.ts`.
- `packages/project-map` owns deterministic import scanning, module manifest resolution, and
  Ring 1 / Ring 2 blast-radius link extraction (`ExecutionLinks`).
- `packages/adapter-kit` defines adapter-facing contracts.
- `packages/adapters/*` translate provider hooks and session records into canonical events.
- `packages/daemon` owns discovery, ingestion (`ingest/relayScript.ts`, `ingest/transcriptTailer.ts`,
  `ingest/storeTailer.ts`, `ingest/hookIngress.ts`), SQLite persistence (`storage/sqliteStore.ts`,
  `storage/sqliteSchema.ts`, `storage/sqliteEncoding.ts`), paced repository mapping
  (`projectMap/build.ts`), explanation scheduling, and the authenticated loopback server.
- `packages/ui` renders the list of sessions (`components/sessions/`), the page of one session
  (`components/session/`), the panels for Settings, the project map and the raw record
  (`components/Panel.tsx` and the files beside it), and the Explorer (`components/explorer/`). It
  prints what the daemon sends and derives no fact of its own. `api/pageClient.ts` reads the list and
  the page, `store/` holds what the browser remembers, and `styles/` holds the stylesheets of these
  parts beside those that all of them share.
- `packages/cli` owns setup, recovery commands, text output, and the single published bundle,
  organized into domain command handlers (`commands/service.ts`, `commands/ingest.ts`,
  `commands/projectMap.ts`, `commands/status.ts`, `commands/doctor.ts`, `commands/shared.ts`)
  dispatched from `main.ts`.
- `apps/site` contains the public website and documentation surface.

Workspace packages are not published independently, apart from the two contract packages
(`@salidium/sync-contract` and `@salidium/consumer-contract`), which exist to be depended on. The npm
CLI bundle includes the runtime pieces and built interface it needs.

## Canonical events and state

Provider adapters emit events with deterministic identifiers, exact UTC millisecond timestamps,
provider provenance, and the smallest useful payload. Explicit RFC 3339 provider offsets are
normalized at the adapter boundary. A canonical record family with a missing or invalid timestamp
emits only a deterministic ingest warning at the parser's observation time; it is not assigned an
epoch or neighboring provider time. Valid timestamp-free provider bookkeeping that Salidium does
not interpret is ignored instead of becoming a permanent warning. Examples include session and turn
boundaries, agent messages, tool calls and results, file edits, verification runs, permissions, and
usage reports.

Provider adapter contract version 2 requires a declared hook event budget. Each subscribed event is
named once, assigned a pressure class, and paired with the fixed and per-tool-call traffic model that
adapter registration validates. This makes a provider's collection cost reviewable before its hooks
can run.

Hook and durable-session records use channel-specific identifiers. When both describe the same
activity, the reducer uses information content first and durable provider records as the tie-break.
That rule makes hook-first and transcript-first ingestion converge on the same state.

What only a hook tells, such as a request for a permission, has no provider identifier. Its event is
named after the envelope of the hook, which the relay sends along with the payload. Two hooks that
arrive within one millisecond therefore stay two events, and a hook that is delivered over HTTP and
again from the spool stays one.

A turn that a stop hook sends back ends more than once, and so does a subagent that gets more work
after its report. A person can add to a request while the agent works on it. No identifier that a hook
and the record share tells one such end or message from another. Each account therefore keeps an
identifier of its own, and the reducer sees by the words and the time that two of them tell the same.

An identifier is stored without redaction, so nothing goes into it that is cut out of its event, and
no digest of that. `packages/daemon/src/sessions/everyId.test.ts` lists each kind of identifier with
two answers: why no second occurrence gets it, and how two accounts of one occurrence become one. The
test fails for a kind that is not in the list.

`applyEvent(state, event)` is deterministic and produces semantic changes as well as the next run
state. Checkpoints carry a reducer version. When reducer semantics change, persisted events can be
replayed to rebuild compatible state and history.

The state model preserves distinctions that matter to a reader:

- reported, inferred, and directly observed evidence
- running, passed, failed, partial, and unknown outcomes
- root-agent and delegated-agent activity
- current work and historical changes
- ordinary review items and conflicting terminal evidence

Contradictory terminal results are merged into an explicit source conflict rather than allowing the
first arrival to win.

## Storage, durability, and recovery

The daemon stores sessions, events, changes, checkpoints, source cursors, and summaries in SQLite.
Writes use transactions and WAL mode. An event batch is durable before its source cursor advances,
so a crash can cause replay but should not skip accepted input.

For the search over all sessions it also keeps, for each session, one text of at most 60 KB with the
words of its requests, answers, steps, commands, files, changed lines and printed output. It is made
of the stored state, so nothing that the rules for secrets left out is in it, and it holds the home
folder in short, as `~`. It goes with its session when that is deleted, and when a new rule changes
the session, it is made again. When a new version keeps other words, all of them are dropped at its
first start and made again in the background; until then a session is found by its names.

Session roots are rediscovered after startup. This covers a provider directory that appears only
after onboarding. File watching is a latency optimization; periodic scans remain the recovery path.
Explicit re-ingestion writes durable per-file jobs. Those exact paths run before age-limited
discovery, survive crashes, and remain retryable when a provider file is temporarily missing.
The evidence-schema migration queues both every source cursor and every distinct provider-file path
preserved in event provenance. This recovers old sessions whose cursor row was lost, so fingerprint
and legacy Claude collision repair does not depend on a user discovering a maintenance command.
The first start after version 0.9.0 also queues the Codex files that it had read and whose first line
names the history mode `paginated`: requests and answers stand there only as items, which 0.9.0 left
out. The reading adds the events that are missing and leaves the stored ones as they were. What an
earlier version stored of a Codex session in another sense than Codex meant is put right each time
the state is derived from it (`packages/core/src/state/storedByOlder.ts`).

The session event stream replays only from a contiguous persisted cursor. If a client is more than
50,000 events behind, requests a cursor ahead of the store, or encounters a retained-history gap,
the daemon returns a typed resnapshot response before opening SSE. The interface then discards the
old stream generation, loads a fresh snapshot, and reconnects from its new sequence.

A stream holds about one megabyte for its reader. What comes after that stays in the store and is
read from there in small pages as the reader takes more, so a slow reader costs little memory and
misses nothing. A gap that shows up in a later page ends the stream before anything of that page,
and the next connection gets the resnapshot response. The stream of all sessions keeps only the last
state of each session for a reader that is behind. A reader that takes nothing at all for 30 seconds
while that much waits for it is disconnected.

Hook delivery is asynchronous and must never block the coding agent. If the daemon cannot be
reached, each hook invocation writes its own spool envelope and atomically renames it ready. The
daemon atomically claims ready files before ingestion. Legacy shared spool files remain readable for
upgrade recovery, but new senders never concurrently append to one record. When no daemon is alive
and the oldest envelope has waited seven days, the relay sets its terminal marker instead of saving
more, so an abandoned installation does not keep a growing copy of prompts. Starting a program costs
the relay more than anything it works out, and an agent runs it for every tool call, so what the
shell can do itself is written in the shell and a test names the programs that a delivered hook may
start. Stdin gives a hook only once, so the relay keeps it in its own memory until its envelope is
written. When there is no room for that, it hands the hook to a running daemon and waits for the
delivery. With neither room nor a daemon the hook is lost. An empty envelope still fits on a full
disk and stays behind then, so the next drain records a gap. Where the daemon may have taken the
hook all the same, nothing is left and no gap is told. The relay names each envelope without
starting a subprocess for the provider or the last part of the name, so a full process table cannot
strip the provider from it. It takes only a name that no other hook has, because containers that
share the folder can have the same process number in the same second. An envelope whose name still
carries no valid provider id is never read or deleted: the drain sets it aside under an
`.unattributed` name, which never replaces an existing file, and records one collection gap without
a loss count for each pass that sets any aside. At most 1,000 files are quarantined. Past that bound
such envelopes stay in place, still counted by the relay against its ceiling, and one more gap
records that the quarantine is full. Quarantined files appear in queue inspection under their own
count. They do not count as waiting work, so they hold neither queue age nor the empty-queue
precondition for storage optimization.

The drain takes over an envelope that has waited ten seconds, whatever its sender does. A sender
that was halted for so long, as while the lid was closed, finds its own envelope gone. That is a
delivery, so it ends there. A pressure marker switches hooks off until the next drain, so a sender
sets one only for a full queue or an abandoned installation, and only after it gave up its own
envelope.

Concurrent senders serialize spool publication with a quota lock. Reclaiming a dead owner's lock is
reserved to one contender at a time by a reaping directory that the relay creates and removes with
`mkdir` and `rmdir`. A reaper that dies between them, from a signal or because the shell exits when
it cannot fork, leaves that directory behind, and no later sender could reclaim a dead owner's lock.
The relay has no clock, so the drain removes a reaping directory whose timestamp is more than five
minutes from now in either direction, so a clock set back cannot keep it. It leaves the lock itself
to the relay, which re-reads the owner before unlinking. Recovery needs the daemon running: while it
is down, spooling senders that meet an abandoned guard still spend their whole attempt budget. The
guard's exclusion holds for reapers that finish within five minutes, so one paused longer, by
SIGSTOP or a sleeping laptop, could overlap another; the worst case is a few files over the pending
ceiling, never lost data. A sender that finds no room for the lock, or for its own number in it,
leaves its envelope to the drain. An empty lock, which nobody owns, goes with the first sender that
has spent its attempt budget on it.

Operational policy is a versioned sparse document in `operations-config.json`. Owner-only,
same-directory atomic replacement retains `operations-config.previous.json` as a recovery copy.
Effective resolution applies shipped defaults, stored choices, and then compatible environment
overrides, and reports the source of every value. Existing `settings.json` explainer preferences and
SQLite retention metadata migrate into this single authority. Version 0.9.0 could write a retention
limit to the store alone, or take it out of the file alone. At every start, before each cleanup, and
before a setting is changed, the two are compared: when one was written alone, the longer limit is
kept, and the log of the daemon says so. A limit that a person edits in the file holds from then on,
also a shorter one and also while Salidium runs. The store remembers the revision and the time of
writing of the file it last agreed with, and a file with another one, such as an older copy that was
put back, cannot shorten the limit. A damaged file never brings back the limit of the previous copy:
the limit the store holds stays in force until the file is repaired, and `salidium retention` and
`salidium config` say so and name it. Invalid current and previous files fall back to safe defaults,
including explanations off, so corruption cannot silently resume model calls.
Provider settings use the same atomic replacement discipline but are not Salidium policy.

The store rejects a schema created by a newer Salidium version. Older logical schemas are migrated
in one offline transaction before hooks or the HTTP listener start; derived checkpoints and change
logs are replayed when their reducer contract changes. Schema 8 creates bounded token-usage read
models and a durable preparation cursor without traversing the historical event archive inside that
startup transaction. After the listener starts, a separate worker advances that cursor in bounded
batches. A crash or deliberate stop leaves the cursor resumable. Historical retention, compaction,
and storage optimization remain deferred or blocked until preparation is complete.

A reducer change invalidates every checkpoint. After the listener starts, a background pass replays
stored sessions without a checkpoint at the current reducer version, newest activity first, on the
main event loop in slices of at most 2,000 events or about 150 ms with a yield between slices and
between sessions. Each finished session is written as its first load would write it, the
checkpoint and the rewritten change log, and its checkpoints from other reducer versions are
dropped in the same transaction, as every checkpoint write now does. The pass creates no
coordinator, so it neither marks a session loaded for retention nor schedules an explanation; it
skips sessions a coordinator holds, waits during maintenance but not during a collection pause, and
resumes after a restart from what remains, since a current checkpoint marks a session done. Its
progress is the operations snapshot's `historyUpdate`, together with that of the pass over the stored
text when new redaction rules need one: then a session counts half after the first of the two. Both
passes wait until the transcripts were read once after the start, for at most ten minutes, because
each file that is looked at would otherwise wait for one of their slices.

A request for a session without such a checkpoint waits for `registry.ready`, which replays that
session at once in the same slices, so other requests are answered between them. The pass and the
cleaning of the stored text wait meanwhile. Requests for one session share one replay. While the
store is optimized or rebuilt, the session waits for the end of that. When its texts are changed
during each of three tries, or the disk is full, the request replays it in one piece. The links of a
session wait in the same way for each related session, one after another. The operations endpoint
never replays a session. The design checks and captures of the 32 newest sessions are counted behind
the answer, only from sessions whose checkpoint is current. Until all of them are counted,
`designChecksCount` is `null` and `visualCapturesCount` is left out.

New physical stores use 16 KiB pages. `events` is an ordinary rowid table with a unique
`(session_id, seq)` primary-key index, and JSON payloads at or above 1 KiB use a versioned fast gzip
BLOB. Checkpoints use binary plaintext or gzip BLOBs while retaining legacy text decoding. An
existing physical layout is not a startup migration: `salidium storage optimize` creates a separate
same-directory store, copies every current-schema table, verifies per-table row counts, logical
event and checkpoint SHA-256, and SQLite integrity, syncs it, and atomically replaces the old file. A
hard-linked rollback copy remains until the replacement reopens successfully.

Session retention defaults to `forever`. A user can opt into 30, 90, or 365 days; after startup
discovery has had time to identify live work, the daemon removes complete inactive sessions in
bounded hourly batches while preserving source cursors and tombstones so old provider files cannot
resurrect deleted sessions. The tombstone of an expired session is a line in time rather than a ban:
work after its cutoff starts the session again, and everything before stays out. A new title or
model alone does not count as work. The tombstone of a
forgotten session admits nothing, and new work in it is recorded as a collection gap. Currently
loaded and pinned sessions are excluded; stored status is not trusted, because an agent that was
killed leaves its session "working" for good, so the time of the last event decides. That time is
not trusted alone either: a session whose file was written within the limit and not read since stays,
also when that file was archived or its project folder renamed. While the whole folder of an agent is
missing, as on a disk that is not mounted, its sessions stay too; a task folder that matched a `*`
pattern and was cleared away does not count. A session in a provider's database stays while that
database was written within the limit and holds something Salidium has not read, for instance while
collection is paused or the provider is not enabled.

Every removal has two parts. One short transaction writes the tombstone and takes the session row
away, so the session is out of every list at once and every other session is untouched. What it
recorded follows in transactions of at most a few hundred rows, in slices of 40 ms between other
work, so the write-ahead log stays near its checkpoint size whatever is removed. A tombstone without
a session row that still has records is the only mark of unfinished work, so a stop needs no journal:
the next start finds them. Until then nothing reads them, and an expired session that starts again
is erased to the end first.
Aggregate token usage is rolled forward before automatic
expiry. `salidium retention compact` performs an integrity-checked offline compaction. It is refused
before it starts unless the disk has room for what the store holds twice: once in SQLite's temporary
folder, so that the copy takes no memory, and once in the write-ahead log. Cleanup itself leaves
pages available for SQLite to reuse. New checkpoints use a versioned binary fast gzip encoding;
existing plaintext and base64 checkpoints remain readable, and corrupt cache rows are discarded in
favor of replaying the authoritative event log.

A loaded session has up to six checkpoints, and one that is unloaded keeps the newest, which is all
its next load reads. Stepping back in time by the clock never used them; a state asked for by event
number replays the events then. A provider record that is read again adds a hash row only when the
stored event has no hash itself. After a start, in slices of 40 ms with a rest as long after each,
the daemon removes the older checkpoints and repeated hashes that earlier versions left. It frees
pages for reuse and does not rewrite the file.

Structured and launcher logs use bounded numbered rotation. Logs contain operational fields rather
than transcript content.

## Local operations

One versioned operations contract joins policy, health, maintenance, alerts, diagnostics, CLI, API,
and **Storage** in **Settings**. The older collection and explainer endpoints remain compatibility
views, not parallel authorities.

Recurring health work reads queue file metadata, SQLite and WAL file sizes, the bounded gap ledger,
maintenance state, and hook configuration. It does not read queue payloads or scan stored events.
Queue inspection stops at its hard file ceiling; if that ceiling is crossed, totals are unavailable
rather than partial. Schema 7 introduced aggregate samples, which are pruned by the configured local
time window plus an absolute 17,280-row cap. Queue velocity, drain rate, storage growth, and time to
empty require two exact observations separated by at least ten seconds and remain labelled
estimates.

Local alerts cover queue age and growth, database size, new gap fingerprints, daemon health,
maintenance failure, and hook-trust change. A store that takes no writes is critical in health and
in an alert from the first failed write until what waited is stored, and the ledger stays in memory
while it cannot be written either. A failed write comes late, because SQLite goes on in the pages
that it has while no hook can make a file any more. So the room that is left for the home is asked
for with every health snapshot, and with less than 100 MB, or less than a tenth of a small disk,
health needs attention and the same alert says so. Zero would be too late, because a large APFS
volume that takes no more still tells of 38 MB. A file system that gives no numbers is not judged. A
bounded owner-only ledger records active, acknowledged, and recovered episodes. Only state
transitions and the step from a warning to critical are notification-eligible; deduplication,
cooldown, and acknowledgement prevent repeated polling from becoming repeated notification. An
episode that begins within the cooldown is told when that is over and it still stands. When it ended
before, its end is not told either. The shipped native sink is opt-in and launches only a trusted
operating-system notification helper with minimized title/detail arguments. It introduces no
telemetry or resident process of its own. When disabled or unavailable, the same ledger remains
visible through the API, UI, and CLI.

The optional macOS always-on layer is a separate supervision boundary. Two owner-scoped
LaunchAgents run a stable copied CLI runtime and a small AppKit status item. Both restart only after
an unsuccessful exit, so a crash recovers while an intentional stop remains stopped. The daemon has
the `Standard` process type, because macOS delays the disk reads of `Background` jobs. The status
item reads the owner-only `daemon.json`, authenticates to the loopback operations endpoint, and
shows aggregate operational fields; it does not read events or transcript payloads. Menu actions
invoke the copied CLI directly without a shell. LaunchAgent files carry a sanitized executable
search path and local paths, but no bearer token. Install and update compile the helper into a
staging directory and swap it only after compilation succeeds. Disable and uninstall target the two
fixed labels; uninstall leaves the state database, queue, settings, and reports intact.

The setup and the settings page can turn the same layer on and off. `PUT /api/setup/login` needs the
owner token, so a paired device cannot reach it, and it takes only `on`, never a path or a command. The
CLI hands the daemon that control (`packages/cli/src/loginStart.ts`); a daemon that runs without it has no
such switch. Turning it on loads the status item at once and writes the login item of the daemon
without loading it, so the running daemon and its token stay.

`setup.json` in the state directory says whether somebody still has to see the setup. It is written
only when the directory holds neither a database nor a configuration, so an update never brings the
setup back. What the setup estimates as a yearly size comes from `packages/daemon/src/setup/pace.ts`: the
size of what was stored for the last 7 days, times a factor for keys and indexes that was measured on
real sessions. It reads sizes, not text.

Queue drain and store optimization share a durable maintenance state machine and one lock, the file
`maintenance.held`, which the operating system holds for one process and gives back when that
process ends. The directory `maintenance.lock` beside it says who has the lock, and keeps version
0.9.0 out. Optimization preflight requires completed historical usage preparation, exact queue
totals, an empty queue, and sufficient same-volume free space before the daemon stops. The workflow
pauses collection, checkpoints WAL, copies and optimizes, verifies counts, logical digests and
integrity, reopens the replacement, and restores the prior pause state. Stale locks become explicit
recovery state. Failure leaves queue files and the pre-operation store recoverable rather than
erasing ambiguous state.

`salidium doctor --bundle --dry-run` displays the allowlisted diagnostic manifest without writing or
checking the database. Bundle generation adds an on-demand quick check, aggregate health and alert
state, effective policy, versions, and bounded log tails. Recursive redaction removes secrets and
identifying paths; transcript contents, raw events, prompts, commands and output, and tokens are not
inputs to the bundle.

The daemon core depends on `OperationalConfigBackend`, `AlertSink`, and `SalidiumStore` interfaces.
The shipped implementations remain a private local file, an opt-in native notification sink, and
SQLite. These are test and extension boundaries; they do not introduce a second authority or imply
that hosted providers can replace local evidence durability.

The CLI and daemon exchange version metadata. A compatible current daemon can be reused; an older
ordinary daemon is restarted before the current CLI treats it as its own service. An enabled macOS
always-on installation owns a stable copied runtime instead. A newer `salidium` without a command
builds the new copy first and then replaces the old one, as `salidium service install` does, so what
runs goes on when the build fails. Every other command refuses to replace that daemon and names
`salidium service install`, and an older CLI never replaces it.

## Provenance and raw evidence

An event may carry a source reference containing the provider file, line, record identifier, and a
SHA-256 identity for the trimmed provider record. Opening raw evidence re-reads that local record,
checks its identity, and applies output redaction before returning it. Values that the session hid
elsewhere are hidden in it too, as far as they are known (see below).

If the source file was deleted, rotated, or rewritten, Salidium returns an explicit unavailable or
changed-source reason. It does not display whatever unrelated record now occupies the old line.
For a database-backed provider the reference names the store, the session and the row instead of a
file line, and the identity is the SHA-256 of the row as ingested. The re-read goes through the same
restricted connection, and a row the provider rewrote or deleted (OpenCode's revert deletes rows)
answers changed or unavailable. One OpenCode row holds a whole model step, every tool call and its
output, so the raw view returns only the part the event stands for (or, for usage, the step without
its content), names the paths and commands in it, and is suppressed when any of them is sensitive,
as an event would be. When the provider is not enabled, nothing is read, even for events already
stored. A read-only reader of a database in write-ahead-log mode needs SQLite's `-wal` and `-shm`
index files; when OpenCode is not running SQLite creates them empty beside the store, and the
database itself is never written.
Older stored records may lack a fingerprint until they are reingested. The schema upgrade queues
every cursor and event-referenced provider file durably for that repair; missing files remain
visible and retryable.
Legacy Codex rows without either an inline or sidecar fingerprint fail closed rather than treating
the current file line as historical evidence. Fingerprint backfill only succeeds when the parsed,
redacted event still matches the immutable stored event apart from its fingerprint and sequence.

Structural suppression runs before general text redaction for credential dumps and reads of
sensitive files. A path is compared in every spelling a tool might open: as given, as a `file:`
URI's path, percent-decoded, with separators, `.` and `..` segments and trailing dots normalized,
and without regard to case. The comparison is lexical and never consults the filesystem. A `file:`
or scheme-less URI (including one under a `uri`, `url` or `href` argument) whose percent-encoding
cannot be decoded counts as sensitive; in a native path or a web address a `%` that is not a
valid escape is literal. A name that ends in `.env` (`prod.env`) counts like `.env` itself, and
`.dev.vars` too; `process.env`, `import.meta.env` and the like are what code calls its variables and
do not. `.git/config` counts because the address of a remote can hold a token; what `git remote -v`
and `git config --list` print goes through the text redaction only.

A name counts as the whole path that it means. It is read from the folder of the command, or of the
last `cd` before it, so `cat config` in `~/.aws` counts like `cat ~/.aws/config`; and so do `cat *`,
`grep -r . .` and `git diff` there, a patch, a write, and a tool for files that is given a relative
name. The folder alone withholds nothing: `ls`, `git status` and `aws s3 ls` in it keep what they print.
The folders that matter are those of the list of sensitive files (`TELLING_FOLDERS` in
`packages/core/src/redaction/sensitivePaths.ts`); a project folder called `config`, `secrets` or `aws`
is none.

Where a command names no folder, it runs where the program stood when it wrote the record. Each event of
an adapter says which one that is (`folder` in `packages/protocol/src/events.ts`), because a session
moves, and a result can be told from another folder than the call. It is stored only on a command or a
search in a folder that matters, so that the result, the search and the original record are judged by it
later. A hook of Codex names the folder of the session and not the one that the command was given. That
one stands in the call, which Codex writes into its record before it runs the hook, so the adapter looks
it up in the last megabyte of that file (`packages/adapters/codex/src/hookFolder.ts`). What is typed into
a shell that runs on is read behind the folder that the shell was started in and behind the last 10,000
letters that were typed into it.

Shell arguments are not percent-decoded, since a shell passes them through as written. A command counts
as printing a sensitive file when a reader is given it as a file: directly, through a prefix such as
`sudo`, `env`, `xargs` or `bash -c`, behind a program that runs it elsewhere or with other variables
(`ssh host`, `docker exec`, `docker compose run`, `kubectl exec --`, `op run --`), by input redirection,
by a glob that can match a sensitive name and carries enough of it (its stem, a leading dot for a
dotfile, or the first three or more characters of the name: `.env*`, `.e*`, `*.pem`, `cred*`,
`~/.kube/*`, but not `*.json`), or as `git show <rev>:<path>`. A pattern or program operand (`grep
'process\.env'`, `awk '/\.env/'`, `git log -S .env`) and a filter (`--exclude=.env`, `rg -g '!.env'`) are
never read as paths, and `set` and `export` count as dumps only when bare. A command of a cloud or secret
tool that prints a bare credential counts as well (`gh auth token`, `gcloud auth print-access-token`, `op
read`, `sops -d`, `echo $API_TOKEN`), unless its output goes to a file, or through a pipe to a command that
does more than pass it on: `gh auth token | docker login --password-stdin` keeps its output, `kubectl get
secret db -o yaml | cat` does not. A command that prints no line of the file keeps its output too: `grep
-q`, `grep -c`, `grep -l`, `rg --files`, `sed -i`, `git log --oneline -- .env`, `git diff --stat`. The
changed lines of `.env.example`, `.env.sample` and `.env.template` in `git diff`, `git show` and `git log
-p` stay whether these are given the name or not, and the text redaction looks for secrets in them. A
quote or an apostrophe in a text that is only written, such as a here-document, a commit message or a
comment, would hide the rest of the command, so each line is also read alone.

What is written to a sensitive file is withheld as well: the arguments of an MCP write, the error of a
failed edit, which quotes the lines it looked for, and the text a command sends into the file. That is
the text of an `echo`, a `printf`, a here-document or a here-string, also through `tee`, a group or a
loop, an edit by `sed -i` or `perl -pi`, a patch, and a script of Python or Node that names the file. It
is read inside `bash -c` and `ssh` too. The name of the file is found in a variable, a list, a `for`
loop, a default such as `${ENV_FILE:-.env}`, the argument of a function and behind `find -exec` and
`xargs`; `.env.$STAGE` counts as sensitive whatever the stage is. The name of a setting in capitals stays
beside the mark, at the beginning of a line and in `sed -i 's/^PORT=.*/PORT=4100/'`: `echo
"API_KEY=[contents suppressed: ...]" >> .env`. It stays only where every file that gets the text holds a
setting on each line, as `.env` does, since in another one it can be a part of a password, and only
while the whole command has at most 1,000 letters with it, since the state of a session keeps the first
1,200 of a command.

What is written into a file that gets into a sensitive one later goes too: by `cp`, `mv` or `ln`, over
other files, as one of a pattern (`cat out/*.part > .env`), through a program that prints it (`sort`,
`grep`, `sed`, `< draft`) or by a call in a script such as `os.replace`. A program that was written in
the same command and prints into the file is not followed.

Only the text of the one statement that writes the file goes, with what it takes in from a variable,
a loop, the argument of a function or of its script. Every other statement stays letter for letter,
also in the same group, loop or function. A here-document or a text in quotes is read as commands
only when a shell or a shell file gets it, and as a script only when an interpreter does. In the text
of a guide or of a source file, `echo "PORT=1" > .env` is an example and stays. In a file with commands among
other text (a Makefile, a Dockerfile, YAML) and for a program that is not known, only what a known
command writes goes. A script that only skips, compares or reads the file stays, and so does a filter
that names no value, such as `grep -v "^OLD_FLAG=" .env`.
`packages/core/src/redaction/oneSensitiveWrite.test.ts` asks this of made-up commands that know by
themselves which part may go. The title of a command and a permission request that quotes it are made
from what is left. The decision uses the whole command and, for a hook, the call the payload
itself repeats, so it does not depend on which hook came first. A command result from a hook that
names no command is withheld. The raw view asks about the whole provider record: when any event of a record is
withheld, a patch in it names a sensitive file, or a command in it changed one, the record is.

A tool for files says more than what is stored of it: the lines that the agent read, the text that it
wrote, a patch, the error of a failed edit. For a sensitive file the adapter hands these over in the field
`withheld` of the event. The redaction learns from it which values to hide in the rest of the session, and
drops it, also from an event that cannot be read. It is never stored.

A command that gives a program its password as a word (`docker login -p X`, `echo X | sudo -S`,
`mysqladmin password X`) keeps everything but that word, because a person has to see what the agent ran,
and the state judges by it which checks, files and Git steps it was. Which option or word of which
program takes a password stands in one table (`packages/core/src/redaction/givenSecrets.ts`), and an
option or a setting of any program counts whose name says it (`--db-password`). The command is read as a
shell reads it, also inside `bash -c`, `ssh` and `docker exec`, so a commit message or a search that
names `docker login -p` loses nothing. A form that is only a guess, such as `--key X`, hides nothing
there. The value is known in the rest of the session like any other. The original record is searched for
the same command, and where a script writes it in its own way and the password still stands there, the
record is withheld. `packages/core/src/redaction/givenSecrets.test.ts` holds that no command of the
recorded sessions and of the made-up ones loses a word, and that a command says the same about its steps
with the mark and with a harmless word in its place.

A command that a person types after `!` in Claude Code or Codex is a step of that person, and in Claude
Code a request too when the agent was asked about it. In Claude Code one that gives its program a
password as `docker login -p` does is kept as the name of that program, and the output of one that shows
a password is not kept (`packages/adapters/claude-code/src/typedSecrets.ts`). It reads the same table,
also the guesses in it, since nothing but the program is lost by a wrong one. What a person types into a
question of either agent is not kept where it can be a secret, which the question says, or the form of
the words (`packages/adapter-kit/src/typedAnswers.ts`). The adapter hands what it left out to the
redaction, in the field `secrets` of the event, so that it is known in the rest of the session. That
field is never stored. Versions up to 0.9.0 stored a typed command of Claude Code and its output as two
requests, and the record of each can still be opened. The same rules hold there
(`packages/core/src/redaction/typedCommands.ts`); an output stays only when the record before it names
the command. OpenCode's typed commands are stored as a notice with their first line, without what that
writes into a sensitive file or gives to a program as a password.

The output of such a command can repeat what it wrote: a script says what it set, an interpreter quotes
the line that it could not run. So the written values are taken out of it too
(`packages/core/src/redaction/writtenValues.ts`): a value that could be nothing else, wherever it stands,
also within a longer word, and the value of a setting whose name has a word such as `PASSWORD`, `TOKEN`
or `KEY` in it (`DB_PASS_MAIN`), unless a word behind that says that the setting is only about one
(`TOKEN_LIMIT`, `PASSWORD_FILE`). The words are those of the general redactor. A setting such as
`AUTH_ROLE` or `KEY_COLUMN` holds a secret only when its value is no ordinary word. A variable that stands
behind such a name holds one too (`P=heron; echo "DB_PASSWORD=$P"`), and so does what a function or
`printf` puts behind the name. Such a value is found as it was written and as JSON, an address, a
shell, SQL or HTML spells it, also up to a quote in it, because a program that takes that for the end
quotes the part before it. An ordinary word, a word
with a number, an address or a host name, such as `production`, `quiet-heron-52w` or `localhost:3000`,
goes only behind the name of its setting. The general redactor and this rule both read the output as it
was printed, and what either finds goes, because neither would know the rest of a password again of which
the other had taken a part. The command as it ran is held in memory for this and never stored. In stored
history a command and its results, one from the hook and one from the record of the program, are cleaned
in one write, unless more than 500 events lie between them. Then a stop between two writes leaves the
value in what comes later.

What was hidden once stays hidden in its session (`packages/core/src/redaction/knownValues.ts`). The
daemon holds the values of each session in memory: those that a rule finds in any text, those that a
command writes into a sensitive file or gives to a program, and those that are read in a text before it
is withheld, such as the output of `cat .env` or what a tool for files read there. In every later text,
and in the name of a file, they are hidden wherever they stand as a whole, also as JSON, an address or
HTML writes them, and one within the other. Letters and digits right beside one, or behind a `-` or `_`,
make another word of it. Nothing about these values is stored or logged: where one is found, the usual
placeholder stands. Its number is remembered in the same memory, by a hash.

Only a value that says enough is taken: at least eight characters, and by the measure above no ordinary
word, name, place or address, nor the folder of the session or what the same text names as a user, a
database or a project. A value that nobody called a secret has to look as if it was made at random
(`isRandom`): most of its letters stand in no word, or digits stand between them again and again, or it
holds a sign such as `!`. So `Qwen2.5-Coder-7B`, `price_1NqXyZKiwi42Shop` and `1920x1080` stay
readable. At most 300 values of a session are known, and the newest stay. They live as long as the
daemon, longer than the loaded session, for up to 500 sessions.

An entry is judged by itself as a whole and by what came before it, so live recording and an import
store the same, and what stands before the first sign that a value is a secret stays. The record of a
helper is a file of its own, and its agent can repeat what the helper found. So before the first file of
a session is stored, the others that are to be read are read once only for their secrets
(`secretTeacher.ts`), which is the price of it: the records of helpers are read twice in an import. In
OpenCode this reaches as far as one look into its store, and the title of a session is stored once all
of its entries are read.

After a restart the memory is empty. The transcripts of Claude Code and Codex are read from their begin
when they grow, which teaches it again. Of the other files of that session those are read once more that
hold something hidden. In the store of OpenCode a session that goes on is read once from its first row
too. A secret keeps the label and the number that it has in the store, so that a file with one in its
name stays one file, and a new one gets a number behind the highest. A hook that comes before that finds
the memory empty.

So one account of a thing can show a value that the other one hides. The state decides from what is
stored whether both are one, and the page and the conversation for another agent do the same. The words
alone never make them one (`packages/core/src/state/hiddenWords.ts`): a placeholder can stand for any
words of one line that can have been a secret, and an answer that names one build can so look like the
next one that names a password. The two also have to be told by the hook and by the record, less than
five seconds apart, and the agent began nothing between them (`ways.ts`). Of several the same words come
first. The one that is left has the placeholder, and so has what the turn told before. A placeholder says
nothing about another session, where it stands for another value.

An answer that was cut at its limit in the middle of such a value is told in pieces, and no piece shows
that it holds half of a secret. The record alone says where an answer begins. What the hooks told is laid
over the answers of the record, and a piece stands nowhere by itself (`packages/core/src/state/accounts.ts`).
The answers of subagents are not joined this way.

The name of a file that was stored before its value was known stays open, because the entries before
cannot be changed and it would be two files. That holds for the same path only: a file of this name in
another folder is hidden. In a command the reader of the shell says which places belong to such a file or
to its folder (`packages/core/src/redaction/openPaths.ts`). Beside a pattern (`src/Wq8821k*.ts`) it stays
hidden, since nothing says which files are meant. A value that nobody called a secret is taken for a name
when a file or a folder that is stored already has it in its name, also between two dots, and is hidden
nowhere. After a restart what the store shows openly counts as stored before, and what a hook names since
then does not. A file that is stored with the placeholder too stays hidden.

Whether a check ran again that names a value cannot be told from two texts, since the placeholder can
stand for another password with which it passed. There the next call that is stored says where the
commands of earlier checks show what is hidden by now (`hiddenNow`), and the state tells those checks
with the placeholder. Commands of more than 1,200 characters are kept in part only, and can stay two.

Cleaning the stored history teaches nothing and hides nothing by it. The original record and the
conversation that another agent gets are searched for the values that are known when they are asked
for. So after a restart the record of an older entry can show a value that the entry hides, until the
session goes on. Where something was hidden and the memory does not go back to the begin of the
session, that conversation is not completed from the original records, so a long message keeps the gap
that it has in the store.
`packages/daemon/src/sessions/knownValues.test.ts` asks this of one story in the three programs.

Of an output that is withheld, the lines that say how a step ended stay. Of a line that begins with
something else, such as the last line of a file without a line end, only that part stays. In what
stays, every word is hidden that is neither in the command nor usual in such a message, because
programs quote what they could not use (`export: 'x': not a valid identifier`). A number stays when it
stands alone and is short, or in a form that programs print, such as `0.31s` and `(3,1)`. This holds
also where such a word is needed to tell how the step ended. Then nothing of the output stays, and
where the exit code alone would tell of another end, it is stored as not known: the output of a failed
test can stand beside an exit code of 0 that a pipe gave. Such an output is marked with
`[contents suppressed: result of the command]`. Of a removal or a move beside it nobody can say
whether it was refused, so it is not told as done.
`packages/core/src/redaction/hidingWins.test.ts` asks this of made-up commands.
A line in which a shell complains of a line of a sensitive file (`.env: line 3: x: command not found`,
as `source .env` prints it) keeps only such words in every output, also in that of the step around the
command and of a command in the background. The original record of such a line is withheld.

A tool of another server that runs commands is read by its arguments `command`, `cmd`, `args`, `input`,
`script` and `code`; a command with a list of its arguments is read as one. When one of them prints or
writes a sensitive file, the arguments and the whole answer are withheld, since nothing says which part
of the answer comes from there. A quoted word such as `'env'` or `'export'` counts as a command only in a
script that starts a program. Arguments with other names (`source`, `python_code`) are not read, and
neither is a second call that fetches what the first one started.

A script of Python or Node that writes several files is read more closely: each of its texts is
followed through variables, lists, loops and its own functions to the file it is written into
(`packages/core/src/shell/scriptFlow.ts`), and only those that go into the sensitive file are
withheld. Nothing is run, so a text that cannot be followed, or whose file is not known, is withheld
as well. The types of TypeScript are left out for this. In a script of Ruby, Perl or PHP that writes the file no text is followed, and all of them
are withheld. `packages/core/src/redaction/oneWriteInScript.test.ts` asks this of made-up scripts.

Versions of Codex before 0.149 record the script of a code cell and none of its commands. A script can
put a command together, so in one that works on a sensitive file the texts, and the names that are given
a value once, are joined first (`packages/adapters/codex/src/madeCommands.ts`), and what comes out is
judged like any command. Where a script puts one together, its output stays only when every command is
known to print nothing of the file, since it only writes it, copies into it or looks for it. For any
other command, for one that cannot be finished in this way, and for another tool that is given the file,
only the lines that say how a step ended stay. The command is stored with the names of sensitive files
filled in, and with its folder where that makes a file a sensitive one: `(cd '/Users/ada/.aws' && cat
config)`. A folder that nobody can tell is not guessed: when the script names one that matters, the
output goes and the command stays as it is. Any other name stays as the script writes it, because what it
stands for can be a password. A command that nobody can tell, a patch of a sensitive file and another
tool that is given one are stored as a mark, by which the original record is withheld.

A command nested so deep that reading it fails, or one that a rule cannot read for another reason, is
stored as a step without its text and without its output. The steps beside it stay.

What is withheld never changes what a session says was done. Which files a command changed, which
checks it ran and how they ended are read from the original command and from what is left, and where
they differ, less is hidden: a word of a script stays when it is part of the name of a changed file,
and so do the lines of a withheld output that say how a check ended. Two things go in any case: a text
that is itself what the file gets, and a word of a withheld output that can come from the file. When a
check needs such a word, its result is not known. A `tee` into a file of settings beside other commands
keeps the output, without the value of each `NAME=value` line.
`packages/core/src/redaction/keepsFacts.test.ts` asks this of made-up commands.

Known limits: a value written into a sensitive file stays readable when the way there is not
followed: an output changed for all later commands (`exec > .env`), a script saved to a file and run
afterwards, a file name put together from pieces, a library or a tool that opens the file itself
(`dotenvx set`, `sd`, `patch .env`), and files with names that are not known, such as `keys.csv`;
Windows 8.3 short names are not recognized; a recursive read of a directory that
merely contains a sensitive file (`grep -r KEY .`) is not caught, except of `~/.kube` and `~/.docker`;
the folder of a command is not known behind a variable (`D=~/.aws; cat $D/config`), nor where a hook of
Codex does not find the call in the last megabyte of its record, and a Windows path
in double quotes loses its backslashes; output is suppressed per command,
not filtered line by line where a prefix such as `path:` names a sensitive file; a name reached by
indirection (`f=.env; cat "$f"`, `cat $(echo .env)`, a `for` list, a here-string) is not followed
when a command reads it; PowerShell, `cmd` and interpreter readers (`python -c`, `node -e`) are not
recognized; `yq` given only a file (`yq secrets.yaml`, `yq .env`, its expression left out) is read as given an expression;
Claude Code's Grep `glob` argument and `git show :0:.env` are not checked; a password made only of
letters is recognized in a web address, in a `.env` line and after `Bearer`, not in code; a Codex
code cell that version 0.9.0 or an older one stored keeps its output, and the first line of its script,
when none of its commands was recorded, because nothing in the store says what ran in it; an ordinary
word that a command wrote stays in its output when its setting is not named beside it, and so does any
value when the daemon restarts, or the history of the session is cleaned, between a command and its
result and no hook repeats the command; a value that a command makes itself (`openssl rand`) stays, and
so does one that a later command prints, or one in the background, when it is no value that is known for
the session: an ordinary word, one that is shorter than eight characters, one that a code cell of Codex
wrote whose commands are not recorded one by one,
one behind the 300th letter of a call of an MCP tool, where the adapter cuts it, one that is broken over
lines or written in base64, one of another session such as that of a helper of Codex, or one from before
a restart; the original record of a long output can show such a value that the stored excerpt leaves out;
and in history of version 0.9.0, which could hide a value in a command and not in its output, the value
stays in the output where it stands without the name of its setting.
Recognizing printing commands from a
list of readers is the weaker design; an allowlist of commands known not to print files would be
stronger.

Stored history follows the rules of the running version. `REDACTION_VERSION` names them, and after it
changes the daemon applies them once to every stored event, in slices between other work and from
where it stopped after a restart. Only the text of an event is replaced. The checkpoints, change log
and title derived from a changed session are dropped or redacted with it. Then free pages are
overwritten, the write-ahead log is emptied, and a store that was written before deleted bytes were
overwritten (`secure_delete`) is written anew once, when nothing has been recorded for 30 seconds
and the store is not larger than 2 GiB (2.15 GB). Another thread does that, so read routes and the
page shell keep answering. Until it is done the store takes no writes: HTTP routes that write return
503, what is read from transcripts waits in memory, a hook is kept in the spool, and a deletion waits.

General redaction then replaces recognized secrets with stable placeholders so a
repeated secret remains recognizable without revealing it. Provider records are not copied into a
hosted Salidium service.

## Verification and claims

Verification parsing recognizes common test, build, typecheck, and lint commands and reads the
runner outcome from tool results. A command name alone is not proof. Unsupported wrappers, truncated
output, missing exit information, and contradictory results remain unknown or require review.

Each changed file belongs to one of three groups. Most need a passing check after their last change.
Documents and logs are counted and need none. Scratch files, which are caches, temporary files, the
output of a check, and files made and removed again, are not counted. A command that writes files
without naming them makes every number of files a floor, written as "at least", and then a session of
which only documents are known to have changed is not called one that needs no check. A file that
another session in the same folder changed at the same time is marked and asks for no check here. A
run of only a part, or one that a script file such as `scripts/check.sh` started, covers no file.

Agent prose is classified conservatively into attributed statements such as intent, discovery,
approach, completion, or limitation. Unclassified prose remains available in the record but is not
forced into a report section. `salidium audit-claims` lets a user measure those rules against their
own local sessions without sending the corpus elsewhere.

## Optional generated explanation

The recorded facts do not require a model. The optional explainer invokes the user's chosen
installed Claude Code or Codex CLI with a bounded, redacted evidence packet and a runtime-validated
output schema. The invocation disables tools and treats session content as untrusted data.

Explanation scheduling captures an immutable evidence sequence before the asynchronous invocation.
Events that arrive while a request is in flight cannot make an older explanation claim a newer
evidence position. Failures are recorded as failures, and explanation can be disabled completely.

Every call costs something, so one end of a reply gets one. A hook and the record of the provider
both tell that end, in either order and up to some seconds apart. The call is made when both have
told it, or five seconds after the first; without hooks it is made at once. The evidence is about
the requests that are over, and a digest of it is kept in memory: the same evidence is not sent
twice in a row, also not after a call that failed. What came during a call and is new gets one more
afterwards. A session is not unloaded while its explanation is written or due, because that would
end a call that nobody makes again. A call that failed counts in the store until a later reply ends,
so a daemon that starts again takes from there whether the last one was asked about.

The provider CLI may contact its own service and consume the user's plan or API allowance. Salidium
does not hide that network boundary or describe generated text as observed fact.

The `ollama` backend is the route on which nothing crosses that boundary. The daemon itself sends
the same evidence packet to a local Ollama's `/api/chat` over loopback HTTP; there is no agent CLI
in between. The address is the literal `127.0.0.1` or `::1`, from the default or from `OLLAMA_HOST`
only when that names a loopback address (`localhost` is mapped to `127.0.0.1`, never resolved).
Redirects are refused, the response body is bounded by the CLI routes' output ceiling, and the call
shares their concurrency limit, timeout, and cancellation. A model is required and is chosen from
the installed list in `/api/tags`; Salidium never pulls one. Ollama cloud models, which Ollama
proxies to ollama.com, are excluded: `cloud`-tagged names are refused, and each call first asks
`/api/show` and refuses a model described as remote. The guarantee is about Salidium's connection;
whatever listens on the loopback port is trusted as Ollama. The request asks for the JSON Schema
as Ollama's `format` first; on the 501 "structured output is unavailable" answer that MLX builds
give, it retries once with the schema stated in a system message and remembers that per model. The
runtime validation is unchanged, and the explanation's generator label names the model.
`ollama` is chosen only explicitly: `auto` never selects it, and selecting it never falls back to
a CLI when it cannot run.

Version 0.9.0 could rewrite an explanation in terms that the person had saved. The interface does not
offer this any more. The saved terms stay in the owner-only file `personalization.json` until the
person deletes them in Settings.

### Another agent

**Ask Another Agent** starts the installed Claude Code with the person's own login, in the top folder of
the working tree of the session (`packages/daemon/src/enrich/askAnother.ts`). Only a press of the owner
starts it. A paired device cannot, and one question runs at a time.

- **What it gets.** The question, and one text with the conversation of the session. That text is made
  from the stored events, so what the rules for secrets left out is not in it. It lies in an owner-only
  folder and is removed when the question ends, at the latest at the next start.
- **What it can do.** It has the tools `Read`, `Grep` and `Glob`, inside the project and the folder of
  that text. Settings, hooks, MCP servers and instructions of the person and of the project do not apply,
  and every name in the list of sensitive files is refused. The question names changed files that it
  cannot open, so that it does not report them as missing. When the installed version does not know these
  options, Salidium offers the question to copy.
- **What comes back.** At most 16 KB of text, taken only when the program reports success, and cleaned by
  the same rules for secrets. It is stored in `session_answers`, not as an event, and changes no recorded
  fact. After five minutes the program is ended.
- **What stays out.** The number of its session is written down before it starts, and ingest refuses that
  session.

It is not offered in **Local only** mode, with a local model, for sessions of other agents, outside of
macOS, for a folder that holds the home folder or stored conversations, and where Claude Code is set up
for another service.

## Local security boundary

The daemon binds to `127.0.0.1`, always and whatever else is configured, and requires a random bearer
token stored in `daemon.json`. Requests also enforce local host and origin rules. The state directory
is created with owner-only permissions, and sensitive files use owner-only modes.

Companion mode adds a second listener for paired devices, and is off until a person agrees to open it
(`companion/listener.ts`). The two listeners share their handlers, and which one a request arrived on
decides what can authorize it: the owner token on the first, a device credential on the second, never
the other way around. So nothing about a remote client has to be judged from its address or headers.
The second listener has no consumer contract or project map, refuses hooks and the Explorer, and
allows only reading. It accepts a Host only for its own addresses, private and Tailscale IPv4 ranges,
`*.local`, `*.ts.net`, and names the person added. It follows `companion.json` without a restart; an
address or certificate it cannot use leaves it closed, never open in plain text, and leaves the first
listener untouched. A device credential is stored only as a SHA-256 digest in the owner-only
`companion-credentials.json`. Every streamed message checks that its device is still paired and the
mode still on, and idle streams are checked once a second. A device has at most 16 open streams, and
one more ends the oldest.

Hook installation invokes an absolute relay path. The relay uses a trusted shell, resets its
environment and path, bounds request time, and sends authentication through curl configuration on
standard input instead of process arguments.

A second, narrower credential exists for other local tools. A consumer credential is created by the
person for one named tool, stored only as a SHA-256 digest in the owner-only
`consumer-credentials.json`, and revoked from the CLI. It opens the read-only `/consumer/v1` routes
and nothing else, and the owner token does not open those routes. The consumer routes are
dispatched before the owner check with their own authentication, so the default for a consumer
credential anywhere else is deny. See [Consumer contract](#consumer-contract).

Requests a browser marks `Sec-Fetch-Site: cross-site` are refused before routing, with two
exceptions. First, a top-level navigation to the interface shell, `GET /` with no query, marked
`Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest: document`. It lets a link on another site open
Salidium's own interface. The shell document holds no session data, cannot be framed
(`frame-ancestors 'none'`), and severs the page that opened it (`Cross-Origin-Opener-Policy:
same-origin`); what it then shows still needs the owner token. Second, when companion mode is
enabled, any authenticated request (`owner` or `companion-readonly`) with an allowed `Origin` header
bypasses the `cross-site` refusal. Every other cross-site request is still refused, and the Host
and Origin rules run first as before.

The interface keeps the owner token in the browser's `localStorage` for its own origin, port
included, so every tab shares one sign-in while the daemon runs and a link that names a session,
`#/s/<id>`, opens that session without a terminal step. The token still travels only as a bearer
header, never in a cookie, so no request carries it unless the interface's own script sends it.
The daemon rotates the token on every start; a stored one from an earlier run is refused once and
forgotten in every tab, and the gate asks again. A link opened before signing in keeps its session
through the gate.

This protects the local service from ordinary cross-origin access and accidental disclosure. It is
not a sandbox against another process already running with the same operating-system user account.

There is no Salidium telemetry in the local product. A future hosted service must be an explicit,
separate trust boundary; see [open-source-boundary.md](open-source-boundary.md).

## Extension boundaries

The adapter boundary separates provider parsing from canonical reduction. Provider identifiers are
runtime-validated; built-ins use reserved names and extensions use a namespaced `owner/name`. The
daemon registers versioned provider descriptors explicitly, rejects duplicate or incompatible
descriptors, and does not search the current project or `node_modules` for executable code. A new
provider still needs file matching, parsing, deterministic identifiers, provenance, hook mapping
where supported, synthetic fixtures, and reconciliation tests.

That registry is an internal and embedding seam, not a claim that the installed CLI supports
third-party plug-ins. The CLI ships Claude Code, Codex and, as an experimental provider that is off
until it is added to `providers.enabled`, OpenCode (`salidium/opencode`). A descriptor may carry a
store source when its provider's record is a database; the source owns the restricted connection,
and the daemon owns scheduling, cursors, persistence and redaction. A safe
external provider system first needs a separately published stable adapter SDK, one descriptor that
also declares setup, display, and capabilities, runtime contract tests, explicit user-declared
absolute manifests, and process isolation with narrowly granted roots and hook capabilities.
Salidium will not auto-discover project dependencies: a transcript reader executing an arbitrary
package found in the observed repository would cross the product's trust boundary.

Persistence follows a different rule. `SalidiumStore` is an internal and test boundary, but SQLite
remains the sole authoritative event store used by the CLI. Replacing that authority at runtime
would make transactions, replay, migrations, retention, and raw-evidence guarantees depend on a
plug-in. Future external storage should therefore consume a versioned outbox, export, or replication
stream while SQLite retains local authority, rather than substitute an arbitrary backend.

Operational integration follows the same containment rule. A future configuration provider must
implement the versioned backend contract and preserve explicit source and revision semantics. A
future alert destination receives already-minimized transition records through `AlertSink`; it does
not receive events, transcripts, prompts, or store access. Neither seam is active in the shipped
local product.

### Consumer contract

Other tools on the same machine read Salidium through a versioned, read-only contract rather than
the private `/api` protocol or the owner token. [ADR 0005](decisions/0005-read-only-consumer-contract.md)
records the decision; this is the durable shape.

- **Surface.** `GET /consumer/v1/discovery` without a credential; with a consumer credential,
  `/sessions`, `/sessions/lookup?provider=&sessionId=`, `/sessions/{id}/report`, and `/feed`
  (server-sent events). Every other method is refused. Loopback, Host, Origin, and cross-site checks
  run first and are unchanged.
- **Identity.** Sessions are addressed by native identity, the provider id plus the provider's own
  session id, which a tool that launched a session already has.
- **Documents.** `salidium.session-list` v1, `salidium.session-lookup` v1,
  `salidium.session-report` v2, `salidium.session-feed` v1, `salidium.consumer-discovery` v1, and
  `salidium.consumer-error` v1. Every property is always present; unknown values are `null`.
- **Minimization.** The report is a field-by-field projection of the interface's `SessionView` that
  carries findings, not content: Salidium's own wording, observed identifiers and counts, short
  attributed statements, review finding fragments, and the optional generated explanation, each with
  its provenance class. Prompts, full messages, command lines, output, tool inputs, event ids, and
  provider file references have no field; a working session is described by the kind of work, not
  its command. Two pieces of a command do cross, as text of a finding: the fragment that a review
  finding is about, and the step for which a waiting session asks permission. Text is redacted
  again at the boundary.
- **No side effects.** Consumer reads never load a session coordinator, write a checkpoint, count a
  session as loaded for retention, or schedule an explanation.
- **Discovery.** The daemon writes `consumer.json` beside `daemon.json`, listing every major
  version it serves with its minor version and base URL, plus a per-start instance id, and removes
  it on a clean stop. Since 1.1 it also lists the providers the instance observes, which are fixed
  for its life because enabling one needs a restart, and an `experimental` list of local contracts
  it serves without a compatibility promise, which an embedding application supplies once the port
  is known. The file and the endpoint are produced by the same function and agree. It holds no
  secret. Everything under `/consumer`, refusals included, answers with contract
  documents.
- **Feed.** Notifications, not state: `resync` on every connection, then `session.changed` with the
  new evidence sequence, `session.removed`, `heartbeat`, and `closing`. No replay; a reader more than
  1 MiB behind is disconnected, and so is the oldest feed of a credential that opens more than 64.
- **Revisions and repositories (1.1).** A report's `revision` carries HEAD, the branch and the
  repository read at the first session start and the latest turn end, from git snapshots that name
  the boundary that triggered them; a resume, clear or compaction is not a start. Each changed file carries the Git working tree that holds it, resolved while the
  change is live from `.git` pointer files alone: no git process, no file contents, bounded work,
  files owned by the user only, and nothing under another user's home. Anything not established
  is `null`.
- **Compatibility.** The zod schemas in `@salidium/consumer-contract` are the source of truth; the
  committed JSON Schema is generated from them and checked in tests. Within a major version changes
  are additive only, consumers ignore what they do not know, and the producer is held to the exact
  declared shape. Each published minor's schemas are kept unchanged in `schema/v1/released/`, and
  every document the daemon serves in tests must validate against all of them.

The consumer credential file is the authority, not the daemon. The CLI edits it under a lock whether
or not the daemon is running, and the daemon re-reads it when its metadata changes.

### Project map (experimental)

`salidium.project-map` version 0 maps one repository at one commit: tracked files, the modules their
manifests declare, and the import edges between JavaScript, TypeScript, Python and Go files, each with
its rule and bounded evidence; C# at assembly level only. An import that names no tracked file stays
unresolved. `salidium_file_impact` answers `incomplete`, with the reasons, whenever files were not
read or imports stayed unresolved. It never answers that a file has no users or no tests: when it found
none it gives null rather than an empty list, because code can name a file in ways no import shows. When
the stored record of a session at work there is damaged, `unreadSessions` names that session, because its
changes are missing in the answer. The document holds only what is committed. For the page of a session,
the files that the session changed are read from the working tree and laid over it; `check-session` and
`salidium_file_impact` do the same with every source file that is changed or new, up to a limit. What they
did not read, they say in `missing`. The record behind the map is
[project-map-validation.md](project-map-validation.md).

- **Consent.** A repository is mapped only after `salidium map allow`, stored owner-only in
  `project-map-repositories.json` beside the consumer credentials, with the same lock and the same
  rule that the file, not the daemon, is the authority. Repositories are keyed by their main root,
  as `file.located` reports it, so a linked worktree is its repository.
- **Surface.** `GET /project-map/v0/repositories` and `GET /project-map/v0/maps?repository=&commit=`
  with a consumer credential, dispatched like `/consumer` before the owner check, behind the same
  loopback guards, answering in `salidium.project-map-error` documents. Discovery lists it in
  `experimental`. A request names an opted-in root as an exact string and a full commit id; nothing
  under a root that is not opted in is read.
- **Reading untrusted repositories.** Maps are built on request only, one at a time and rate
  limited, from committed objects through git plumbing (`cat-file --batch-check`, `cat-file
  --batch`, `ls-tree`). Git runs against an empty Salidium-owned git directory with
  `GIT_OBJECT_DIRECTORY` set to the repository's object store, so the repository's configuration,
  hooks, refs and promisor remotes are never read; with a trusted absolute executable, an empty
  `HOME`, no system or global configuration, transports disabled, full object ids only, sizes from
  object headers before any content, and a timeout and output cap per process. The store must be
  the repository's own: alternates, `commondir`, a symbolic-link object directory, anything but
  files in the pack directory, and a git directory or store another user owns are refused, and the
  git directory a root resolves to is recorded when it is allowed and must not change afterwards.
  The build yields to the event loop every few milliseconds and is refused past a wall-clock bound,
  so crafted content cannot hold the daemon's thread. Bounds on entries, bytes per blob, total
  bytes, nodes, edges, exports maps, globs and scanner lookahead either refuse the map or are
  reported in its coverage, never silently truncated. A git child's memory is not limited by
  Salidium; its time and output are.
- **Cache.** Built maps are kept owner-only under `project-map/cache`, keyed by the opt-in record
  itself, bounded in entries and bytes, and deleted on revocation.

### The page of a session and the list

[ADR 0009](decisions/0009-words-beside-the-record.md) records why the words of a session stand beside
its record, and why there is no verdict.

- **Facts.** `packages/core/src/facts/pageOf.ts` derives a `SessionPage` from the reduced state of a
  session. The page holds the requests and answers as they were written, the last run of each check
  with what limits its result, what changed after that run, the changed files, and the number of steps.
  A field that is absent means that the fact is not known, never that there was nothing.
- **Sentences.** `packages/core/src/facts/words.ts` holds every sentence about a session. Each one
  tests its own condition and returns nothing when the record does not support it. Its return type is
  made only in that file, so a sentence written elsewhere does not compile where the interface or the
  terminal prints one. `salidium show`, `salidium check-session` and the MCP tool
  `salidium_check_session` print the same sentences.
- **Rows.** `rowOf.ts` derives the row of the list from the page and from nothing else. `rowGroup`
  assigns the group. The first fact in a fixed order that needs the person decides.
- **Routes.** The daemon serves `GET /api/sessions/rows`, `/api/sessions/find` and
  `/api/sessions/:id/page`. A reader sends the version it has and gets an empty answer when nothing
  changed. Long texts, further files and steps are requested when the person opens them. A paired
  device gets the same page without what only the computer can do.
- **Storage.** Four tables hold the rows, the words for the search, the archived sessions and the
  answers of another agent. They can be made again from the events, except the last two. The version of
  the store did not change with them, so version 0.9.0 can open it again.
- **Older outputs.** `salidium show --brief`, the MCP tool `salidium_get_brief` and the saved file of a
  session keep their earlier fields and words, because other programs read them. The short report is a
  `salidium.canvas-spec/v1` document from `composeCanvasSpec`, which drops every reference that names
  nothing in the record.

### Intelligence sync foundation

Store schema 6 adds empty `sync_*` and `intelligence_*` tables. The migration performs no historical
backfill, creates no identity or destination, and enables no network activity. A destination creates
a stable random replica identity and two independently ordered durable lanes: data for puts and
control for consent, revocation, deletion, and scope fences. Control can therefore overtake data
that was queued while a device was offline. Senders read only committed SQLite rows; live registry
listeners are not an authority because they can fire before the local transaction commits.

The export unit is never a canonical event, checkpoint, `RunState`, or provider record. Those forms
contain prompts, commands, diffs, output, working directories, transcript paths, and source
identifiers. A strict allowlisted intelligence item contains bounded semantic fields and opaque
evidence descriptors. The local evidence map retains the provider lookup separately. Unknown fields
are rejected, not silently stripped. Secret redaction remains defense in depth and is not treated as
export minimization.

The contract vocabulary distinguishes observations, attributed claims, decisions, intentions,
commitments, outcomes, entities, relationships, explicit and inferred preferences, durable memory,
and inference. It separates verification state from calibrated probability, and working memory is
not durable. Phase 0's internal producer accepts only explicit user-confirmed decision threads:
selected option, rejected alternatives, rationale, owner, scope, status, lifecycle, and corrections
or supersessions. Existing agent-message classification and model output cannot promote themselves
to a decision.

Every operation has a local stream and replica namespace, lane position, stable operation id,
predecessor, and canonical content digest. A receiver must treat the same position and same digest as
replay, and the same position with different content as a security conflict. Batch acknowledgement
means durable transport acceptance only. Deletion completion is a separate receipt covering hosted
projections, search, embeddings, caches, and the backup restore fence; local tombstones remain until
that fact can be reconciled.

Reusable contracts needed by a future hosted service belong in this repository. Accounts, billing,
team synchronization, hosted retention, organization administration, and managed-service operations
do not.

## Known limitations

- Claude Code and Codex own their session formats; adapter updates may be needed when those formats
  change.
- OpenCode support is verified only against OpenCode 2.0.18 and labelled experimental. Its store
  does not keep permission prompts or replies, so a granted permission is unknown and only a
  declined call is observed. Its `write` tool records no diff: a new file's lines are counted, but
  an overwrite's removed lines are unknown and are carried as unknown rather than guessed. OpenCode
  2.x has no to-do tool, so OpenCode sessions show plans only as the agent's text.
- The OpenCode store must be a regular file on a local disk. Its reader is synchronous, so a store
  on a network filesystem that stops answering would stall the daemon; that setup is unsupported.
  A FIFO, device or directory at the store's path is never opened, and a store whose session
  tables are not plain tables is refused.
- Native Windows history import is supported, but the live hook relay currently requires POSIX
  `sh` and `curl`.
- Raw evidence depends on local provider files. The upgrade can recover fingerprints only while the
  provider source still exists; deleted source cannot be reconstructed.
- Claim and verification classifiers are conservative heuristics and must be evaluated on diverse
  corpora. Unknown results are expected.
- Retention is opt-in and physical database compaction is offline; the default keeps session history
  forever.
- The installed CLI does not yet load third-party provider packages. The descriptor and store
  factory surfaces are internal and embedding contracts, not an executable plug-in marketplace.
- Large per-session change histories are served as a whole rather than cursor-paged.
- The consumer feed does not announce a status that changes through time alone, such as a silent
  session turning from working to idle, and consumer credentials cannot yet be limited to particular
  repositories or managed in the interface.
- The schema-6 outbox has no destination UI or network sender yet and syncs nothing by default.
- Raw evidence is local. A second device may receive the confirmed decision and an explicit
  source-unavailable state, never a claim that an opaque evidence reference is remote proof.
- Phase 0 defines transport and lifecycle invariants, not demonstrated retrieval quality or product
  value. Cross-device recall remains gated on a released contract and an evaluated hosted consumer.

These limitations are product constraints, not reasons to weaken the evidence model. Until a case
can be supported, the page should say less or say unknown.
