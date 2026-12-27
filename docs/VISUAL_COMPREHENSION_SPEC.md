# Track 2: Visual, Cognitive & Interaction Architecture Specification

Status: Superseded historical design specification (Wave 4). For the shipped Explorer implementation, note these current names and bindings:
- **Diagnostic families (7):** `extension-point`, `unmatched-contract`, `soundness-hotspot`, `complexity-churn-hub`, `boundary-test-gap`, `unreferenced-export`, `boundary-dataflow` (replacing the earlier 6-family names below).
- **Drawer tabs (4):** `Local edits`, `Repo health`, `History`, and `Compare` (there is no `Tour` tab; the guided tour lives as a dock in `UnderstandPanel`).
- **Keyboard shortcuts:** `1` closes the drawer, `2` toggles the `changes` map lens, and `3` toggles the `health` map lens. There is no `0` handler, and `ArrowLeft`/`ArrowRight` move node focus across columns in the canvas rather than switching tabs.

Applies to: `salidium` interactive web explorer (`#/explore`), structural `ChangeReview`, `RepoDiagnostics`, `ComparisonView`, `GuidedTourView`, and future desktop/IDE surfaces.

---

## 0. Core Architectural Thesis

Traditional code visualization tools fail along two opposite failure modes:
1. **Unbounded force-directed graphs (200+ boxes and arrows):** Visually illegible, unstable across commits, devoid of compiler soundness semantics, and disconnected from the actual code slices an engineer needs to inspect or change.
2. **Static Markdown or Mermaid wikis:** Disconnected from the AST and compiler type-checker, instantly stale after one working-tree edit, and prone to unsupported claims without verifiable `Loc` anchors.

Salidium takes a third approach: **deterministic, depth-synchronized structural comprehension**. Every visual element in the explorer is projected directly from verified engine structures (`UnderstandingGraph`, `ChangeReview`, `RepoDiagnostics`, `InvariantRegistry`, `ComparisonView`, `GuidedTourView`, and `context.pack`), bounded by `CANVAS_VIEW_LIMITS`, annotated with explicit compiler soundness truth (`complete: true | false`, `open` site counts), and anchored 1:1 to exact `{ path, startLine, endLine, sourceId?, commit? }` ranges.

### Design Invariants
- **Bounded cognitive load per viewport:** Never render an unbounded hairball graph. Use layered columns, ordered vertical stacks, and explicit expansion controls capped by `CANVAS_VIEW_LIMITS`.
- **Evidence-first typography:** Monospace (`--font-mono`, `font-variant-numeric: tabular-nums`) is reserved exclusively for verifiable evidence tokens: file paths, line ranges, symbol identities, commit hashes, invariant rule IDs, counts, and soundness metrics. Prose uses `--font-sans` capped at `--measure: 68ch`.
- **1:1 dual-label binding is mandatory:** Any domain or analogy label projected by `ComprehensionLens` (`displayLabel`) MUST remain strictly bound to its canonical verified `engineeringIdentity` and clickable `Loc` on inspection, hover, focus, and drill-down. No lens may invent nodes, hide paths, or suppress compiler uncertainty.
- **Soundness honesty is non-negotiable:** Compiler completeness (`backend: 'compiler', complete: true, open: 0`), partial compiler resolution (`complete: false, open > 0`), and syntax-only indexing (`backend: 'syntax', complete: false`) must be visually distinct in both color and text label (never color alone).
- **Zero raw HTML rendering from repository data:** Every repository identifier, file path, symbol name, README heading, commit subject, or diagnostic string is untrusted input rendered exclusively via React text nodes (never `dangerouslySetInnerHTML`, never raw `innerHTML`, never unvalidated `href` schemes).

---

## 1. Synchronized Depth 0..3 Progressive Disclosure

The Understand workspace exposes four strictly synchronized depth levels. Moving deeper narrows scope while keeping the parent context visible in a compact breadcrumb and synchronized depth rail so the reader never loses spatial orientation.

### Depth Model & Density Budgets

