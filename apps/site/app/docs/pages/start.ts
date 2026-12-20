import { code, command, h, p, shot, steps, table, terms, note, type RawPage } from "../types";

export const START_PAGES: RawPage[] = [
  {
    group: "start",
    slug: "overview",
    title: "Platform Overview",
    summary: "How Salidium Core and Salidium Live share one local comprehension engine.",
    blocks: [
      p(
        "Coding agents edit ten or more files in a minute. Verifying architectural boundaries, catching silent coupling, and answering live questions about how a system actually behaves is now the bottleneck. Salidium computes deterministic, citation-checked structure from your repositories first, then projects visual session reports, 4-depth interactive graphs, structural diff reviews, and live-call answers from that single source of truth.",
      ),
      h("One Engine, Peer Surfaces"),
      p(
        "Every Salidium surface consumes the same headless local comprehension engine (`@salidium/engine` and `@salidium/views`) and shares versioned private artifacts under `~/.salidium`. Surfaces stay independent peers so live calls remain isolated from background agent runs while sharing warmed symbol indexes, link caches, and compiler checkpoints.",
      ),
      code(
        "text",
        `Local Comprehension Engine (@salidium/engine + @salidium/views)
  Redacted Snapshots | Symbol & Link Indexes | TS7 & SCIP Precision
  UnderstandingGraph | ChangeReview | RepoDiagnostics | TrustZone Catalog
         |
         v
Shared Private Local Store (~/.salidium, 0700 dirs / 0600 files)
         |
         +--> Salidium Core (Apache-2.0 CLI, Daemon, Web UI, Stdio MCP)
         +--> Salidium Live (Native macOS Smoked Liquid Glass Overlay)`,
        "System Topology",
      ),
      table(
        ["Surface", "License & Delivery", "Primary Workflows"],
        [
          [
            "**Salidium Core** (`npx salidium`)",
            "Apache-2.0 CLI, loopback daemon, web UI, and local stdio MCP server",
            "Live session visual reports, 4-depth interactive explorer, structural change review, CI SARIF gates, and read-only coding-agent MCP tools.",
          ],
          [
            "**Salidium Live** (macOS App)",
            "Native macOS Smoked Liquid Glass floating overlay",
            "Live calls, architecture reviews, and demos with screen-share invisibility, sub-30 ms deterministic previews, speech dictation, and NDA room locks.",
          ],
        ],
      ),
      h("Deterministic Operations vs. Model Turns"),
      p(
        "Salidium keeps fast, deterministic local computation strictly separate from optional model calls. Structural findings, traces, and comparisons stay bound to verified `{ path, startLine, endLine }` anchors and explicit compiler soundness flags.",
      ),
      table(
        ["Operation", "Execution Path", "Typical Latency", "Network Calls"],
        [
          [
            "Symbol, link, and graph expansion (`graph`, `explore`, `pack`)",
            "Deterministic local engine",
            "Sub-ms to 25 ms warm",
            "None",
          ],
          [
            "Structural diff review, invariants, diagnostics, and affected tests",
            "Deterministic local engine",
            "20 ms to 200 ms",
            "None",
          ],
          [
            "Salidium Live instant preview (locations, callers, call chains)",
            "Deterministic local engine",
            "Sub-30 ms",
            "None",
          ],
          [
            "Optional Why and How session explanations",
            "Installed Claude/Codex CLI or loopback Ollama",
            "Multi-second model turn",
            "Provider API unless Local Only or loopback Ollama",
          ],
          [
            "Salidium Live full answer and mid-call audience rephrase",
            "Configured model provider via macOS Keychain key",
            "Multi-second model turn",
            "Selected model provider over HTTPS",
          ],
        ],
      ),
      h("Where to Start"),
      terms([
        [
          "[Quickstart](/docs/quickstart)",
          "Install with `npx salidium`, open your first live session report, and run zero-API-key structural review and MCP setup.",
        ],
        [
          "[Live Session Reports](/docs/session-reports)",
          "Monitor Claude Code and Codex sessions with live verdicts, check coverage, Rewind, and raw provider records.",
        ],
        [
          "[Interactive Explorer](/docs/explorer)",
          "Zoom deterministically from Depth 0 role clusters down to Depth 3 deduplicated surgical code slices.",
        ],
        [
          "[macOS Overlay](/docs/live-overlay)",
          "Use the Smoked Liquid Glass overlay on screen-shared calls with sub-30 ms previews and SQL-enforced TrustZones.",
        ],
        [
          "[MCP Server & Guardrails](/docs/mcp)",
          "Configure Claude Code, Cursor, Codex, and Antigravity with 17 read-only local MCP tools and pre-write patch checks.",
        ],
      ]),
    ],
  },
  {
    group: "start",
    slug: "quickstart",
    title: "Quickstart",
    summary: "Install Salidium with one command and run your first local review.",
    blocks: [
      p(
        "Salidium Core requires Node.js 24 or newer. No account, cloud sign-up, or API key is required to run live session reports, the 4-depth interactive explorer, structural change review, CI SARIF gates, or the local stdio MCP server.",
      ),
      h("Four-Step Setup"),
      steps([
        {
          title: "Launch Salidium Core",
          body: "Start the local loopback daemon and open the web interface. On first run, Salidium detects Claude Code and Codex, displays the exact files it wants to update, asks before installing hooks, and defaults optional written explanations to **Local only** (zero model calls).",
          command: "npx salidium",
        },
        {
          title: "Explore Any Repository Across Four Depths",
          body: "Open the interactive `#/explore` layered architecture canvas with `Cmd+K` jump search and live working-tree updates, or add `--json` for terminal output.",
          command: "salidium explore .",
        },
        {
          title: "Run Unified Deterministic Verification",
          body: "Evaluate uncommitted edits or a commit range across Change Review, `.salidium/invariants.json`, AST/CFG Boundary Dataflow, and minimal Affected Tests with zero LLM calls.",
          command: "salidium verify . --base=HEAD~1",
        },
        {
          title: "Connect Local MCP Tools to Your Coding Agent",
          body: "Preview idempotent local MCP registration for Claude Code, Cursor, Codex, and Antigravity before writing any config file.",
          command: "salidium mcp install all --with-guardrails --dry-run",
        },
      ]),
      h("What First Run Changes"),
      terms([
        ["`~/.claude/settings.json`", "Adds Salidium-owned Claude Code hook entries after writing `<file>.salidium-backup`."],
        ["`~/.codex/hooks.json`", "Adds Salidium-owned Codex hook entries after writing `<file>.salidium-backup`."],
        ["`~/.salidium/hooks/relay.sh`", "Writes the owner-only local hook relay script (`0700` dir / `0600` files)."],
      ]),
      p(
        "Only Salidium-owned entries are modified. Run `salidium uninstall-hooks` at any time to remove them cleanly without touching the rest of your agent settings.",
      ),
      note(
        "Codex trusts each hook by the hash of its definition, so a new or updated hook must be approved once. Salidium prints an explicit prompt when needed: open `/hooks` in Codex and trust it.",
      ),
      h("First-Run History and Token Gate"),
      p(
        "Salidium imports the last seven days of session files already written by Claude Code and Codex. Nothing older is read unless you set `SALIDIUM_HISTORY_DAYS` and run `salidium restart`.",
      ),
      p(
        "The local daemon binds strictly to `127.0.0.1` (default port `47822`) and mints a fresh owner token on every start. Opening the page through `salidium` or `salidium open` attaches the current token automatically; if the daemon restarts while a tab is open, the tab signs itself out and prompts for a fresh token rather than displaying stale state.",
      ),
      shot(
        "gate",
        "The Salidium local token gate showing the salidium open command beside a field for pasting a token.",
      ),
      h("Running Without a Browser Window"),
      p(
        "The web tab is only a control panel onto the local daemon. Closing the tab never stops session capture. Reopen it anytime with `salidium open`, watch queue and storage health in your terminal with `salidium status --watch`, or install the optional macOS always-on login service and menu-bar control:",
      ),
      command("salidium service install"),
      note(
        "On macOS, `salidium service install` compiles its small native menu-bar helper with Apple's Swift compiler (requires Xcode Command Line Tools). A deliberate `salidium stop` stays stopped while an unexpected crash is relaunched. Use `salidium service disable` or `salidium service uninstall` to turn off login startup while preserving all stored sessions and settings.",
      ),
    ],
  },
];
