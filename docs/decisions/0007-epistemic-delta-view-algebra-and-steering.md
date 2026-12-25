# ADR 0007: Epistemic delta comprehension, grounded view algebra, and counterfactual steering

- Status: accepted and implemented. [ADR 0008](0008-one-page-for-a-session.md) replaced the views of a
  session that it describes.
- Date: 2026-11-02

## Context

ADR 0006 established the cognitive, perceptual, and editorial architecture for Salidium's multi-modal
session canvas (`salidium.canvas-spec/v1` and `salidium.canvas-brief/v1`). As developers supervise
increasingly autonomous, multi-turn, and multi-subagent runs, three comprehension bottlenecks
remained:

1. **Line-diff blindness to epistemic drift**: Traditional diffs report lines added and removed, but
   what a human supervisor actually needs to know across turns, subagents, or since they last
   inspected the session is **epistemic drift**:
   - Did a subsequent edit invalidate a file that was previously proven by a passing check (`✓ -> ?`)?
   - Did a check run prove a previously unverified edit (`? -> ✓`)?
   - Did a check regress (`regressed`) or did an edit expand blast radius to new unedited callers
     (`blast-expanded`)?
2. **Reading-flow interruption during micro-inspection**: Clicking an inline evidence token in the
   Typographic Brief or a node in the 3-column SVG topology immediately opened the raw JSON/diff
   evidence drawer, forcing a context switch when the reader only wanted to check the 1-hop AST
   import rule, verification receipt, or agent rationale.
3. **Static observation vs. counterfactual course correction**: When a developer spots an
   architectural mistake on the canvas (for example, an edit to a core module exposing unedited
   downstream callers), they want to sketch or specify how the change *should* be structured instead
   (such as reverting a direct edit, decoupling a caller, or routing through an adapter boundary),
   see the simulated impact on the topology and step sequence, and hand a grounded, evidence-backed
   directive back to the agent without violating Salidium's read-only witness contract (ADR 0001 and
   ADR 0005).

---

## Decision

### 1. Epistemic Delta Engine (`computeSessionDelta`)

We introduce a pure, deterministic delta engine in `@salidium/core` (`computeSessionDelta`) backed by
`EpistemicDriftKindSchema` in `@salidium/protocol`:

- **Supported Delta Scopes (`SessionDeltaScope`)**:
  - `since-last-pass`: Compares current state against the sequence number of the latest passing
    full-scope check run.
  - `turn`: Isolates mutations and verification transitions within a specific turn (`turnIndex`).
  - `subagent`: Isolates files modified by a specific delegated subagent (`subagentId`).
  - `since-seq`: Compares current state against the sequence watermark when the user last viewed the
    session (`lastSeenSeq`).
- **Six Epistemic Drift Classifications (`EpistemicDriftKind`)**:
  - `regressed`: File is implicated in a failing or partial check run within the delta scope.
  - `invalidated`: File was verified by a prior passing check run, then modified again at a later
    sequence number without a subsequent passing check (`✓ -> ?`).
  - `blast-expanded`: File modification in the delta window exposes unedited downstream production
    callers in `@salidium/project-map`.
  - `newly-proven`: File was modified and subsequently verified by a passing check run within the
    delta window (`? -> ✓`).
  - `newly-touched`: File was modified within the delta window and awaits verification.
  - `unchanged`: File was not modified within the delta window (visually muted via
    `.is-delta-unchanged` so active drift pops pre-attentively).
- **Verification Granularity (`verificationLevel`)**:
  - Each `FileRow` in `projectSession` distinguishes `'test'` (verified by a test runner after the
    last edit), `'static-check'` (verified only by build/typecheck/lint after the last edit), and
    `'none'` (unverified since the last edit).

### 2. Inline Micro-Inspection Without Losing Reading Flow (`<InlineEvidencePopover>`)

Clicking any `.ev-word` token in the Editorial Typographic Brief or any node in the 3-column SVG
topology or Execution Sequence opens `<InlineEvidencePopover>` in place (`Cmd/Ctrl+Click` or clicking
`Open Raw Diff Record` inside the popover still opens the full raw drawer):

- **Rollup Token Expansion**: Clicking `+N more files` (`file-rollup`) or `+N more unedited callers`
  (`caller-rollup`) lists every constituent file with its diff stats, verification badge, and AST
  import rule. Hovering a rollup token brushes all of its `focusPaths` simultaneously on the topology.
- **1-Hop AST & Verification Receipt**: Shows the exact verification level (`test`, `static-check`,
  or `none`), agent rationale (`reported`), and 1-hop AST dependency rules and line numbers.

### 3. Grounded View Algebra (`parseCanvasViewQuery` & `evaluateCanvasViewQuery`)

