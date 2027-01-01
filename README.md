# Salidium

**See each session of your coding agent on one page, with the recorded facts beside its own words.**

Reading back a session of Claude Code or Codex means scrolling through the whole transcript. Salidium
puts each session on one page: your request, the agent's answer and, beside it, what Salidium
recorded. The page updates while the agent works, and the list starts with the sessions that need your
attention.

```bash
npx salidium
```

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/site/public/walkthrough-dark.gif">
  <img src="apps/site/public/walkthrough-light.gif" alt="Salidium in use, in four pictures: the page of a session with a drawing of why and how the work was done, and beside it the record, which says that 2 files changed after the tests passed; the changed lines of one of these files; the test run that came before; and another session, in which 3 of 211 tests failed.">
</picture>

Salidium is [MIT-licensed](LICENSE), open source, and local-first. The event store and the interface
run on your machine with no Salidium telemetry. Raw transcripts stay local. A model can write an
explanation of why and how the work was done. This is off until you turn it on, and the setup
asks. It sends a bounded, redacted excerpt through your installed agent CLI, which may contact its
provider.

Salidium does not decide whether the work is complete or correct. For that, **Ask Another Agent** on
the page of a session starts a second agent in your own Claude Code. It compares the files with your
request and can change nothing. It starts only when you press the button, sends the conversation and
the files it reads to Anthropic, and counts toward your usage. The button is there for sessions of
Claude Code on a Mac once you have turned explanations on. Everywhere else the page gives you the
question to paste into a new chat.

Local operations are available through the interface and CLI: queue and storage readings are exact
when safely observable and explicitly unavailable rather than partial, while health trends remain
bounded estimates. Both surfaces show durable maintenance progress, transition-based local alerts,
and versioned policy with source labels. The CLI can also produce a redacted diagnostic bundle, and
native desktop notifications are separately opt-in. The browser is only a control panel: closing it
does not stop the local daemon, and CLI status and control remain available without it. On macOS,
optional always-on mode adds login startup, crash recovery, and a native menu-bar control without
adding telemetry or a cloud dependency.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="apps/site/public/report-dark.png">
  <img src="apps/site/public/report-light.png" alt="The page of one session: a generated explanation with a drawing of why and how at the top, below it the request and the agent's answer, and beside them what Salidium recorded, by time: two files changed, 118 tests passed, two more files changed after that run, and the commit.">
</picture>

Supported agents: Claude Code and Codex. Node.js 24 or newer is required. The first time, a setup
opens in your browser. It asks how Salidium looks, which agents it connects, whether it starts when
you log in to your Mac, how long it keeps your sessions, and whether a model writes explanations. Each
choice shows what it does. Only the look changes at once, the rest with the last press. Explanations are
off and sessions are kept forever unless you choose otherwise.

## Deterministic Codebase Review, Verification & Explorer

Beside the list and the pages of your sessions, Salidium includes a local, zero-API-key deterministic engine
for repository comprehension, structural change review, a search for dangerous data flows, test
selection, and coding-agent guardrails:

| Command | Purpose |
| --- | --- |
| `salidium explore .` | Open the project in the interface, as a map of its parts that stays current while you edit. |
| `salidium review . --base=HEAD~1 --format=sarif` | Run structural change review over working-tree edits or commit ranges with SARIF 2.1.0 output. |
| `salidium verify . --base=HEAD~1 --fail-on-invariant --fail-on-dataflow` | Unified verification combining `ChangeReview`, `InvariantRegistry`, the search for data flows, and `AffectedTests` (add `--run-tests` to run `provedTests` only via a strict runner allowlist). Exit code 3 means that an edit, a rule or a test was left out. |
| `salidium diagnostics .` | List what is worth a look: extension points, contracts, soundness, churn, test gaps, exports that nothing seems to use, and data flows from a request to a dangerous call. A search by name, not a proof. |
| `salidium tests . --base=HEAD~1` | Name the tests that a change can affect and the entrypoints without one, and say when a test can be missing (read-only). |
| `salidium scip build . --lang=auto` | Build and validate a local SCIP index with an indexer you installed (`rust-analyzer`, `scip-python`, `scip-go`, `scip-typescript`). `--precise` uses it. |
| `salidium mcp install all --with-guardrails --dry-run` | Preview idempotent local stdio MCP registration and an opt-in guardrail that checks each edit of Claude Code and Codex. |

- **Fast repeated runs:** digest-checked binary caches (`SLIX` symbol index, `SLLK` link cache) keep
  repeated CLI runs and large PR diffs fast.
- **Uses are found by name:** Salidium looks for calls by the name of a function and the imports
  around it. It can miss a call that is made in another way, and it says so. The compiler index for
  TypeScript and JavaScript is not part of the npm package yet. `--precise` uses a SCIP index when
  you built one, and says when there is nothing better than names.
