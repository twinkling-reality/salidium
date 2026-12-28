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
  <img src="apps/site/public/walkthrough-light.gif" alt="Salidium in use, in four pictures: the page of a session with the request, the agent's answer and a shaded box that says 118 tests passed and stripe.ts changed after them; the changed lines of that file; the output of the test run; and another session, in which 3 tests failed.">
</picture>

Salidium is [MIT-licensed](LICENSE), open source, and local-first. The event store and the interface
run on your machine with no Salidium telemetry. Raw transcripts stay local. A model can write an
explanation of why and how the work was done. This is off until you turn it on, and the first run
asks. It sends a bounded, redacted excerpt through your installed agent CLI, which may contact its
provider.

Salidium does not decide whether the work is complete or correct. For that, **Ask another agent** on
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
  <img src="apps/site/public/report-light.png" alt="The page of one session: the request at the top, below it the agent's answer, a written explanation and the changed files, and beside them a shaded box with what Salidium recorded: 118 tests passed, two files changed after that run, the branch and the commit.">
</picture>

Supported agents: Claude Code and Codex. Node.js 24 or newer is required. On first run Salidium
finds the agents, shows the local settings it wants to update, asks permission, and opens the
interface. It also asks whether written explanations should stay local-only, run when a session is
done, or update after each reply. Local only is the default.

## Deterministic Codebase Review, Verification & Explorer

Beside the list and the pages of your sessions, Salidium includes a local, zero-API-key deterministic engine
for repository comprehension, structural change review, AST/CFG boundary dataflow, minimal test
selection, and coding-agent guardrails:

| Command | Purpose |
| --- | --- |
| `salidium explore .` | Open the interactive `#/explore` layered architecture canvas (`Cmd+K` / `/` search and live watch). |
| `salidium review . --base=HEAD~1 --format=sarif` | Run structural change review over working-tree edits or commit ranges with SARIF 2.1.0 output. |
| `salidium verify . --base=HEAD~1 --fail-on-invariant --fail-on-dataflow` | Unified verification combining `ChangeReview`, `InvariantRegistry`, AST/CFG dataflow, and `AffectedTests` (add `--run-tests` to run `provedTests` only via a strict runner allowlist). |
| `salidium diagnostics .` | Run 7-family diagnostics (extension points, contracts, soundness, churn, test gaps, dead exports, dataflow). |
| `salidium tests . --base=HEAD~1` | Select minimal proved vs heuristic affected tests and uncovered entrypoints (read-only). |
| `salidium scip build . --lang=auto` | Build and validate a local polyglot SCIP compiler index (`rust-analyzer`, `scip-python`, `scip-go`, `scip-typescript`). |
| `salidium mcp install all --with-guardrails --dry-run` | Preview idempotent local stdio MCP registration and opt-in Claude Code / Codex guardrail hooks. |

- **Sub-50ms warm local CLI & resident incremental precision:** tamper-checked binary caches
  (`SLIX` symbol index, `SLLK` link cache, `SLCP` v2 zstd compiler checkpoints) and a resident warm
  `ts.BuilderProgram` pool keep repeated CLI runs, large PR diffs, and dirty-file soundness refreshes
  fast with zero eager `typescript` loads on non-precise commands.
- **Interactive `#/explore` web interface:** Depth 0..3 layered architecture canvas with `Cmd+K` / `/`
  Jump Palette, step-by-step Boundary Dataflow Trace cards (`sql`, `shell`, `fs-path`, `raw-html`,
  `ssrf`, `dynamic-exec`) with one-click Depth 3 `context.pack` pinning, Affected Tests & Export bar,
  and bidirectional Session <-> Architecture cross-navigation in Drift Studio.
- **Read-only local MCP server (`salidium mcp`):** exposes 13 path-scrubbed, `TrustZone`-isolated
  engine tools (`graph_overview`, `graph_expand`, `graph_trace`, `context_pack`, `change_review`,
  `check_patch`, `verify_change`, `export_constraints`, `repo_diagnostics`, `affected_tests`,
  `catalog_recall`, `catalog_compare`, `remote_tour`) plus local session inspection tools.

## Architecture & Security Model

- `packages/views` (`@salidium/views`): pure ES2024+DOM shared types, path confinement, and redaction helpers.
- `packages/engine` (`@salidium/engine`): headless deterministic snapshot, symbol/link index, AST/CFG dataflow, invariants, drift store, SCIP importer, and lazy TypeScript precision engine.
- `packages/daemon`: loopback `127.0.0.1` SQLite event store, hook relay, QoS-scheduled `/api/explorer/*` API, and SSE watcher.
- `packages/ui`: React interface with the list of sessions, the page of a session, and the `#/explore` comprehension workspace.
- `packages/cli` (`salidium`): self-contained bundled CLI with zero runtime dependencies.

Engine binary caches (`SLIX`, `SLLK`) and the `.zst` checkpoint container use `O_NOFOLLOW`, SHA-256
verification, and fail-closed rebuild on tampering. SQLite stores (`salidium.db`, `drift.db`,
`catalog.db`, and `.idx.sqlite`) use `0700` when creating missing private directories and `0600` on
writable opens (skipped for `salidium.db` in `readOnly` and `concurrentWriter` modes); engine SQLite
stores check for symlinks with `lstatSync` before open, and `.idx.sqlite` verifies metadata SHA-256
fields matching its `.zst` container. `salidium.db` does not use `O_NOFOLLOW` or a cryptographic
integrity check on open (`PRAGMA integrity_check` runs during `compact()` and optimization).
Sensitive files (`.env`, private keys, credentials) are excluded before indexing, raw host filesystem
paths are scrubbed from HTTP, MCP, and SARIF outputs, and portfolio comparisons enforce fail-closed
`TrustZone` and `ndaLock` isolation.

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
