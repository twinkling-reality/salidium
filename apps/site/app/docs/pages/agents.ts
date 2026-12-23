import { code, codeTabs, command, h, list, note, p, table, terms, type RawPage } from "../types";

export const AGENT_PAGES: RawPage[] = [
  {
    group: "agents",
    slug: "mcp",
    title: "MCP Server & Guardrails",
    summary: "Connect Claude Code, Cursor, Codex, and Antigravity to 17 read-only local tools.",
    blocks: [
      p(
        "Salidium ships a strictly read-only local stdio MCP server (`salidium mcp`) alongside JSON CLI commands so coding agents can inspect architecture, pack deduplicated code slices, and verify candidate diffs in memory before touching disk.",
      ),
      h("Choosing Between CLI and MCP"),
      p(
        "Both interfaces execute the exact same local comprehension engine with identical path scrubbing and TrustZone enforcement. Choose the surface that best fits your agent's context budget:",
      ),
      table(
        ["Interface", "Best Fit", "Context Window Footprint"],
        [
          [
            "**CLI (`salidium pack`, `review --json`, `verify --json`)**",
            "Terminal-native coding agents and CI pipelines",
            "Lowest upfront overhead: zero tool schemas loaded until a command runs; returns only bounded JSON or text output.",
          ],
          [
            "**Local Stdio MCP (`salidium mcp`)**",
            "IDE agents and multi-turn interactive sessions (Claude Code, Cursor, Codex, Antigravity)",
            "Typed, discoverable JSON schemas for 13 engine tools and 4 session tools with strict read-only guarantees.",
          ],
        ],
      ),
      h("Setup for Coding Agents"),
      p(
        "Run `salidium mcp install` to configure supported coding agents safely and idempotently. It refuses symlinks (`O_NOFOLLOW`) and corrupt configs rather than clobbering existing settings, writes atomically with `0600` permissions, and supports `--dry-run` previews. Add `--with-guardrails` to include opt-in `PreToolUse` and `PostToolUse` verification templates for Claude Code and Codex.",
      ),
      command("salidium mcp install all --with-guardrails --dry-run"),
      codeTabs("MCP Client Configuration", [
        {
          label: "Claude Code",
          lang: "json",
          title: "~/.claude.json (via salidium mcp install claude-code)",
          code: `{
  "mcpServers": {
    "salidium": {
      "command": "salidium",
      "args": ["mcp"]
    }
  }
}`,
        },
        {
          label: "Cursor",
          lang: "json",
          title: "~/.cursor/mcp.json (via salidium mcp install cursor)",
          code: `{
  "mcpServers": {
    "salidium": {
      "command": "salidium",
      "args": ["mcp"]
    }
  }
}`,
        },
        {
          label: "Codex",
          lang: "toml",
          title: "~/.codex/config.toml (via salidium mcp install codex)",
          code: `[mcp_servers.salidium]
command = "salidium"
args = ["mcp"]`,
        },
        {
          label: "Antigravity",
          lang: "json",
          title: "~/.gemini/antigravity/mcp_config.json (via salidium mcp install antigravity)",
          code: `{
  "mcpServers": {
    "salidium": {
      "command": "salidium",
      "args": ["mcp"]
    }
  }
}`,
        },
      ]),
      h("Engine MCP Tool Reference (13 Read-Only Tools)"),
      p(
        "Every engine tool is strictly read-only: zero repository writes, zero catalog mutation, zero git hooks, and zero command execution. Raw host paths (`HOME`, repo roots, temp dirs) are scrubbed from every response, and cross-repo calls enforce fail-closed `TrustZone` and `ndaLock` rules.",
      ),
      table(
        ["Tool", "Key Parameters", "Purpose"],
        [
          ["`graph_overview`", "`depth` (0|1), `prefixes`, `precise`, `lens`", "Deterministic Depth 0 concept roles or Depth 1 subsystems and boundaries with optional 1:1 dual-label lens."],
          ["`graph_expand`", "`nodeId`, `prefixes`, `precise`, `lens`", "Expand a single concept, subsystem, or file node with declarations, verified edges, and soundness flags."],
          ["`graph_trace`", "`symbol` or `file`/`line`, `mode` (`trace`|`impact`), `direction`, `maxHops`, `precise`", "Trace execution hops, polyglot implementations, or bounded shortest transitive impact paths."],
          ["`context_pack`", "`query`, `symbolNames`, `locs`, `alreadyShown`, `budgetTokens`", "Build a token-budgeted, deduplicated surgical code pack with exact `Loc` ranges and zero repeated lines."],
          ["`change_review`", "`baseRef`, `headRef`, `prefixes`, `invariants`, `precise`", "Structural Change Review over uncommitted edits or commit ranges: risk, invariants, contract diffs, and blast radius."],
          ["`check_patch`", "`patch` (unified diff <= 512 KB), `invariants`, `maxHops`", "Pre-write guardrail evaluating a proposed unified diff purely in memory before files are written to disk."],
          ["`verify_change`", "`baseRef`, `headRef`, `patch`, `precise`, `failOnInvariant`, `failOnDataflow`, `failOnRisk`", "Read-only unified verification combining Change Review, Invariants, AST/CFG Dataflow, and Affected Tests."],
          ["`export_constraints`", "`baseRef`, `headRef`, `invariants`, `precise`", "Export verified structural constraints (contract, soundness, fan-in, architecture, invariant, testing) for agent handoff."],
          ["`repo_diagnostics`", "`categories`, `maxPerCategory`, `precise`", "Run all 7 verified diagnostic families including soundness-honest unreferenced exports and boundary dataflow."],
          ["`affected_tests`", "`baseRef`, `headRef`, `precise`, `maxHops`", "Select minimal proved vs. heuristic affected test files and uncovered changed entrypoints (never runs tests)."],
          ["`catalog_recall`", "`query`, `trustZone`, `allowPersonal`, `ndaLock`, `limit`", "Query the opt-in Tier-2 catalog under SQL-enforced TrustZone rules; returns opaque 16-hex `catalogId`s."],
          ["`catalog_compare`", "`referenceCatalogId`, `topic`, `trustZone`, `allowPersonal`, `ndaLock`", "Dual-snapshot-verified comparison against an ephemerally mounted read-only reference repository."],
          ["`remote_tour`", "`curatedId` or `url`, `ref`, `mode`, `maxSteps`, `listCurated`", "Build a commit-pinned Guided Tour over a curated OSS reference, public HTTPS archive/repo, or local repo."],
        ],
      ),
      h("Example Multi-Turn Context Pack & Pre-Write Patch Check"),
      p(
        "Pass previously read ranges back in `alreadyShown` on follow-up `context_pack` calls so Salidium subtracts overlapping lines automatically and never wastes agent context tokens:",
      ),
      code(
        "json",
        `{
  "tool": "context_pack",
  "arguments": {
    "query": "createCharge idempotencyKey retry",
    "budgetTokens": 1800,
    "alreadyShown": [
      { "path": "payments/chargeService.ts", "startLine": 42, "endLine": 61 }
    ]
  }
}`,
        "Multi-Turn Deduplicated context_pack Request",
      ),
      code(
        "json",
        `{
  "tool": "check_patch",
  "arguments": {
    "patch": "--- a/charge.ts\\n+++ b/charge.ts\\n@@ -43 +43 @@\\n- key(id)\\n+ uuid()"
  }
}`,
        "In-Memory Pre-Write check_patch Guardrail",
      ),
      h("Session Coordination MCP Tools (4 Tools)"),
      p(
        "When the local Salidium Core daemon is running, four additional tools expose live coding-agent session telemetry and multi-worktree awareness:",
      ),
      terms([
        ["`salidium_check_session`", "Evaluate session verification drift and unverified edits against observed check runs."],
        ["`salidium_get_brief`", "Return a compact structured brief of what changed, what passed, and what still needs attention."],
        ["`salidium_file_impact`", "Inspect exports, direct dependents, related tests, and active peer sessions touching the target files."],
        ["`salidium_repo_coordination`", "List concurrent active sessions and worktrees editing the same repository to catch overlapping edits early."],
      ]),
    ],
  },
  {
    group: "agents",
    slug: "ci-and-automation",
    title: "CI & Automation",
    summary: "Enforce architectural invariants in GitHub Actions with SARIF 2.1.0 and git hooks.",
    blocks: [
      p(
        "Every Salidium architectural rule, structural change review, AST/CFG boundary dataflow check, and minimal affected test selector runs deterministically with zero external API keys, making it safe to run in pull-request CI pipelines and local git hooks.",
      ),
      h("Declaring Architectural Invariants"),
      p(
        "Bootstrap `.salidium/invariants.json` with `salidium invariants init` (or write up to 64 rules by hand). Rules support two severities: `must` (blocks `--fail-on-invariant`) and `should` (advisory warning).",
      ),
      command("salidium invariants init ."),
      command("salidium invariants check . --precise"),
      code(
        "json",
        `{
  "rules": [
    {
      "id": "core-no-ui-import",
      "kind": "layer-boundary",
      "severity": "must",
      "description": "Engine packages must not import web UI or overlay surfaces.",
      "fromPrefix": "packages/engine/",
      "forbiddenTargetPrefixes": ["packages/ui/", "apps/site/"]
    },
    {
      "id": "no-subsystem-cycles",
      "kind": "zero-cycles",
      "severity": "must",
      "description": "Subsystem dependency graph must remain acyclic."
    },
    {
      "id": "api-contract-parity",
      "kind": "contract-parity",
      "severity": "must",
      "description": "Every HTTP/IPC client call must match a declared route.",
      "contractKinds": ["http", "bridge"],
      "requireProviderForUses": true
    },
    {
      "id": "payments-soundness-ceiling",
      "kind": "soundness-ceiling",
      "severity": "must",
      "description": "Keep compiler open sites at zero in billing.",
      "scopePrefix": "payments/",
      "maxOpenSites": 0
    },
    {
      "id": "bounded-fan-in",
      "kind": "coupling-threshold",
      "severity": "should",
      "description": "Flag subsystems exceeding 12 inbound dependents.",
      "maxSubsystemFanIn": 12
    },
    {
      "id": "boundary-tests-present",
      "kind": "boundary-test-required",
      "severity": "should",
      "description": "Public handlers should carry direct regression tests."
    }
  ]
}`,
        ".salidium/invariants.json",
      ),
      note(
        "If `soundness-ceiling` is evaluated without a complete compiler index (`--precise` or `.salidium/index.scip`), Salidium marks the rule `unverified` honestly instead of emitting a false pass.",
      ),
      h("GitHub Actions SARIF 2.1.0 Gate"),
      p(
        "Copy this verified zero-API-key workflow to `.github/workflows/salidium-review.yml` to upload SARIF 2.1.0 findings (`salidium/dataflow/<sinkKind>`, invariants, contract regressions) directly into GitHub Code Scanning and post a Markdown PR summary:",
      ),
      code(
        "yaml",
        `name: Salidium Structural Review

on:
  pull_request:
    branches: [main]

permissions:
  contents: read
  security-events: write

concurrency:
  group: salidium-review-\${{ github.ref }}
  cancel-in-progress: true

jobs:
  structural-review:
    name: ChangeReview, Invariants, and Boundary Dataflow (SARIF)
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository with PR base history
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Set up Node.js 24
        uses: actions/setup-node@v4
        with:
          node-version: "24"

      - name: Run deterministic Salidium review and emit SARIF 2.1.0
        id: salidium
        continue-on-error: true
        run: |
          npx --yes salidium review \\
            --base "\${{ github.event.pull_request.base.sha }}" \\
            --head "\${{ github.event.pull_request.head.sha }}" \\
            --format=sarif \\
            --fail-on-invariant \\
            --fail-on-risk=high > salidium-review.sarif

      - name: Upload SARIF 2.1.0 results to GitHub Code Scanning
        if: always() && hashFiles('salidium-review.sarif') != ''
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: salidium-review.sarif
          category: salidium-structural-review

      - name: Print Markdown PR summary to workflow step summary
        if: always()
        run: |
          npx --yes salidium review \\
            --base "\${{ github.event.pull_request.base.sha }}" \\
            --head "\${{ github.event.pull_request.head.sha }}" \\
            --format=markdown >> "$GITHUB_STEP_SUMMARY"

      - name: Enforce blocking invariant and high-risk gate
        if: steps.salidium.outcome == 'failure'
        run: exit 1`,
        ".github/workflows/salidium-review.yml",
      ),
      h("Local Git & Coding-Agent Guardrail Hooks"),
      p(
        "Install opt-in git hooks (`pre-commit`, `pre-push`) or Claude Code / Codex `PreToolUse` and `PostToolUse` guardrail templates to catch boundary breaks locally before pushing:",
      ),
      command("salidium hook install pre-commit --fail-on-risk=high --dry-run"),
      command("salidium hook install pre-push --fail-on-risk=high"),
      command("salidium hook install claude-code --dry-run"),
      command("salidium hook uninstall all"),
      list(
        "All hook installers refuse symlinks, inspect existing hook scripts safely, and never clobber custom git hooks you already maintain.",
        "Run `salidium verify . --base=HEAD~1 --fail-on-invariant --fail-on-dataflow --run-tests` to pair invariant and dataflow gates with allowlisted `provedTests` execution.",
      ),
    ],
  },
];
