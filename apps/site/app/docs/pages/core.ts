import { code, codeTabs, command, h, list, note, p, shot, table, terms, type RawPage } from "../types";

export const CORE_PAGES: RawPage[] = [
  {
    group: "core",
    slug: "session-reports",
    title: "Live Session Reports",
    summary: "Monitor Claude Code and Codex runs with live verdicts, check coverage, and Rewind.",
    blocks: [
      p(
        "Every Claude Code or Codex run becomes a live visual report that updates while the agent is still working. Reports answer one operational question first: can you leave this run alone, or does it need human review?",
      ),
      shot(
        "sessions",
        "The Salidium session list grouped into Review, Working, and Recent beside an open visual report.",
        true,
      ),
      h("The Verdict and Priority Order"),
      p(
        "At the top of every session, Salidium derives a single-line verdict in a fixed order of priority and states how it was reached:",
      ),
      shot(
        "masthead",
        "The top of a Salidium report showing the session title, metadata tags, and the verdict reading 4 files changed, unverified.",
      ),
      list(
        "The run is waiting on you for permission, input, or an answer.",
        "A check failed and no later passing check cleared it.",
        "The agent is actively working, along with its current task.",
        "Files changed with no passing verification run behind them.",
        "The latest check passed, naming the runner that passed.",
        "The count of flagged review items or changed files when nothing higher applies.",
      ),
      h("Verified Outcomes vs. Partial Scope"),
      p(
        "Salidium recognizes test, build, typecheck, and lint runners by the executed command, then parses both the command output and exit status. A command name alone never counts as proof: observed output outranks command naming.",
      ),
      terms([
        ["Passed", "Command output, exit code, or both confirmed a pass. When only one signal was observed, the row says which."],
        ["Failed", "The runner reported failures or exited non-zero."],
        [
          "Partial",
          "The runner output claimed a pass while the exit code disagreed. This marks output/exit disagreement, not a narrowed test filter.",
        ],
        ["Unknown", "No recognizable verification signal returned, or the command has not finished."],
      ]),
      p(
        "A test run narrowed to one file or filter is tracked separately as **partial scope**. A partial-scope pass never clears an unverified verdict, and neither does a lint-only pass.",
      ),
      h("Left and Needs You"),
      terms([
        [
          "Left",
          "Pending plan steps (marked `planned`), failed checks with no later pass (observed by Salidium), and up to five outstanding items the agent stated in its last turn (marked `reported`).",
        ],
        [
          "Needs You",
          "Rule-backed alerts naming the exact rule and firing count: waiting prompts, failed checks, failed turns, destructive commands (`rm -rf`, force push, hard reset, discarding checkout, `--no-verify`), git pushes, unverified edits, and claims without evidence where the agent claimed tests passed when none ran.",
        ],
      ]),
      h("Evidence, Rewind, and Raw Records"),
      p(
        "Open **Evidence** to inspect the working behind the verdict across four focused panels: **Coverage** (changed files mapped against passing checks since last edit), **Checks** (chronological runs), **Changed** (edited files ranked by lines moved), and **What Happened** (turn-by-turn timeline including subagents).",
      ),
      shot(
        "evidence",
        "The Evidence panel in Salidium showing file coverage squares mapped against passing checks.",
      ),
      p(
        "**Rewind** reveals a timeline tray beneath the report so you can scrub to any earlier turn or event badge and inspect the exact verdict at that moment. **History** displays a filterable table of derived state transitions with a **How we know** provenance column. Every statement and coverage square opens its **Record** drawer displaying both the stored Salidium event and the exact original line in the agent's transcript file.",
      ),
      shot(
        "rewind",
        "The Rewind tray beneath a report showing pastel turn bands and event badges along a horizontal timeline.",
      ),
      shot(
        "record",
        "The Record drawer showing the stored Salidium event beside the original provider record line and provenance metadata.",
      ),
      h("Optional Explanations and Local Models"),
      p(
        "Every observed and derived part of a report works with zero model calls. The optional **Why & How** narrative is the only model-written section and is always labelled `explained` wherever it appears.",
      ),
      shot(
        "models-usage",
        "The Models & Usage rail showing explanation trigger controls, active work and explanation models, and separate token ledgers.",
      ),
      terms([
        ["Local Only", "Full deterministic report and diagrams with zero model calls. Default on first run."],
        ["When Done", "One bounded, redacted model call after the session completes or goes quiet."],
        ["Each Reply", "One bounded, redacted model call after each agent reply."],
        [
          "Local Model (Ollama)",
          "Sends the redacted summary strictly to loopback Ollama (`127.0.0.1:11434` or loopback `OLLAMA_HOST`). Refuses cloud-tagged names, HTTP redirects, and non-loopback hosts, and never falls back to Claude or Codex.",
        ],
      ]),
      p(
        "Run `salidium explanations off` at any time as a persistent no-model-call switch without stopping live local reports. Optional **Personalize** terms restate an existing Why & How in your preferred terminology inside the browser tab without ever changing Verified, Left, or Needs You.",
      ),
      note(
        "Export writes the projected report and its provenance references as versioned JSON on disk. It excludes raw provider transcripts and never uploads files.",
      ),
    ],
  },
  {
    group: "core",
    slug: "explorer",
    title: "Interactive Explorer",
    summary: "Navigate any repository from high-level architecture down to surgical code slices.",
    blocks: [
      p(
        "Traditional code visualizers fail along two opposite modes: unbounded 200-node force-directed hairballs that drift across commits, or static Markdown wikis disconnected from the compiler and instantly stale after one edit. Salidium's Interactive Explorer (`salidium explore .`, served locally at `#/explore`) renders deterministic, density-capped structure projected straight from the local comprehension engine.",
      ),
      command("salidium explore ."),
      h("Four Synchronized Zoom Depths"),
      p(
        "Moving deeper narrows scope while keeping parent orientation pinned in the breadcrumb and depth rail. Every node and edge stays anchored 1:1 to exact `{ path, startLine, endLine }` locations and explicit compiler soundness truth.",
      ),
      table(
        ["Depth", "Primary Unit", "Engine Guarantee", "Typical Local Speed"],
        [
          [
            "**Depth 0: Concept Roles**",
            "Architectural role groups (`entry`, `orchestration`, `domain`, `storage`, `boundary`, `test`, `config`)",
            "Every concept group binds to verified `Loc[]` anchors and subsystem IDs; clicking zooms deterministically with zero LLM regeneration.",
            "Under 50 ms initial load",
          ],
          [
            "**Depth 1: Subsystems & Contracts**",
            "Layered subsystem DAG plus verified HTTP, Tauri IPC, gRPC, SSE/WS, package, and env-key boundaries",
            "Bounded layered layout (never a physics hairball); click any subsystem to inspect exports, coupling counts, and upstream/downstream chips.",
            "Under 15 ms p95 expand",
          ],
          [
            "**Depth 2: Execution Traces & Impact**",
            "Step-by-step call ladders, polyglot trait/protocol/interface implementations, and shortest transitive impact paths",
            "Each hop carries an explicit per-hop soundness badge (`Compiler Complete`, `Partial`, or `Syntax-Only`).",
            "Under 15 ms p95 trace",
          ],
          [
            "**Depth 3: Surgical Code Slices**",
            "Deduplicated, line-numbered `context.pack` slices with token budget telemetry",
            "Multi-turn `alreadyShown` range subtraction guarantees zero repeated lines across follow-up reads.",
            "Under 20 ms p95 fetch",
          ],
        ],
      ),
      h("CLI Graph Queries and Deduplicated Packing"),
      p(
        "Every Explorer interaction maps 1:1 to deterministic CLI commands and JSON outputs you can run in scripts or coding-agent shells:",
      ),
      code(
        "sh",
        `# Depth 0 concept overview as JSON
salidium graph overview . --depth=0 --json

# Trace execution and transitive reverse impact for a symbol
salidium graph trace . --symbol=createCharge --precise
salidium graph impact . --symbol=createCharge --direction=reverse

# Pack surgical code slices within a strict token budget
salidium pack . --query="idempotencyKey stripe retry" --budget-tokens=1800`,
        "Deterministic Graph & Context Packing CLI",
      ),
      h("Dual-Label Lenses and Keyboard Navigation"),
      p(
        "Optional stateless **Comprehension Lenses** project the same verified graph for a chosen audience (`engineer`, `architect`, `onboarding`, `reviewer`, `executive`) or against a reference technology (`react`, `django`, `rails`, `spring`) or cataloged repository. Lenses obey a strict **1:1 dual-label rule**: simplified framing always displays its canonical monospace `engineeringIdentity` and clickable `Loc`, and pressing `l` strips all framing instantly without re-indexing.",
      ),
      list(
        "Press `Cmd+K` or `/` to open the instant Jump Palette across files, symbols, subsystems, and contracts (sub-15 ms p95 even on 10,000-file monorepos).",
        "Press `0`, `1`, `2`, or `3` to switch depths directly inside the Understand tab.",
        "Switch across **Understand**, **Change Review**, **Diagnostics**, **Compare**, **Tour**, and **Drift** tabs using `ArrowLeft` and `ArrowRight`.",
        "Live file-watch events over authenticated loopback SSE refresh working-tree overlays and structural deltas automatically as edits land.",
      ),
      note(
        "Every repository identifier, file path, symbol name, README heading, commit subject, and diagnostic string is treated as untrusted input and rendered strictly via safe text nodes with zero raw HTML injection.",
      ),
    ],
  },
  {
    group: "core",
    slug: "change-review",
    title: "Change Review & Verification",
    summary: "Review architectural risk, invariants, and affected tests before raw git diffs.",
    blocks: [
      p(
        "Alphabetical unified git diffs bury architectural regressions inside hundreds of mechanical lines. Salidium's structural **Change Review** flips the review order: invariant violations, compiler soundness regressions, contract boundary diffs, boundary dataflow findings, and transitive blast radius surface first, while raw file hunks sit collapsed beneath.",
      ),
      command("salidium review . --base=HEAD~1"),
      command("salidium verify . --base=HEAD~1 --fail-on-invariant --fail-on-dataflow"),
      h("Structural Risk Before Raw Diffs"),
      terms([
        [
          "1. Risk Verdict & Invariant Violations",
          "Deterministic risk rating (`low`, `medium`, `high`) plus rule checks from `.salidium/invariants.json` (`layer-boundary`, `zero-cycles`, `contract-parity`, `soundness-ceiling`, `coupling-threshold`, `boundary-test-required`).",
        ],
        [
          "2. Compiler Soundness Regressions",
          "Flags changed declarations where static resolution degraded from `complete: true` to `complete: false` or introduced new unresolved dynamic call sites.",
        ],
        [
          "3. Contract Boundary Diffs",
          "Lists added, removed, or signature-changed exported APIs, HTTP/RPC/IPC endpoints, CLI commands, and interface/trait/protocol signatures.",
        ],
        [
          "4. Transitive Blast Radius & Shortest Impact Paths",
          "Computes bounded multi-hop reverse and forward impact to affected subsystems and entrypoints, displaying shortest paths (`changed symbol -> caller -> entrypoint`) with per-hop soundness badges.",
        ],
        [
          "5. Boundary Dataflow & Minimal Affected Tests",
          "Surfaces source-to-sink taint paths introduced by the change and selects minimal **proved affected tests**, **heuristic affected tests**, and **uncovered entrypoints**.",
        ],
      ]),
      h("Sample Verification Output and Constraint Export"),
      p(
        "Use `salidium verify --json` for machine-readable CI/agent reports, or `salidium review --export-constraints` to generate concise, anchor-backed structural constraints to hand straight back to a coding agent:",
      ),
      code(
        "json",
        `{
  "ok": false,
  "mode": "commit-range",
  "riskLevel": "high",
  "blastRadiusScore": 74,
  "gates": {
    "failOnInvariant": true,
    "failOnDataflow": true,
    "invariantGatePassed": false,
    "dataflowGatePassed": true,
    "riskGatePassed": true,
    "testsGatePassed": true
  },
  "summary": {
    "changedFiles": 4,
    "invariantViolations": 1,
    "dataflowFindings": 0,
    "highDataflowFindings": 0,
    "provedTestsCount": 2,
    "heuristicTestsCount": 1,
    "uncoveredEntrypointsCount": 0,
    "verificationStatus": "invariant-failed"
  }
}`,
        "salidium verify . --base=HEAD~1 --fail-on-invariant --json",
      ),
      h("Minimal Test Selection and Safe Execution"),
      p(
        "Run `salidium tests . --base=HEAD~1` for strictly read-only minimal test selection. When you opt into `--run-tests` on `salidium verify`, Salidium executes **only `provedTests`** via a strictly allowlisted binary table (`vitest`, `node --test`, `cargo test`, `pytest`, `go test`) using `execFile` (`shell: false`, zero arbitrary `package.json` script execution, capped at 12 tests, 30 s per test, 120 s total).",
      ),
      command("salidium tests . --base=HEAD~1 --precise"),
      command("salidium verify . --base=HEAD~1 --run-tests"),
      h("Invariant Rules, Drift Studio, and CI Gates"),
      p(
        "Bootstrap `.salidium/invariants.json` with `salidium invariants init`, verify rules locally with `salidium invariants check`, and record commit-level metrics into the local TrustZone-partitioned Drift Store with `salidium invariants drift --record`. In the Explorer's **Drift** tab, longitudinal coupling and soundness trends cross-link directly with recorded coding-agent sessions.",
      ),
      p(
        "For complete `.salidium/invariants.json` schemas, GitHub Actions SARIF 2.1.0 workflows, and pre-commit guardrail hooks, see [CI & Automation](/docs/ci-and-automation).",
      ),
    ],
  },
  {
    group: "core",
    slug: "diagnostics",
    title: "Diagnostics & Compiler Soundness",
    summary: "Run deterministic codebase checks with explicit compiler soundness guarantees.",
    blocks: [
      p(
        "`salidium diagnostics` analyzes any local repository deterministically without calling an LLM, emitting citation-backed findings across seven engineering families. Every finding includes exact `Loc[]` anchors, blast-radius metadata, and a direct `context.pack` entry for human or agent follow-up.",
      ),
      command("salidium diagnostics ."),
      h("Seven Verified Diagnostic Families"),
      table(
        ["Family", "Engine Source", "What It Surfaces"],
        [
          [
            "`extension-point`",
            "Symbol and compiler index (`implements`, Rust `Trait`, Python `Protocol`/ABC, Go interfaces)",
            "Clean adapter seams with bounded blast radius and exact implementation counts.",
          ],
          [
            "`unmatched-contract`",
            "Cross-service link extractor (HTTP, Tauri IPC, gRPC, SSE/WS, package exports, env-key names)",
            "One-sided routes, orphan events, undocumented env keys, or broken cross-service edges.",
          ],
          [
            "`soundness-hotspot`",
            "Compiler precision index (`open > 0` dynamic sites)",
            "Exact call sites preventing compiler-proved call-graph completeness.",
          ],
          [
            "`complexity-churn-hub`",
            "Fan-in graph metrics + git history churn",
            "High-leverage bottlenecks with elevated change velocity and downstream fan-in.",
          ],
          [
            "`boundary-test-gap`",
            "High-fan-in modules and protocol handlers cross-referenced against test references",
            "Public entrypoints and protocol handlers lacking direct boundary regression tests.",
          ],
          [
            "`unreferenced-export`",
            "Soundness-honest dead-code analyzer",
            "Exports proved unreferenced across a complete compiler graph, visibly separated from unproved candidates.",
          ],
          [
            "`boundary-dataflow`",
            "Linear-time AST and intra-procedural CFG dominance analyzer",
            "Field-sensitive taint traces from HTTP, IPC, or CLI ingress into `sql`, `shell`, `fs-path`, `raw-html`, `ssrf`, and `dynamic-exec` sinks, honoring sanitizers and early-return guards.",
          ],
        ],
      ),
      h("Soundness Honesty and Dead Code"),
      p(
        "Salidium never presents a syntax heuristic as a compiler proof. Every trace hop, caller list, and dead-code diagnostic distinguishes three explicit tiers in both color and text:",
      ),
      terms([
        [
          "Compiler Complete",
          "Backed by a complete compiler index (`backend: 'compiler'`, `complete: true`, `open: 0`). Only exports at this tier with zero references, zero cross-service link consumers, and non-public package status are ever marked **Proved Unused**.",
        ],
        [
          "Partial (`open: N`)",
          "Compiler-backed, but dynamic dispatch, reflection, or partial project coverage left `N` unresolved sites (`complete: false`). Dead-code claims are withheld and listed under **Unproved** with the exact reason.",
        ],
        [
          "Syntax-Only",
          "Fast default lexical/structural indexing (`--precise` off and no SCIP index loaded). Keeps cold cached CLI runs under 50 ms while clearly stating that cross-file dynamic dispatch is unproved.",
        ],
      ]),
      code(
        "text",
        `unreferenced-export (2 findings):
  [Proved Unused]  src/billing/legacyTax.ts:18-42  calculateLegacyVat
    reason: compiler-complete (open=0), 0 callers, 0 link consumers, non-entrypoint
  [Unproved]       src/plugins/loader.ts:11-29     registerCustomHook
    withheld: dynamic dispatch present (open=2); not flagged dead

boundary-dataflow (1 finding):
  [High | sql]     src/api/orders.ts:24 -> src/db/query.ts:51
    source: http req.query.status -> sink: sql template (no guard)`,
        "Example Soundness-Honest Diagnostic Output",
      ),
      h("Polyglot Precision With TypeScript & SCIP"),
      p(
        "Structural indexing covers **TypeScript/JavaScript**, **Rust**, **Python**, and **Go** immediately. For full compiler-backed resolution, enable `--precise` for TypeScript (lazy incremental TS7 worker pool plus commit-pinned zstd `salidium checkpoint` artifacts) or build/import a local **SCIP** binary index for Rust, Python, Go, or TypeScript:",
      ),
      codeTabs("Compiler Precision by Language", [
        {
          label: "TypeScript",
          lang: "sh",
          title: "Lazy TS7 Precise Pool & Shared Checkpoints",
          code: `# Run compiler-backed review without loading typescript on non-precise runs
salidium review . --precise
salidium diagnostics . --category=unreferenced-export --precise

# Pre-build and inspect a commit-pinned zstd checkpoint for sub-30 ms warm loads
salidium checkpoint build .
salidium checkpoint inspect .`,
        },
        {
          label: "Rust",
          lang: "sh",
          title: "Local SCIP Index via rust-analyzer",
          code: `# Invokes local rust-analyzer via execFile (zero shell, zero network)
salidium scip build . --lang=rust
salidium scip inspect .
salidium diagnostics . --precise`,
        },
        {
          label: "Python",
          lang: "sh",
          title: "Local SCIP Index via scip-python",
          code: `# Builds and validates .salidium/index.scip atomically
salidium scip build . --lang=python
salidium review . --base=HEAD~1 --precise`,
        },
        {
          label: "Go",
          lang: "sh",
          title: "Local SCIP Index via scip-go",
          code: `# Builds and validates .salidium/index.scip atomically
salidium scip build . --lang=go
salidium tests . --base=HEAD~1 --precise`,
        },
      ]),
      note(
        "`salidium scip build` invokes installed local indexers via `execFile` only (zero shell interpolation, strict timeout/output/env caps, zero network) and validates every protobuf index for byte, depth, entity, and path-confinement limits before installing `.salidium/index.scip` atomically.",
      ),
    ],
  },
  {
    group: "core",
    slug: "provenance",
    title: "Provenance & Evidence",
    summary: "How Salidium separates observed runtime facts from model-written summaries.",
    blocks: [
      p(
        "When an agent writes that tests passed or that an interface refactor is safe, you need to know whether Salidium directly observed the check, derived it deterministically from code, or merely echoed a sentence the model wrote. Every line in a session report carries one of five explicit provenance classes.",
      ),
      h("Five Trust Classes"),
      terms([
        [
          "Observed",
          "Directly recorded from a runtime, filesystem diff, exit code, or git commit. Never written by a model. Observed is the quiet default and prints no redundant badge.",
        ],
        [
          "Reported",
          "Text written by the coding agent or by you. Relayed and attributed honestly, never promoted to observed by parsing the agent's prose.",
        ],
        [
          "Derived",
          "Computed deterministically by Salidium from observed events or repository indexes. When a named rule raised an alert or verdict, that rule ID travels with the finding.",
        ],
        [
          "Planned",
          "Items taken from the agent's task list, representing stated intent rather than observed completion.",
        ],
        [
          "Explained",
          "Optional model-written Why and How prose. Always labelled explicitly with an `explained` badge and never allowed to alter Verified, Left, or Needs You.",
        ],
      ]),
      h("Structural Evidence Anchors"),
      p(
        "Across the Interactive Explorer, Change Review, Diagnostics, Cross-Repo Comparisons, Guided Tours, and Salidium Live, every diagram node and claim binds to concrete `Loc` evidence (`path`, `startLine`, `endLine`, optional `sourceId` and pinned `commit`). Clicking any anchor opens the exact line-numbered source slice or original provider record line rather than an ungrounded summary.",
      ),
      h("When Salidium Cannot Tell"),
      p(
        "Whenever evidence is incomplete, unavailable, or unproved, Salidium surfaces the gap explicitly instead of fabricating defaults:",
      ),
      list(
        "An exit code that was never observed stays `unknown`; it never defaults to `0`.",
        "A duration that cannot be computed prints `unknown`.",
        "Unobserved token counts are omitted rather than rendered as zero, and usage panels never fabricate currency estimates.",
        "Sessions with no recorded turns fold under **Nothing recorded** rather than being summarized.",
        "Under syntax-only indexing or partial compiler builds, Salidium withholds completeness proofs and marks dead-code candidates **Unproved**.",
      ),
    ],
  },
];