| Depth | Engine Source | Primary Unit | Density Cap (`CANVAS_VIEW_LIMITS`) | Interaction Budget |
| :--- | :--- | :--- | :--- | :--- |
| **Depth 0** | `graphOverview(depth: 0)` | Concept / Architectural Role Groups (e.g., Ingress, Core Engine, Storage, Boundaries, Tests) | 1..12 role groups, 2..120 total indexed nodes (4..8 concept clusters visible by default) | Initial load `< 50 ms`; switch lens `< 5 ms` |
| **Depth 1** | `graphOverview(depth: 1)` + `graphExpand(nodeId)` | Subsystems, Public Contracts, HTTP/RPC/CLI Boundaries, and Verified Cross-Subsystem Edges | Up to 12 layers, <= 24 nodes per layer, <= 200 edges (`CANVAS_VIEW_LIMITS`); initial focus shows <= 16 subsystems + top 8 contracts | Click-to-expand `< 15 ms` p95 (local loopback API + DOM render) |
| **Depth 2** | `graphTrace(target)` + `graphImpact(target)` | Branch-Aware Execution Trace, Polyglot Trait/Protocol/Interface Implementations, and Transitive Shortest Impact Paths | `chainMax: 32` hops, `edges: 64`, `stepsMax: 12` (`CANVAS_VIEW_LIMITS`); default trace caps at 6..12 hops with explicit "truncated" badge if exceeded | Trace expansion `< 15 ms` p95 |
| **Depth 3** | `contextPack(...)` | Deduplicated Surgical Code Slices with Line Numbers, Symbol Highlights, and Multi-Turn `alreadyShown` Subtraction | Exact token budget (`budgetTokens`, default 1,200..2,400); 0 repeated lines across sequential pack calls | Slice fetch & render `< 20 ms` p95 |

### Exact Interaction Choreography (Depth 0 -> 1 -> 2 -> 3)

1. **Depth 0 (Concept & Role Overview):**
   - Renders a compact grid of role cards grouped by architectural role (`entry`, `orchestration`, `domain`, `storage`, `boundary`, `test`, `config`) plus top-level repository provenance (`opaque repoId`, `commit`, `TrustZone`, `readOnly` indicator, compiler completeness summary).
   - Each card displays:
     - Projected `displayLabel` (when `ComprehensionLens` is active) paired inline with muted monospace `engineeringIdentity` when they differ.
     - Verified counts (`subsystems`, `files`, `contracts`, `entry points`) in `tabular-nums`.
     - Explicit clickable `Loc` anchor for the representative file.
   - **Action:** Clicking or pressing `Enter` on a Depth-0 group smoothly transitions focus to **Depth 1**, pre-filtering or highlighting its constituent subsystems while keeping the Depth-0 group pinned in the breadcrumb trail.

2. **Depth 1 (Bounded Subsystem & Contract Map):**
   - Uses a deterministic layered two-column workspace (never a jittery physics simulation):
     - **Left/Primary Column (Subsystem Layers & Contracts):** Ordered architectural bands (Ingress -> Core/Services -> Persistence/Adapters -> Boundaries/Tests). Each subsystem card shows:
       - `displayLabel` + verified `engineeringIdentity` (path prefix / module name).
       - Inbound/outbound coupling counts (`in: N`, `out: M`), contract count, and polyglot implementation badges (`Rust trait`, `Python Protocol`, `Go interface`, `TS interface`) where present.
       - A compact inline dependency bar listing direct verified upstream/downstream subsystem chips (clicking any chip moves focus directly to that subsystem).
     - **Right/Inspector Column (Live Expansion & Dual-Label Inspector):** Immediately updates on `graphExpand(nodeId)` without leaving the screen. Displays:
       - Mandatory **1:1 Dual-Label Binding Card**: shows `Lens Label` (`displayLabel`), `Verified Identity` (`engineeringIdentity`, immutable canonical symbol/path), `Lens Context` (`audience`, optional `referenceTech` / `referenceRepo`), and exact `Loc` links (`path:startLine-endLine`).
       - Exported symbols and contract definitions inside the subsystem, each with a `Trace (Depth 2)` action and a `Code Slice (Depth 3)` action.
       - Direct transitive blast-radius preview button (`Impact Paths`) calling `graphImpact`.