Rather than integrating an ungrounded generative whiteboard that can hallucinate boxes or edges,
Salidium provides a deterministic **View Algebra** (`parseCanvasViewQuery` and
`evaluateCanvasViewQuery` in `@salidium/core`), reachable via the `Steer` toolbar button or pressing
`/` anywhere on the canvas:

- Parses natural-language and keyword queries (`"unverified files"`, `"unedited callers"`,
  `"since last pass"`, `"Turn 2"`, `"subagent"`, or file/module path terms) into a structured
  `CanvasViewQuery`.
- Evaluates the query against `SessionView` and `ExecutionLinks`, live-brushing matching edited
  files and downstream callers across the Brief and System Topology, inferring the appropriate
  `SessionDeltaScope`, and suggesting lens transitions when appropriate.

### 4. Counterfactual Architecture Simulation & Steering Briefs (`epistemic: 'planned'`)

To let developers propose architectural course corrections while preserving Salidium's strict
read-only witness boundary:

1. **Strict Epistemic Separation (`epistemic: 'planned'`)**:
   - Every counterfactual directive (`SteeringIntent`) carries `epistemic: 'planned'` and is visually
     distinguished across all canvas lenses using dashed borders (`.is-planned-steer`), explicit
     `planned` provenance badges, and dashed SVG connectors.
   - Observed session history (`observed`), agent claims (`reported`), static analysis (`inferred`),
     and model summaries (`explained`) are never mutated or conflated with `planned` counterfactuals.
2. **Four Counterfactual Directive Primitives (`SteeringActionKind`)**:
   - `revert-edit`: Propose reverting direct edits to a file to eliminate downstream blast-radius
     exposure.
   - `reroute-via`: Propose routing changes through an intermediary adapter or boundary module
     (`viaPath`), with inline `<datalist>` autocomplete from repository files.
   - `decouple-caller`: Propose updating or isolating an unedited downstream caller.
   - `verify-first`: Require full-scope verification covering a specific file before further edits.
3. **Direct Natural-Language Command Entry (`parseSteeringCommand`)**:
   - Typing `"revert daemon.ts"`, `"reroute SessionView.tsx via viewAlgebraAndSteering.ts"`,
     `"decouple App.tsx"`, or `"verify daemon.ts first"` into the `Steer` bar and pressing `Enter`
     immediately materializes the `SteeringIntent`.
4. **Live Multi-Lens Counterfactual Simulation**:
   - **3-Column SVG Topology (`ProjectMapTopologySection.tsx`)**: Blast-radius edges to unedited
     callers protected by a `revert-edit`, `reroute-via`, or `decouple-caller` directive transition
     to dashed `.is-counterfactual-severed` connectors with a midpoint sever marker (`×`).
     `reroute-via` directives draw a dashed `.is-counterfactual-reroute` bypass arc labeled
     `via <adapter>`, and protected downstream caller cards transition to `.is-steer-protected`
     (`PROTECTED` / `Decoupled (planned)`).
   - **Execution Sequence Swimlane (`ExecutionSequenceLens.tsx`)**: Appends a dashed
     `Step N+1 · Planned` counterfactual swimlane (`1. Revert & Isolate` -> `2. Reroute Boundary` ->
     `3. Verification Gate`) so the developer can inspect the proposed next turn as a sequence.
5. **Compiled Markdown Steering Brief (`compileSteeringBrief`)**:
   - Compiles observed telemetry, active delta drift, simulated blast-radius reduction, and
     counterfactual directives into a structured 3-section Markdown brief (`1. What the record shows`,
     `2. What to do next (proposed, not done)`, `3. Before the turn ends`) for one-click
     copying or CLI/HTTP consumption. People read it in a terminal too, so it is in plain words.

### 5. Modular Canvas CSS Architecture & HTTP/CLI Parity

- **Modular Stylesheets (`packages/ui/src/styles/canvas/`)**:
  - `canvas.css` is a clean `@import` manifest backed by 4 domain modules (`shell.css`,
    `narrative.css`, `topology.css`, `brief.css`) with centralized `--canvas-*` surface tokens on
    `.canvas-shell`.
- **Daemon HTTP & CLI Parity**:
  - `GET /api/sessions/:id/brief` (supporting `?delta=...`, `?query=...`, and `?steer=...`) and
    `salidium show [session] --brief --delta=... --query=... --steer=... [--json]` expose the exact
    same `CanvasBriefSpec`, `SessionDeltaSummary`, `CanvasViewAlgebraResult`, and
    `CompiledSteeringBrief` to terminal workflows and adjacent ecosystem tools.
    In the terminal, `--brief` without `--json` prints the last request and the last answer whole in
    place of the prose moves of `CanvasBriefSpec`, as the page does.
