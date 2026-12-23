/**
 * The icon set. Inline SVG on a 16-unit grid, stroked with `currentColor` so an icon takes the
 * colour of whatever control holds it, and sized once by `.ico` in `primitives.css` so no caller
 * picks its own dimensions.
 *
 * Drawn rather than typed: the app loads no webfonts, and the glyphs that would stand in for these
 * (◐ ☾ ⟨) render at wildly different weights and baselines across the system stack, which is what
 * made the old toolbar look like a row of unrelated marks.
 */

export type IconName =
  | 'commit'
  | 'terminal'
  | 'delegate'
  | 'plan'
  | 'panel'
  | 'history'
  | 'sliders'
  | 'sun'
  | 'moon'
  | 'auto'
  | 'flag'
  | 'latest'
  | 'record'
  | 'stats'
  | 'filter'
  | 'search'
  | 'help'
  | 'reset'
  | 'table'
  | 'close'
  | 'prev'
  | 'next'
  | 'save'
  | 'copy'
  | 'check'
  | 'edit'
  | 'trash'
  | 'outbound'
  | 'storage'
  | 'where'
  | 'claude'
  | 'codex'
  | 'opencode'
  | 'folder'
  | 'branch'
  | 'ide'
  | 'model'
  | 'globe'
  | 'mcp'
  | 'diff'
  | 'pulse'
  | 'flow'
  | 'live'
  | 'map'
  | 'more'
  | 'chevron-down'
  | 'arrow-up'
  | 'sparkles'
  | 'expand'
  | 'settings';