3. **Depth 2 (Branch-Aware Execution Trace & Transitive Impact Paths):**
   - Triggered by clicking any symbol, contract, or entrypoint from Depth 1 (or via search / keyboard `2`).
   - Renders an ordered vertical step-by-step execution ladder rather than crossing arrows:
     - Each hop row shows step index (`01`, `02`, ...), edge kind (`calls`, `implements`, `routes-to`, `imports`, `contract-bound`), symbol identity + lens label, exact `Loc`, and an **explicit per-hop Soundness Badge**:
       - `Compiler complete` (`--ok` indicator + text): `backend === 'compiler' && complete === true && open === 0`.
       - `Partial (open: N)` (`--warn` indicator + text): `backend === 'compiler' && (!complete || open > 0)`.
       - `Syntax-only` (`--text-secondary` neutral indicator + text): `backend === 'syntax'`, explicitly communicating that dynamic dispatch or cross-file type resolution is unproved.
     - Conditional branches and polyglot implementations (e.g., multiple Rust `impl Trait for Type`, Python `Protocol` classes, or Go structural interface implementors) render as indented branch lanes with explicit branch labels so control flow remains top-to-bottom scannable.
     - A toggle switches between **Forward Execution Trace** (`graphTrace`) and **Reverse/Forward Transitive Impact Paths** (`graphImpact`) showing deterministic shortest paths to affected entrypoints and subsystems.

4. **Depth 3 (Surgical Code Slices via `context.pack`):**
   - Docked side-by-side on wide viewports (`>= 1100px`) or cleanly stacked below on narrow viewports (`< 1100px`).
   - Displays exact line-numbered source slices returned by `contextPack` for the selected node, trace hop, diagnostic item, or change-review impact.
   - Displays a compact token telemetry header: `slices`, `lines`, `estimatedTokens / budgetTokens`, and `dedupedLines`.
   - Includes a `Pack More Context` control that passes the currently rendered `alreadyShown` ranges back to `contextPack` so zero lines are ever repeated across follow-up reads, plus a `Copy Packed Context` button for direct handoff into coding agents or reviews.

### Mandatory 1:1 Dual-Label Binding Rules (`ComprehensionLens`)
`ComprehensionLens` is strictly stateless and optional (`audience: 'engineer' | 'architect' | 'onboarding' | 'reviewer' | 'executive'`, optional `referenceTech` such as `django`, `rails`, `spring`, `react`, or `referenceRepo`).
- Whenever `displayLabel !== engineeringIdentity`, the UI MUST display `engineeringIdentity` directly alongside or immediately beneath `displayLabel` in monospace, and reveal the full provenance card (`displayLabel`, `engineeringIdentity`, `Loc`, `evidenceRefs`) on hover, keyboard focus, or selection.
- Users can toggle **Plain Engineering Labels** (`plain: true`) in one click or shortcut (`l`) to strip all analogy phrasing instantly without re-indexing.
- No lens selector may persist state into the underlying graph or mutate `engineeringIdentity`.

---

## 2. Structural Change Review Choreography

Raw unified git diffs hide architectural risk inside alphabetical file lists. Salidium's `ChangeReview` view flips the review order: **structural risk and contract impact appear first; raw file hunks are secondary and collapsed by default until inspected.**

### Visual Hierarchy (Top to Bottom)

1. **Risk & Verdict Strip (Above the Fold):**
   - Overall risk badge (`low`, `medium`, `high`, `critical`) with deterministic numeric score and commit/working-tree status (`dirty` vs `clean`, changed files count, changed declarations count).
   - **One-Click Primary Action:** `Export Constraints` button (calls `exportConstraints`, copies structured JSON or deterministic prompt constraint bullets to clipboard, and opens a preview drawer with inline verification status) plus `Pack Review Context` (opens Depth-3 `context.pack` prioritized by invariant violations, contract diffs, and affected entrypoints).

