import { command, h, list, media, note, p, steps, table, terms, type RawPage } from "../types";

export const LIVE_PAGES: RawPage[] = [
  {
    group: "live",
    slug: "live-overlay",
    title: "macOS Overlay",
    summary: "Floating macOS overlay for live calls with sub-30 ms previews and screen-share hiding.",
    blocks: [
      p(
        "**Salidium Live** is a native macOS desktop overlay built for live engineering calls, architecture reviews, technical demos, and incident triage. Powered by the same local comprehension engine as Salidium Core, it answers questions across one or many attached repositories directly over your screen without pulling you out of the conversation.",
      ),
      media({
        src: "/live-hud-static.png",
        alt: "Salidium Live native macOS Smoked Liquid Glass floating overlay with companion orb, Follow up capsule, plain answer, converging Checkout and RetryWorker to OrderKey and Stripe diagram, and syntax-highlighted createCharge source code.",
        width: 1040,
        height: 780,
        frame: "studio",
        caption: "Salidium Live Smoked Liquid Glass sheet showing a verified converging call chain alongside syntax-highlighted source code.",
      }),
      h("Smoked Liquid Glass and Screen-Share Safety"),
      p(
        "Salidium Live renders as a floating Smoked Liquid Glass sheet backed by native macOS `NSGlassEffectView`, anchored by a companion orb and single-row follow-up capsule. Summon or hide it from any app with `Option+Shift+Space`.",
      ),
      list(
        "Excluded from macOS screen capture and screen sharing by default (`NSWindowSharingType::None`) with a verified capture-state check.",
        "If screen-share protection is turned off or fails verification, the overlay displays an unmistakable coral safety rim so private notes are never shared accidentally.",
        "Filler-free surface: only the prompt controls, the concise answer, and the synchronized diagram or line-numbered source well appear on screen.",
      ),
      h("Sub-30 ms Previews Before Model Turns"),
      p(
        "Waiting several seconds in silence on a live call breaks conversational rhythm. The moment you submit a spoken or typed question, Salidium Live runs an in-process deterministic local pass over your warm indexes before the model streams its reply:",
      ),
      table(
        ["Stage", "What Appears", "Latency", "Backed By"],
        [
          [
            "Deterministic Preview",
            "Exact file locations, call-chain topology, caller counts, and matched declarations",
            "Sub-30 ms (in-process local engine)",
            "Redacted local snapshots, symbol/link indexes, and live working-tree overlay",
          ],
          [
            "Verified Answer Turn",
            "Concise natural-language answer, syntax-highlighted code proof, and checked visual diagram",
            "Multi-second model turn",
            "Your configured model provider (API key stored in macOS Keychain), verified against local snapshot evidence",
          ],
        ],
      ),
      p(
        "Every diagram node (`ChainTopology`, `ValueView`, `CallersView`, `ArchitectureMap`, `ComparisonView`, `GuidedTourView`) stays clickable to inspect exact syntax-highlighted lines, jump straight to your editor (`Open`), or trigger focused follow-ups (`Explain`, `Depends on`, `Impact`).",
      ),
      h("Multi-Repo Rooms, Speech, and Audience Rephrasing"),
      terms([
        [
          "Multi-Repo Workspaces & Rooms",
          "Attach multiple local repositories (for example, web app, API server, and background worker) into one workspace room. Cross-service link extractors trace HTTP, Tauri IPC, gRPC, SSE/WS, package exports, and env-key names automatically.",
        ],
        [
          "Native Speech Dictation",
          "Dictate questions hands-free during a call via the microphone control, with immediate mood feedback on the companion orb.",
        ],
        [
          "Mid-Call Audience Rephrasing",
          "Restate a completed, verified answer for a different audience (`Engineers`, `Product`, `Executives`, `Sales`, `Support`, `Customers`, `Security`, `New Hires`, `Investors`, or a custom 280-character description) without re-scanning code or weakening evidence citations.",
        ],
        [
          "Keychain & Loopback Security",
          "Provider API keys live exclusively in macOS Keychain. The local overlay service binds strictly to `127.0.0.1:47801` with per-launch bearer tokens and HMAC proof-of-identity health handshakes.",
        ],
      ]),
    ],
  },
  {
    group: "live",
    slug: "portfolio-and-tours",
    title: "Portfolio Recall & Guided Tours",
    summary: "Recall past repositories safely with TrustZones and explore open-source guided tours.",
    blocks: [
      p(
        "Engineers solve recurring architectural problems across dozens of projects, yet recalling a past implementation or comparing against a reference open-source repository normally risks stale memory or cross-client NDA leaks. Salidium solves both with an opt-in two-tier catalog, SQL-enforced TrustZones, and sandboxed read-only OSS snapshots.",
      ),
      h("Two-Tier Portfolio Catalog"),
      table(
        ["Tier", "Scope", "Lifecycle & Cost", "Stored Data"],
        [
          [
            "**Tier 1: Hot Active Room**",
            "1 to 6 active repositories",
            "Full redacted snapshots, working-tree overlay, FSEvents watcher, resident compiler pool",
            "Sub-30 ms previews, live edits, full call graphs, and deduplicated context packs",
          ],
          [
            "**Tier 2: Opt-In Portfolio Catalog**",
            "50 to 1,000+ repos under explicitly granted folders",
            "Single private WAL SQLite `catalog.db` (`0600`), zero background file watchers, ~1 to 3 ms warm rescan",
            "Opaque 16-hex `catalogId`, git recency (`HEAD`, branch, commit timestamp), language counts, manifest tags (`tauri`, `sqlite`, `react`, `axum`, `fastapi`, `mcp`), depth-2 modules, and redacted README headings (<= 4 KiB)",
          ],
        ],
      ),
      p(
        "Salidium never silently scans your disk. Every Tier-2 folder root must be added explicitly with a declared `TrustZone` (`personal`, `oss-reference`, or `client:<opaque-id>`). Raw host filesystem paths are scrubbed from every API, CLI JSON, and MCP response.",
      ),
      h("End-to-End Portfolio Recall & Comparison Workflow"),
      steps([
        {
          title: "Register an Opt-In Folder Root With a TrustZone",
          body: "Scan a folder of local repositories into `catalog.db`. Warm rescans skip unchanged git repos in ~1 to 3 ms per repo with zero background watchers.",
          command: "salidium catalog add ~/dev/oss --trust-zone=oss-reference --label=oss",
          code: {
            lang: "text",
            title: "Output",
            code: `Registered catalog root root_7c41a902 (zone=oss-reference)
discovered=18  scanned=18  reused=0  (34.2 ms)`,
          },
        },
        {
          title: "Recall Matching Repositories and Obtain Opaque Catalog IDs",
          body: "Search by architectural keywords, capabilities, or module names (or run `salidium catalog repos` to list by recency). SQL filters `WHERE trust_zone IN (...)` before scoring or ranking.",
          command: "salidium catalog recall \"idempotent stripe retries\"",
          code: {
            lang: "text",
            title: "Output",
            code: `Catalog Recall (2 matches, zone=oss-reference, 0.42 ms):
  4a9f0c21b8e31d04  stripe-billing-ref  score=8.64  tags=stripe,sqlite
  9d12e8b031f4c7a2  queue-worker-kit    score=5.12  tags=worker,retry`,
          },
        },
        {
          title: "Run a Dual-Snapshot Verified Cross-Repo Comparison",
          body: "Pass the opaque `catalogId` from Step 2 to `salidium compare`. Salidium hydrates the reference repo ephemerally as `role: 'reference'` in a dedicated pool slot (zero Tier-1 eviction), verifies every citation against both snapshots, and drops the mount when done.",
          command: "salidium compare 4a9f0c21b8e31d04 . --topic=\"checkout retry idempotency\"",
          code: {
            lang: "text",
            title: "Output",
            code: `Comparison: checkout vs stripe-billing-ref [reference, read-only]

Topic: Idempotency Key Generation
  Active:    Deterministic order:<id>:v1 (payments/chargeService.ts:42-48)
  Reference: Persisted UUID ledger key (src/charges/ledger.ts:31-58)
  Tradeoff:  Deterministic keys skip a DB roundtrip; persisted keys
             survive payload schema changes.`,
          },
        },
        {
          title: "Verify Fail-Closed NDA Lock Isolation",
          body: "During client engagements or audits, passing `--nda-lock` (or enabling NDA Lock in a Salidium Live room) disables Tier-2 recall completely and fails closed before touching disk or ranking candidates.",
          command: "salidium compare 4a9f0c21b8e31d04 . --nda-lock",
          code: {
            lang: "text",
            title: "Fail-Closed Refusal (exit code 1)",
            code: "Reference repository 4a9f0c21b8e31d04 is not accessible under the active TrustZone policy.",
          },
        },
      ]),
      note(
        "By default, `client:A` rooms and CLI comparisons allow only `client:A` and `oss-reference`. Recalling from `personal` requires an explicit `--allow-personal` flag (or per-workspace opt-in in Salidium Live), and cross-client recall (`client:A` <-> `client:B`) is always refused at the SQL layer. Standard live-call `/ask` turns never inject Tier-2 repos silently.",
      ),
      h("Curated Read-Only OSS Reference Catalog"),
      p(
        "Explore commit-pinned **Guided Tours** over six curated reference architectures or any local repository using `salidium tour` (or the Explorer's **Tour** tab):",
      ),
      command("salidium tour --list-curated"),
      command("salidium tour --curated=oss-hono --max-steps=8"),
      table(
        ["Curated ID", "Repository", "Language", "Domain"],
        [
          ["`oss-hono`", "`honojs/hono`", "TypeScript", "Compact Web Standard HTTP router and middleware framework"],
          ["`oss-zod`", "`colinhacks/zod`", "TypeScript", "Schema declaration and runtime validation with static inference"],
          ["`oss-axum`", "`tokio-rs/axum`", "Rust", "Modular Rust web framework layered over Tower and Hyper"],
          ["`oss-fastapi`", "`fastapi/fastapi`", "Python", "Python API framework built on Starlette and Pydantic"],
          ["`oss-chi`", "`go-chi/chi`", "Go", "Composable Go HTTP router over standard `net/http`"],
          ["`oss-vitest`", "`vitest-dev/vitest`", "TypeScript", "Vite-native test runner with worker-pool isolation"],
        ],
      ),
      h("Sandboxed Remote Snapshot Caps and Security"),
      p(
        "Passing `--url=<public-https-repo-url>` (with `--mode=tarball` or `--mode=git` and optional `--ref=<tag-or-branch>`) ingests a public repository directly into Salidium's redacted read-only snapshot format tagged `trustZone: 'oss-reference'` and `readOnly: true`.",
      ),
      table(
        ["Control", "Enforced Limit / Rule"],
        [
          ["Allowed Hosts", "`github.com`, `codeload.github.com`, `api.github.com`, `gitlab.com`, `codeberg.org`, `bitbucket.org`, `git.sr.ht`"],
          ["SSRF & Redirect Defense", "Rejects private, loopback, link-local, and cloud-metadata IPs; caps redirects at `3`; enforces `20 s` timeout"],
          ["Archive & Blob Caps", "`25 MB` max compressed, `64 MB` max decompressed (zip-bomb guard), `20,000` max entries, `1 MB` max blob, `50 MB` total kept"],
          ["Zero Code Execution", "Pure streaming USTAR/PAX tar parser or temporary bare fetch with `core.hooksPath=/dev/null` and `protocol.allow=never`; zero working-tree checkout, symlinks, devices, or git hooks"],
        ],
      ),
    ],
  },
];