- **A project in the interface (`#/explore`):** a map of its parts, each above what it uses, what your
  uncommitted edits can reach and which tests they affect, findings, data flows step by step (`sql`,
  `shell`, `fs-path`, `raw-html`, `ssrf`, `dynamic-exec`, `open-redirect`), and which recorded sessions
  changed which parts. `Cmd+K` finds a part, a file or a function.
- **Read-only local MCP server (`salidium mcp`):** exposes 13 path-scrubbed, `TrustZone`-isolated
  engine tools (`graph_overview`, `graph_expand`, `graph_trace`, `context_pack`, `change_review`,
  `check_patch`, `verify_change`, `export_constraints`, `repo_diagnostics`, `affected_tests`,
  `catalog_recall`, `catalog_compare`, `remote_tour`) plus local session inspection tools. The zone of
  an agent is that of the repository its server was started in, and a request can only narrow it.

## Architecture & Security Model

- `packages/views` (`@salidium/views`): pure ES2024+DOM shared types, path confinement, and redaction helpers.
- `packages/engine` (`@salidium/engine`): headless deterministic snapshot, symbol/link index, search for data flows, invariants, drift store, SCIP importer, and a TypeScript compiler index that the npm package does not carry yet.
- `packages/daemon`: loopback `127.0.0.1` SQLite event store, hook relay, QoS-scheduled `/api/explorer/*` API, and SSE watcher.
- `packages/ui`: React interface with the list of sessions, the page of a session, and the `#/explore` comprehension workspace.
- `packages/cli` (`salidium`): self-contained bundled CLI with zero runtime dependencies.

Engine binary caches (`SLIX`, `SLLK`) use `O_NOFOLLOW` and SHA-256 verification, and are made again when a
file is damaged or open to other users. So is the `.zst` container of a compiler index. This does not
protect against a program that runs under your own account. SQLite stores (`salidium.db`, `drift.db`,
`catalog.db`, and `.idx.sqlite`) use `0700` when creating missing private directories and `0600` on
writable opens (skipped for `salidium.db` in `readOnly` and `concurrentWriter` modes); engine SQLite
stores check for symlinks with `lstatSync` before open, and `.idx.sqlite` verifies metadata SHA-256
fields matching its `.zst` container. `salidium.db` does not use `O_NOFOLLOW` or a cryptographic
integrity check on open (`PRAGMA integrity_check` runs during `compact()` and optimization).
Sensitive files (`.env`, private keys, credentials) are excluded before indexing, raw host filesystem
paths are scrubbed from HTTP, MCP, and SARIF outputs of the engine (the session tools of the MCP server
name the folder of the repository they were started in), and portfolio comparisons enforce fail-closed
`TrustZone` and `ndaLock` isolation: a repository keeps the narrowest zone it was given, and a locked
one appears in no list, search or comparison of another. See
[Trust zones and the NDA lock](docs/using-salidium.md#trust-zones-and-the-nda-lock).

## Documentation

The documentation is at [salidium.com/docs](https://salidium.com/docs).

1. [What Salidium is](https://salidium.com/docs/overview)
2. [Quickstart](https://salidium.com/docs/quickstart)
3. [Update from 0.9.0](https://salidium.com/docs/update)
4. [The session list](https://salidium.com/docs/sessions)
5. [The session page](https://salidium.com/docs/session-reports)
6. [Explanations](https://salidium.com/docs/explanations)
7. [How we know](https://salidium.com/docs/provenance)
8. [Privacy](https://salidium.com/docs/privacy)
9. [Settings and storage](https://salidium.com/docs/settings)
10. [Commands](https://salidium.com/docs/cli)
11. [Keyboard and limits](https://salidium.com/docs/limits)
12. [Explorer](https://salidium.com/docs/explorer) (early)
13. [Change review](https://salidium.com/docs/change-review) (early)
14. [Tools for your agent](https://salidium.com/docs/mcp) (early)
15. [Checks in pull requests](https://salidium.com/docs/ci-and-automation) (early)

In this repository: [Using Salidium](docs/using-salidium.md),
[architecture](docs/architecture.md), the
[open-source and hosted-service boundary](docs/open-source-boundary.md),
[long-term intelligence](docs/long-term-intelligence.md) and its
[evaluation protocol](docs/evaluation-protocol.md), [contributing](CONTRIBUTING.md), and the
[security policy](SECURITY.md).

## Development

```bash
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

Run from source with `pnpm salidium`. The public CLI is bundled as one self-contained script, and
the separately releasable `@salidium/sync-contract` and `@salidium/consumer-contract` packages
contain only strict interoperability schemas.