2. **Invariant Violations & Longitudinal Drift Band (Priority 1):**
   - Automatically verifies `.salidium/invariants.json` (plus extracted baseline constraints if configured).
   - Displays each failing invariant rule (`layer-boundary`, `zero-cycles`, `contract-parity`, `soundness-ceiling`, `coupling-threshold`, `boundary-test-required`) with severity (`error` | `warn`), rule ID, exact violating `Loc[]`, and concise remediation evidence.
   - When longitudinal drift history exists in `ArchitectureDriftStore`, displays compact delta chips (`coupling delta`, `soundness delta`, `contract churn`, `cycle delta`) with strict `TrustZone` scope disclosure.

3. **Compiler Soundness Regression Cards (Priority 2):**
   - Explicitly flags any changed declaration where compiler resolution degraded (`complete: true -> false`, or `open` sites increased), preventing silent loss of static guarantees during refactors.

4. **Contract Boundary Diff Table (Priority 3):**
   - Tabular diff of exported APIs, HTTP/RPC routes, CLI commands, and interface/trait/protocol signatures:
     - Columns: `Contract`, `Change` (`added` | `removed` | `signature-changed` | `modified`), `Before / After Identity`, `Soundness`, `Location`.
     - Clicking any row opens its Depth-3 surgical slice and highlights downstream callers.

5. **Transitive Blast Radius & Shortest Impact Paths (Priority 4):**
   - Displays bounded multi-hop reverse and forward impact metrics (`direct callers`, `transitive impacted nodes`, `affected subsystems`, `affected entrypoints`, `max hop depth`, `truncated`).
   - Renders each affected entrypoint with its **deterministic shortest impact path** (`changed symbol -> intermediate caller -> entrypoint`) annotated with per-hop compiler soundness badges (`complete` vs `open > 0`).
   - Surfaces **High-Fan-In Impacts** (hot hubs touched by the diff) and **Boundary Test Gaps** (changed public contracts or entrypoints lacking corresponding test coverage in the diff or test suite), each linked to exact `Loc` evidence.

6. **Changed Files & Raw Hunks (Priority 5, Progressive Disclosure):**
   - Placed below structural intelligence in expandable `<details>` / accordion rows so engineers jump straight from a verified structural finding (e.g., an invariant violation or broken contract) to the exact lines responsible, rather than reading 600 lines of unrelated hunks first.

---

## 3. Diagnostics, Cross-Repo Comparison, and Guided OSS Tours

All three views share the Explorer's repo provenance header, keyboard focus model, Depth-3 `context.pack` drawer, and `CANVAS_VIEW_LIMITS` density boundaries.

### 3.1 `RepoDiagnostics` Triage Panel (6 Verified Families)
- Filter bar with category pills and live counts:
  1. `coupling-hub` (high fan-in / fan-out structural hubs enriched with transitive blast radius)
  2. `circular-dependency` (verified strongly connected module cycles with exact cycle path)
  3. `soundness-gap` (dynamic escapes, open compiler call sites, partial build regions)
  4. `extension-point` (interfaces, Rust traits, Python Protocols/ABCs, Go interfaces with verified implementation counts and `Loc[]`)
  5. `untested-boundary` (public contracts and entrypoints without verified boundary tests)
  6. `unreferenced-export` (**Soundness-Honest Dead-Code Analysis**)
- **Mandatory Soundness Honesty UI for `unreferenced-export`:**
  - Items are visibly partitioned into two distinct buckets that can never be conflated:
    - **`Proved Unused`** (`--warn` / explicit badge): ONLY shown when `PreciseIndex` reported `buildComplete === true`, `complete === true`, `open === 0`, zero references/renders/implementations, zero `LinkIndexes` cross-service consumers, and non-public package entrypoint.
    - **`Unproved (Not Flagged Dead)`** (neutral muted badge + explicit reason list such as `syntax-only index`, `open compiler sites > 0`, `partial build`, or `public package export`): shown transparently on demand or in summary count so engineers understand why the engine withheld a dead-code claim.
- Clicking any diagnostic finding immediately loads its surgical code slice in the Depth-3 `context.pack` inspector without losing triage scroll position.