const PATHS: Record<IconName, React.ReactNode> = {
  commit: (
    <>
      <path d="M1.5 8h3M11.5 8h3" />
      <circle cx="8" cy="8" r="3.5" />
    </>
  ),
  terminal: (
    <>
      <path d="m3 4.5 3.5 3.5L3 11.5M8.5 11.5H13" />
    </>
  ),
  delegate: (
    <>
      <circle cx="8" cy="3.5" r="1.5" />
      <circle cx="3.5" cy="12" r="1.5" />
      <circle cx="12.5" cy="12" r="1.5" />
      <path d="M8 5v3H3.5v2.5M8 8h4.5v2.5" />
    </>
  ),
  plan: (
    <>
      <path d="M6.5 4H13M6.5 8H13M6.5 12H13M3 4h.5M3 8h.5M3 12h.5" />
    </>
  ),
  /* One sheet laid over another: take this text. */
  copy: (
    <>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.8" />
      <path d="M10.5 2.5H4.2A1.7 1.7 0 0 0 2.5 4.2v6.3" />
    </>
  ),
  /* The same control a moment after it worked. */
  check: <path d="M3 8.4l3.4 3.2L13 4.8" />,
  /* A saved instruction that has been changed but not saved again. */
  edit: (
    <>
      <path d="m3 11.8.6-2.8 6.8-6.8 2.4 2.4L6 11.4Z" />
      <path d="m9.2 3.4 2.4 2.4M3 13h10" />
    </>
  ),
  /* Remove a saved preference. */
  trash: (
    <>
      <path d="M3.5 4.5h9M6 4.5V3h4v1.5M5 6.5l.5 6h5l.5-6" />
      <path d="M7 7v3.5M9 7v3.5" />
    </>
  ),
  /* A page with its side panel: the control that folds the session list. */
  panel: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="M6.5 3v10" />
    </>
  ),
  history: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 5v3.2l2 1.4" />
    </>
  ),
  sliders: (
    <>
      <path d="M2 5h8M12.5 5H14M2 11h2.5M7 11h7" />
      <circle cx="11" cy="5" r="1.5" />
      <circle cx="5.5" cy="11" r="1.5" />
    </>
  ),
  sun: (
    <>
      <circle cx="8" cy="8" r="3" />
      <path d="M8 1.5v1.2M8 13.3v1.2M2.4 2.4l.9.9M12.7 12.7l.9.9M1.5 8h1.2M13.3 8h1.2M2.4 13.6l.9-.9M12.7 3.3l.9-.9" />
    </>
  ),
  moon: <path d="M13 9.6A5.6 5.6 0 0 1 6.4 3a5.6 5.6 0 1 0 6.6 6.6Z" />,
  /* Half light, half dark: following the system. */
  auto: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 2.5a5.5 5.5 0 0 1 0 11Z" fill="currentColor" stroke="none" />
    </>
  ),
  /* Skip to the end: leave a past moment and return to the session as it stands now. */
  latest: (
    <>
      <path d="M3 3.5 8 8l-5 4.5" />
      <path d="M12.5 3v10" />
    </>
  ),
  /* The raw record a claim was read from: a document with lines of text. */
  record: (
    <>
      <path d="M3.5 2.5h6L12.5 5.5v8h-9Z" />
      <path d="M5.5 7.5h5M5.5 10h3.5" />
    </>
  ),
  /* A funnel: which kinds of change get through. */
  filter: <path d="M2 3.5h12l-4.6 5.2v4.1l-2.8 1.7V8.7Z" />,
  /* What the marks mean. The only glyph here that stands for a question rather than an action. */
  help: (
    <>
      <path d="M5.9 6.2a2.2 2.2 0 1 1 2.9 2.1c-.6.2-1 .7-1 1.3v.4" />
      <path d="M7.8 12.4h.4" />
    </>
  ),
  /* A lens over a list: find the one you are after. Not the funnel — that one chooses kinds. */
  search: (
    <>
      <circle cx="7.2" cy="7.2" r="4.2" />
      <path d="M10.3 10.3 13.5 13.5" />
    </>
  ),
  /* Back to everything. */
  reset: (
    <>
      <path d="M2.6 8a5.4 5.4 0 1 0 1.7-3.9" />
      <path d="M2.3 3.2v3.1h3.1" />
    </>
  ),
  /* The change log as rows and columns, in the middle of the screen. */
  table: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M2 6.5h12M6.5 6.5v6.5" />
    </>
  ),
  /* Models and measured usage, behind their own toggle. */
  stats: (
    <>
      <path d="M2.5 13.5h11" />
      <path d="M4.5 11V7M8 11V3.5M11.5 11V8.5" />
    </>
  ),
  /* A bounded queue entering the local store. */
  storage: (
    <>
      <path d="M3 3.5h5M3 6.5h5M3 9.5h5" />
      <path d="m9.5 6.5 2 2 2-2M11.5 3v5.5" />
      <path d="M8.5 12.5h5" />
    </>
  ),
  /*
   * A box with a corner open and an arrow leaving through it: this one goes somewhere else.
   *
   * Not the page glyph `record` already draws. What separates the documentation from every other
   * control in the row is not that it is a document, it is that pressing it leaves the
   * application, and that is the thing the mark has to say.
   */
  outbound: (
    <>
      <path d="M8 3.5H3.5v9h9V8" />
      <path d="M10 2.5h3.5V6" />
      <path d="M13.5 2.5 8.5 7.5" />
    </>
  ),
  close: <path d="M4 4l8 8M12 4l-8 8" />,
  /* One step back and one step on, through the log in the order it was stored. */
  prev: <path d="M10 3.5 5.5 8l4.5 4.5" />,
  next: <path d="M6 3.5 10.5 8 6 12.5" />,
  /* Down onto a shelf: take this record away as a file. */
  save: (
    <>
      <path d="M8 2.5v7.5" />
      <path d="M4.8 7.2 8 10.4l3.2-3.2" />
      <path d="M3 12.5h10" />
    </>
  ),
  /* One filled node joined to its neighbours: the changed file, placed among the files it touches. */
  where: (
    <>
      <circle cx="8" cy="8" r="2" fill="currentColor" />
      <circle cx="3" cy="3.5" r="1.3" />
      <circle cx="13" cy="4.5" r="1.3" />
      <circle cx="4.5" cy="13" r="1.3" />
      <path d="M4 4.4 6.6 6.8M12 5.2 9.7 7M5.3 11.9 6.9 9.6" />
    </>
  ),
  /* Sits inside the review count, so the number reads as "flagged" rather than as "unread". */
  flag: (
    <>
      <path d="M4 14.5V2.5" />
      <path d="M4 3.2h7.6l-1.6 2.9 1.6 2.9H4" />
    </>
  ),
  /* Geometric starburst for Claude Code sessions. */
  claude: (
    <>
      <path d="M8 2.2v11.6M2.2 8h11.6M3.9 3.9l8.2 8.2M12.1 3.9 3.9 12.1" />
      <circle cx="8" cy="8" r="1.6" fill="currentColor" stroke="none" />
    </>
  ),
  /* Hexagonal node lattice for Codex sessions. */
  codex: (
    <>
      <path d="M8 2.2 13 5.1v5.8L8 13.8 3 10.9V5.1Z" />
      <path d="M8 8v5.8M8 8 3 5.1M8 8l5-2.9" />
    </>
  ),
  /* Code brackets for OpenCode and SDK sessions. */
  opencode: (
    <>
      <path d="M5.2 4.8 2.2 8l3 3.2M10.8 4.8 13.8 8l-3 3.2M9 3.5 7 12.5" />
    </>
  ),
  /* Repository or working directory path. */
  folder: (
    <>
      <path d="M2.2 4.5a1.3 1.3 0 0 1 1.3-1.3h3l1.4 1.6h4.6a1.3 1.3 0 0 1 1.3 1.3v5.4a1.3 1.3 0 0 1-1.3 1.3H3.5a1.3 1.3 0 0 1-1.3-1.3Z" />
    </>
  ),
  /* Git branch ref. */
  branch: (
    <>
      <circle cx="5" cy="4.2" r="1.6" />
      <circle cx="5" cy="11.8" r="1.6" />
      <circle cx="11.5" cy="6.2" r="1.6" />
      <path d="M5 5.8v4.4M11.5 7.8c0 2-1.5 2.5-4 2.5H5" />
    </>
  ),
  /* IDE or desktop window surface. */
  ide: (
    <>
      <rect x="2" y="2.8" width="12" height="10.4" rx="1.6" />
      <path d="M2 5.8h12M5.6 5.8v7.4" />
    </>
  ),
  /* Model compute core. */
  model: (
    <>
      <rect x="4.5" y="4.5" width="7" height="7" rx="1.3" />
      <path d="M6.5 2.2v2.3M9.5 2.2v2.3M6.5 11.5v2.3M9.5 11.5v2.3M2.2 6.5h2.3M2.2 9.5h2.3M11.5 6.5h2.3M11.5 9.5h2.3" />
    </>
  ),
  /* Web search or fetch tool. */
  globe: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M2.5 8h11M8 2.5c1.8 1.6 1.8 9.4 0 11M8 2.5c-1.8 1.6-1.8 9.4 0 11" />
    </>
  ),
  /* MCP server tool call. */
  mcp: (
    <>
      <path d="M5.5 6V3.5M10.5 6V3.5M4 6h8v2.5a4 4 0 0 1-8 0ZM8 12.5v2" />
    </>
  ),
  /* Local diff / change review: calm plus and minus delta lines. */
  diff: (
    <>
      <path d="M8 3.2v4.6M5.7 5.5h4.6M5.2 11.8h5.6" />
    </>
  ),
  /* Health / diagnostics pulse waveform. */
  pulse: (
    <>
      <path d="M2 8.5h2.7l1.8-4.2 2.6 7.4 1.8-3.2H14" />
    </>
  ),
  /* Directed flow / trace path between two nodes. */
  flow: (
    <>
      <circle cx="3.8" cy="11.5" r="1.6" />
      <path d="M5.4 11.5h2.1a2.5 2.5 0 0 0 2.5-2.5V6.8a2.2 2.2 0 0 1 2.2-2.2h1.3" />
      <path d="M11.6 2.8 13.7 4.6l-2.1 1.8" />
    </>
  ),
  /* Live activity broadcast arcs. */
  live: (
    <>
      <circle cx="8" cy="8" r="1.6" />
      <path d="M5.2 5.2a4 4 0 0 0 0 5.6M10.8 5.2a4 4 0 0 1 0 5.6" />
    </>
  ),
  /* Architectural map return / overview grid. */
  map: (
    <>
      <rect x="2.5" y="3" width="4.5" height="4.2" rx="1" />
      <rect x="9" y="8.8" width="4.5" height="4.2" rx="1" />
      <path d="M7 5.1h1.5a1.5 1.5 0 0 1 1.5 1.5v2.2" />
    </>
  ),
  /* Overflow utility menu trigger. */
  more: (
    <>
      <circle cx="3.8" cy="8" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1.15" fill="currentColor" stroke="none" />
      <circle cx="12.2" cy="8" r="1.15" fill="currentColor" stroke="none" />
    </>
  ),
  'chevron-down': <path d="m4.5 6.2 3.5 3.6 3.5-3.6" />,
  'arrow-up': <path d="M8 12.5V3.5M4.2 7.3 8 3.5l3.8 3.8" />,
  sparkles: (
    <>
      <path d="M8 2.2 9.3 6.7 13.8 8 9.3 9.3 8 13.8 6.7 9.3 2.2 8 6.7 6.7Z" />
    </>
  ),
  expand: (
    <>
      <path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" />
    </>
  ),
  settings: (
    <>
      <circle cx="8" cy="8" r="2.2" />
      <path d="M8 2.2v1.5M8 12.3v1.5M2.2 8h1.5M12.3 8h1.5M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9 11 5M5 11l-1.1 1.1" />
    </>
  ),
};

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="ico" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      {PATHS[name]}
    </svg>
  );
}
