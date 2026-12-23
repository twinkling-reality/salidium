import { command, h, list, note, p, table, terms, keys, type RawPage } from "../types";

export const REFERENCE_PAGES: RawPage[] = [
  {
    group: "reference",
    slug: "privacy-and-trust-zones",
    title: "Privacy, Security & Trust Zones",
    summary: "What stays local, when models run, file permissions, and NDA room locks.",
    blocks: [
      p(
        "Salidium is engineered so you always know exactly what stays on your machine, what crosses a network boundary when you opt into a model call, and how sensitive repositories stay isolated from each other.",
      ),
      h("What Stays Local and What Calls a Model"),
      p(
        "Salidium collects zero product telemetry and requires no Salidium cloud account. Network behavior is explicitly separated between deterministic local workflows and optional model turns:",
      ),
      table(
        ["Capability", "Network Boundary"],
        [
          [
            "Salidium Core daemon, session capture, Explorer, CLI `review`/`verify`/`diagnostics`/`tests`/`pack`/`scip`, and MCP server",
            "Strictly local (`127.0.0.1` loopback or local stdio). Zero external API calls.",
          ],
          [
            "Salidium Core optional Why and How explanations",
            "Off by default (**Local only**). When enabled, sends a bounded, redacted excerpt through your installed Claude/Codex CLI (contacting its provider) or strictly to local loopback Ollama (`127.0.0.1:11434`).",
          ],
          [
            "Salidium Live deterministic previews",
            "Strictly local (`127.0.0.1:47801`, sub-30 ms). Zero external API calls.",
          ],
          [
            "Salidium Live answer turns and audience rephrasing",
            "Sends bounded, redacted code slices and your question directly to your configured model provider using the API key stored in macOS Keychain.",
          ],
          [
            "Sandboxed remote OSS tours (`salidium tour --url`)",
            "Read-only HTTPS archive or bare fetch of public repositories on explicit user request (`protocol.allow=never`, zero hooks, zero execution).",
          ],
        ],
      ),
      h("File Permissions and Redaction"),
      list(
        "All state lives in `~/.salidium` (or `SALIDIUM_HOME`) with `0700` private directories and `0600` owner-only SQLite databases and binary caches, verified and repaired on startup.",
        "Persistent index and link caches open with `O_NOFOLLOW` and check cryptographic integrity, failing closed to a clean rebuild if tampered with.",
        "Credential files (`.env`, private keys, certificates, secret configs) are excluded before indexing. Env-key names may be linked across services, never secret values.",
        "Credential-shaped strings are redacted at ingest before storage, display, or model handoff. Redaction counts are tracked without exposing matched values.",
        "Raw host filesystem paths (`HOME`, repo roots, temp directories) are scrubbed from HTTP, SSE, MCP, and SARIF responses.",
        "In live git repositories, Salidium Core runs four read-only git commands (`rev-parse --show-toplevel`, `rev-parse HEAD`, `rev-parse --abbrev-ref HEAD`, `status --porcelain=v2`). Set `SALIDIUM_NO_GIT=1` to disable them.",
      ),
      h("SQL-Enforced Trust Zones and NDA Lock"),
      p(
        "Every opt-in portfolio catalog root, workspace, and Salidium Live room carries a `TrustZone`: `personal`, `oss-reference`, or `client:<opaque-id>`. Cross-repository recall enforces `WHERE trust_zone IN (...)` directly inside SQL **before** scoring, ranking, or returning any candidate.",
      ),
      table(
        ["Active Workspace / Room", "Allowed Recall Zones by Default", "Hard Isolation Guarantee"],
        [
          ["`client:A`", "`client:A`, `oss-reference`", "Can never surface, rank, or cite `client:B`. `personal` requires explicit `--allow-personal` or workspace opt-in."],
          ["`personal`", "`personal`, `oss-reference`", "Can never surface, rank, or cite any `client:*` zone."],
          ["`ndaLock: true` or `kind: 'audit'`", "None (Tier-2 recall disabled)", "Fail-closed refusal on every cross-repo recall or comparison request."],
        ],
      ),
      note(
        "`salidium doctor --bundle --dry-run` previews a diagnostic manifest before writing. Diagnostic bundles exclude raw transcripts, prompts, commands, outputs, tokens, secrets, and identifying paths.",
      ),
    ],
  },
  {
    group: "reference",
    slug: "cli",
    title: "CLI & Environment",
    summary: "Commands, flags, and environment variables for the Salidium CLI.",
    blocks: [
      p(
        "The `salidium` CLI bundles every local daemon control, session report command, deterministic comprehension analyzer, MCP server, and storage utility into one self-contained executable.",
      ),
      h("Session and Daemon Commands"),
      terms([
        ["`salidium`", "Connect detected agents on first run, start the daemon, and open the local UI (same as `npx salidium`)."],
        ["`salidium start` / `stop` / `restart`", "Control the background daemon (`--no-open` skips opening a browser tab on restart)."],
        ["`salidium daemon`", "Run the local daemon in the foreground."],
        ["`salidium open`", "Open the local UI with the current session token attached (`--storage` or `--operations` jumps directly)."],
        ["`salidium status [--watch]`", "Show operational health, queue, storage, alert, and explanation state (continuously refreshed with `--watch`)."],
        ["`salidium pause` / `resume`", "Pause all new session capture for up to 24 hours, or resume collection immediately."],
        ["`salidium show [session]`", "Print a session report in the terminal (`--detail=summary|detail|source`, `--width=N`)."],
        ["`salidium explanations [off|when-done|each-reply]`", "Inspect or set the persistent explanation model-call mode."],
        ["`salidium install-hooks` / `uninstall-hooks`", "Register or remove Claude Code and Codex hook relays cleanly."],
        ["`salidium service install|status|enable|disable|uninstall`", "Manage the optional macOS login service, crash recovery, and native menu-bar control."],
      ]),
      h("Codebase Engine Commands"),
      terms([
        ["`salidium explore [PATH]`", "Open the interactive 4-depth `#/explore` web interface (`--no-open` or `--json` for terminal overview)."],
        ["`salidium review [PATH]`", "Run structural Change Review (`--base=REF`, `--head=REF`, `--format=text|json|markdown|sarif`, `--fail-on-invariant`, `--fail-on-risk=medium|high`, `--precise`, `--export-constraints`, `--record-drift`)."],
        ["`salidium verify [PATH]`", "Run unified deterministic verification combining Change Review, Invariants, AST/CFG Boundary Dataflow, and Affected Tests (`--patch=FILE`, `--run-tests`, `--fail-on-invariant`, `--fail-on-dataflow`, `--precise`, `--json`)."],
        ["`salidium diagnostics [PATH]`", "Run all 7 deterministic diagnostic families (`--category=NAME`, `--precise`, `--drift`, `--pack`, `--json`)."],
        ["`salidium graph <overview|expand|trace|impact> [PATH]`", "Query the deterministic UnderstandingGraph (`--depth=0|1`, `--audience=ROLE`, `--precise`, `--json`)."],
        ["`salidium pack [PATH]`", "Build a deduplicated, token-budgeted surgical context pack (`--query=Q`, `--symbol=S`, `--loc=P:S-E`, `--already-shown=P:S-E`, `--budget-tokens=N`)."],
        ["`salidium tests [PATH]`", "Select minimal proved vs. heuristic affected tests and uncovered entrypoints (`--base=REF`, `--head=REF`, `--precise`, `--json`)."],
        ["`salidium invariants <init|check|drift> [PATH]`", "Bootstrap `.salidium/invariants.json`, verify architectural rules, or record longitudinal drift."],
        ["`salidium scip <build|import|inspect> [PATH]`", "Build, validate, or inspect local polyglot SCIP compiler indexes (`--lang=rust|python|go|ts|auto`)."],
        ["`salidium checkpoint <build|inspect|export|import> [PATH]`", "Build, verify, export, or import commit-pinned zstd compiler checkpoints."],
      ]),
      h("MCP, Hook, and Portfolio Commands"),
      terms([
        ["`salidium mcp`", "Run the read-only local stdio MCP server exposing 13 engine tools and 4 session tools."],
        ["`salidium mcp install [claude-code|cursor|codex|antigravity|all]`", "Idempotently register the local MCP server (`--with-guardrails`, `--dry-run`, `--config-dir=PATH`)."],
        ["`salidium hook <install|uninstall> [pre-commit|pre-push|claude-code|codex|all]`", "Install or remove opt-in git gates and agent guardrail hooks (`--fail-on-risk=medium|high`, `--dry-run`)."],
        ["`salidium catalog <add|roots|remove|rescan|repos|search|recall>`", "Manage opt-in Tier-2 portfolio roots and TrustZone-isolated recall (`--trust-zone=ZONE`, `--allow-personal`, `--nda-lock`)."],
        ["`salidium compare <CATALOG_ID> [PATH]`", "Run a dual-snapshot-verified comparison against a read-only reference repository (`--topic=TOPIC`, `--allow-personal`, `--nda-lock`)."],
        ["`salidium tour [PATH]`", "Build a commit-pinned Guided Tour over a local repo, curated reference (`--curated=ID`, `--list-curated`), or public HTTPS repo (`--url=URL`, `--mode=tarball|git`)."],
        ["`salidium doctor [--bundle --dry-run]`", "Diagnose local setup health or preview/write a redacted diagnostic bundle."],
        ["`salidium storage` / `retention` / `maintenance` / `reingest` / `config`", "Inspect storage composition, configure retention (`forever|30|90|365`), run verified optimization, inspect policy provenance, or queue re-ingestion."],
      ]),
      command("salidium doctor"),
      note(
        "Offline store mutations (`reingest`, `retention apply`, `retention compact`, `pin`, `unpin`, and `forget`) refuse to rewrite the SQLite store while the daemon is running. Run `salidium stop` first.",
      ),
      h("Environment Variables"),
      terms([
        ["`SALIDIUM_HOME`", "State and cache directory. Defaults to `~/.salidium`."],
        ["`SALIDIUM_PORT`", "Loopback port for Salidium Core daemon. Defaults to `47822`."],
        ["`SALIDIUM_HISTORY_DAYS`", "Whole days of agent session history to import on startup. Defaults to `7`; non-integer values are rejected."],
        ["`SALIDIUM_EXPLAINER`", "`auto`, `claude`, `codex`, `ollama`, or `off`. Locks the explanation helper choice in the UI."],
        ["`SALIDIUM_EXPLAIN_MODEL`", "Locks a specific model ID for optional Why and How explanations."],
        ["`SALIDIUM_NO_GIT`", "Set to `1` to disable read-only git status and commit snapshots in session capture."],
        ["`SALIDIUM_LOG` / `SALIDIUM_LOG_FILE`", "Log level (`silent`, `info`, `debug`) and structured log output path."],
        ["`CLAUDE_CONFIG_DIR` / `CODEX_HOME`", "Overrides for Claude Code (`~/.claude`) and Codex (`~/.codex`) configuration paths."],
        ["`OLLAMA_HOST`", "Loopback address for local Ollama explanations (`127.0.0.1`, `::1`, or `localhost`; defaults to `127.0.0.1:11434`). Non-loopback hosts are refused."],
      ]),
    ],
  },
  {
    group: "reference",
    slug: "limits",
    title: "Keyboard & Limits",
    summary: "Keyboard shortcuts across every surface plus explicit platform limits.",
    blocks: [
      p(
        "Every Salidium surface is designed for keyboard-first navigation. Shortcuts stay inactive while typing inside an input or search field and while unrelated modifier keys are held.",
      ),
      h("Session Report Shortcuts"),
      keys([
        [["["], "Show or hide the session list sidebar."],
        [["h"], "Show or hide the History rail."],
        [["l"], "Return to live view while scrubbed back in Rewind."],
        [["←", "→"], "Step to the previous or next stored record while the Record drawer is open."],
        [["Esc"], "Close the active Record drawer, modal panel, popover, or narrow sidebar."],
      ]),
      h("Interactive Explorer Shortcuts"),
      keys([
        [["⌘", "K"], "Open the instant Jump Palette across symbols, files, subsystems, and contracts (`/` also focuses search)."],
        [["0", "1", "2", "3"], "Jump directly between Depth 0 (Concepts), Depth 1 (Subsystems), Depth 2 (Traces), and Depth 3 (Code Slices)."],
        [["←", "→"], "Switch between Understand, Change Review, Diagnostics, Compare, Tour, and Drift tabs when the tablist has focus."],
        [["j", "k"], "Step down or up through subsystems, trace hops, diagnostic findings, or tour steps."],
        [["l"], "Toggle plain engineering labels instantly when a Comprehension Lens is active."],
        [["Esc"], "Close the active constraint export drawer or inspector overlay and restore focus."],
      ]),
      h("Salidium Live Overlay Shortcuts"),
      keys([
        [["⌥", "⇧", "Space"], "Global macOS hotkey to summon or hide the Smoked Liquid Glass floating overlay."],
        [["⌘", ","], "Open Salidium Live Settings (workspaces, TrustZone policy, speech, and macOS Keychain API keys)."],
        [["↑", "↓"], "Navigate previous questions in the overlay follow-up input."],
        [["Esc"], "Close popovers, collapse expanded detail, or dismiss the overlay panel."],
      ]),
      h("Known Limits and Recovery"),
      terms([
        [
          "Native Windows",
          "The live hook relay requires a POSIX shell and `curl`, so native Windows does not install the sub-second hook relay. Salidium Core still reads agent session files directly, so history import and live tailing continue to work.",
        ],
        [
          "Recognized Check Runners",
          "Only explicit test, build, typecheck, and lint commands count as verification checks. Watch-mode and backgrounded runs never clear an unverified verdict.",
        ],
        [
          "Partial Compiler Resolution",
          "Syntax-only indexing and partial TypeScript or SCIP builds never assert complete call graphs or proved-unused dead code. Run `--precise` or `salidium scip build` for full compiler-backed resolution.",
        ],
        [
          "Session Retention and Re-Ingestion",
          "Sessions are kept indefinitely unless you set a retention policy (`salidium retention 30|90|365`). Working, waiting, and pinned sessions are never pruned automatically. To re-read previously imported session files after an upgrade, stop the daemon and run `salidium reingest --all` followed by `salidium restart`.",
        ],
        [
          "Ingest Warnings and Collection Gaps",
          "Unreadable transcript lines become explicit ingest warnings, and sustained hook pressure records a collection gap rather than silently dropping events.",
        ],
      ]),
      note(
        "Run `salidium doctor` whenever setup or collection looks off. It verifies permissions, hooks, daemon reachability, and storage integrity directly and reports concrete findings rather than opaque scores.",
      ),
    ],
  },
];