### 3.2 Cross-Repo `ComparisonView`
- Enforces `CANVAS_VIEW_LIMITS` (`comparisonEntriesMax: 24`, `comparisonSummary: 400`, `comparisonTradeoff: 400`).
- **Fail-Closed `TrustZone` & `ndaLock` Provenance Bar:**
  - Every repo card and comparison header displays explicit provenance chips:
    - `TrustZone` badge: `workspace`, `oss-reference`, `personal`, or `client:<id>`.
    - `NDA Lock` indicator when `ndaLock: true` (refuses cross-zone recall and shows an explicit deterministic access-control message rather than partial or blurred data).
    - `Read-Only` badge whenever a reference repo is hydrated ephemerally (`role: 'reference'`).
  - Default recall scope is strictly workspace + `oss-reference`. Enabling `personal` or matching `client:<id>` requires an explicit user opt-in toggle and never crosses between distinct `client:*` namespaces.
- **Side-by-Side Structured Entries:**
  - Each comparison row aligns `Topic`, `Active Repository` (summary + verified `Loc`), `Reference Repository` (summary + verified `Loc`), and `Structural Tradeoff`.
  - Clicking either `Loc` opens a read-only Depth-3 code slice clearly badged with its `sourceId`, `commit`, and `TrustZone`.

### 3.3 Commit-Pinned `GuidedTourView` (Sandboxed Remote OSS & Local Repos)
- Enforces `CANVAS_VIEW_LIMITS` (`tourStepsMax: 24`, `tourEvidenceMax: 8`).
- **Provenance Header:** Displays repository title, pinned 40-char commit hash (short 8-char display + full copyable SHA), `TrustZone` (`oss-reference`), and an explicit `Read-Only Snapshot` badge confirming sandboxed ingestion (no working-tree writes, no git hooks, no code execution).
- **Interactive Tour Choreography:**
  - Left rail: ordered numbered step list (`01`..`N`) with architectural role tags (`entry`, `core`, `boundary`, `storage`) and completion indicator.
  - Main stage: active step title, grounded engineering summary, clickable `loc` + `evidenceRefs[]`, `Previous` / `Next` keyboard-accessible controls (`ArrowLeft`/`ArrowRight` or `k`/`j`), and live synchronized Depth-3 source slice for the active step.
  - Curated OSS selector lets users inspect pre-vetted reference repositories or enter an HTTPS repository URL validated by `RemoteSnapshotProvider` (SSRF, zip-bomb, symlink, and `protocol.allow=never` guarded).

### 3.4 Keyboard-First Navigation Contract
Every explorer surface operates completely without a mouse:
- `Tab` / `Shift+Tab`: Standard sequential focus across controls, tabs, cards, and evidence buttons with visible `2px solid var(--accent)` focus outlines (`outline-offset: 2px`).
- `ArrowLeft` / `ArrowRight` (within ARIA `tablist`): Switch between `Understand`, `Change Review`, `Diagnostics`, `Compare`, and `Tour` tabs (`Home`/`End` jump to first/last tab).
- `0`, `1`, `2`, `3` (when focus is not inside an `<input>`, `<textarea>`, or `<select>`): Jump directly to Depth 0, 1, 2, or 3 within the Understand view.
- `j` / `k` or `ArrowDown` / `ArrowUp`: Step through subsystems, trace hops, diagnostic findings, or tour steps when a list container has focus.
- `Enter` / `Space`: Expand selected node, trace symbol, or open surgical code slice.
- `Escape`: Close open constraint export drawer / inspector overlay and restore focus to the invoking trigger.
- `/`: Focus the active filter or symbol search input.

---

## 4. Accessibility & Visual Craft Standards

### 4.1 Visual System Alignment (`@salidium/ui` + `salidium-live/app`)
The interactive explorer inherits Salidium's existing near-achromatic palette and design tokens rather than introducing a conflicting theme:
- **Surfaces & Borders (`theme.css`):**
  - Light: `--bg: #ffffff`, `--bg-subtle: #f7f7f5`, `--bg-muted: #eae9e6`, `--border: #e3e2e0`, `--border-strong: #d0cec9`, `--text: #37352f`, `--text-secondary: #5f5e5b`, `--text-tertiary: #66655f`.
  - Dark: `--bg: #191919`, `--bg-subtle: #202020`, `--bg-muted: #2c2c2c`, `--border: #2f2f2f`, `--border-strong: #3d3d3d`, `--text: #ededec`, `--text-secondary: #b4b4b2`, `--text-tertiary: #9a9a9a`.
- **Single Interaction Accent & Status Scale (`scale.css`):**
  - Interactive focus/selection: `--accent` (`#3b5bdb` light / `#8fa6ff` dark) with `--accent-fg` (`#ffffff` light / `#191919` dark).
  - Status indicators ONLY at badge/indicator scale (never loud full-card saturated backgrounds): `--ok` (`#147638` / `#5fcf88`), `--warn` (`#8a5a12` / `#e0a83c`), `--danger` (`#c0392b` / `#f0736a`).
- **Geometry, Spacing & Motion:**
  - Strict 4px spacing grid (`--space-1`..`--space-8`).
  - Unified squircle corners (`--radius-xs: 4px`, `--radius-sm: 6px`, `--radius-md: 10px`, `corner-shape: squircle` where supported).
  - One-shot motion only: `--ease: cubic-bezier(0.2, 0, 0, 1)`, `--motion-fast: 120ms`, `--motion-base: 180ms`, honoring `@media (prefers-reduced-motion: reduce)` with zero residual animations.

### 4.2 WCAG 2.1 AA Accessibility Requirements
1. **Color Contrast:**
   - Normal body text (`<= 14px`) and monospace code/evidence tokens: minimum `4.5:1` contrast ratio in both light and dark modes (verified: `#37352f` on `#ffffff` = `12.1:1`; `#5f5e5b` on `#f7f7f5` = `6.1:1`; `#66655f` on `#ffffff` = `5.8:1`; `#ededec` on `#191919` = `15.4:1`; `#b4b4b2` on `#202020` = `8.1:1`; `#147638` on `#ffffff` = `5.6:1`; `#8a5a12` on `#ffffff` = `5.8:1`; `#c0392b` on `#ffffff` = `5.5:1`).
   - Interactive borders, badges, focus rings, and iconography: minimum `3.0:1` contrast ratio.
   - Status and soundness are NEVER communicated by color alone; every badge pairs an explicit text label (`Compiler complete`, `Partial (open: 2)`, `Syntax-only`, `Proved unused`, `Unproved`, `NDA locked`) with semantic color.
2. **Landmarks, Semantics & ARIA:**
   - Single `<main>` landmark, explicit `<nav aria-label="Primary navigation">`, properly ordered heading levels (`<h1>` -> `<h2>` -> `<h3>`, zero skipped heading levels).
   - Explorer mode switcher implements the WAI-ARIA Tabs pattern (`role="tablist"`, `role="tab"`, `aria-selected`, `aria-controls`, `role="tabpanel"`, `aria-labelledby`).
   - Dynamic status updates (depth expansion, constraint export copied confirmation, error/NDA block banners) announce via polite `role="status"` / `aria-live="polite"` or assertive `role="alert"` regions.
   - Every icon-only control has a concrete `aria-label`; every `<select>` and `<input>` has a programmatic `<label>` or `aria-label`.
3. **Responsive Layout:**
   - Verified cleanly with zero horizontal overflow at desktop (`1280x800`) and narrow tablet/split-pane (`768x900`).
4. **Automated Verification Target:**
   - `@axe-core/playwright` audit against the live Explorer across all tabs (`Understand`, `Change Review`, `Diagnostics`, `Compare`, `Tour`) in BOTH light and dark themes MUST pass with **0 critical, 0 serious, 0 moderate, and 0 minor violations**.

### 4.3 Plain Professional Engineering Terminology
UI labels, tooltips, badges, and empty states use direct, falsifiable engineering terms:
- Use: `Verified`, `Compiler complete`, `Partial (open: N)`, `Syntax-only`, `Proved unused`, `Unproved`, `Transitive blast radius`, `Shortest impact path`, `Invariant violation`, `Contract diff`, `Read-only snapshot`, `Trust zone`, `NDA lock`.
- Never use: vague hype words, invented marketing metaphors, emojis, or decorative punctuation (em dashes / en dashes).
