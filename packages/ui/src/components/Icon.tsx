/**
 * The icon set. Inline SVG on a 16-unit grid, stroked with `currentColor` so an icon takes the
 * colour of whatever control holds it, and sized once by `.ico` in `base.css` so no caller picks its
 * own dimensions.
 *
 * Drawn rather than typed: the app loads no webfonts, and the glyphs that would stand in for these
 * (◐ ☾ ⟨) render at wildly different weights and baselines across the system stack, which is what
 * made the old toolbar look like a row of unrelated marks.
 */

export type IconName =
  | 'terminal'
  | 'panel'
  | 'history'
  | 'sliders'
  | 'auto'
  | 'record'
  | 'search'
  | 'reset'
  | 'table'
  | 'close'
  | 'save'
  | 'copy'
  | 'check'
  | 'edit'
  | 'storage'
  | 'claude'
  | 'codex'
  | 'opencode'
  | 'folder'
  | 'model'
  | 'diff'
  | 'pulse'
  | 'flow'
  | 'live'
  | 'map'
  | 'more'
  | 'settings'
  | 'down'
  | 'up';

const PATHS: Record<IconName, React.ReactNode> = {
  terminal: (
    <>
      <path d="m3 4.5 3.5 3.5L3 11.5M8.5 11.5H13" />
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
  /* Half light, half dark: following the system. */
  auto: (
    <>
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 2.5a5.5 5.5 0 0 1 0 11Z" fill="currentColor" stroke="none" />
    </>
  ),
  /* The raw record a claim was read from: a document with lines of text. */
  record: (
    <>
      <path d="M3.5 2.5h6L12.5 5.5v8h-9Z" />
      <path d="M5.5 7.5h5M5.5 10h3.5" />
    </>
  ),
  /* A lens over a list: find the one you are after. Not the funnel: that one chooses kinds. */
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
  /* A bounded queue entering the local store. */
  storage: (
    <>
      <path d="M3 3.5h5M3 6.5h5M3 9.5h5" />
      <path d="m9.5 6.5 2 2 2-2M11.5 3v5.5" />
      <path d="M8.5 12.5h5" />
    </>
  ),
  close: <path d="M4 4l8 8M12 4l-8 8" />,
  /* Down onto a shelf: take this record away as a file. */
  save: (
    <>
      <path d="M8 2.5v7.5" />
      <path d="M4.8 7.2 8 10.4l3.2-3.2" />
      <path d="M3 12.5h10" />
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
  /* Model compute core. */
  model: (
    <>
      <rect x="4.5" y="4.5" width="7" height="7" rx="1.3" />
      <path d="M6.5 2.2v2.3M9.5 2.2v2.3M6.5 11.5v2.3M9.5 11.5v2.3M2.2 6.5h2.3M2.2 9.5h2.3M11.5 6.5h2.3M11.5 9.5h2.3" />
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
  more: <path d="M3.5 8h.01M8 8h.01M12.5 8h.01" strokeWidth="2" />,
  settings: (
    <>
      <path d="M6.81 2.84L7.10 1.56A6.5 6.5 0 0 1 8.90 1.56L9.19 2.84A5.3 5.3 0 0 1 10.81 3.51L11.91 2.81A6.5 6.5 0 0 1 13.19 4.09L12.49 5.19A5.3 5.3 0 0 1 13.16 6.81L14.44 7.10A6.5 6.5 0 0 1 14.44 8.90L13.16 9.19A5.3 5.3 0 0 1 12.49 10.81L13.19 11.91A6.5 6.5 0 0 1 11.91 13.19L10.81 12.49A5.3 5.3 0 0 1 9.19 13.16L8.90 14.44A6.5 6.5 0 0 1 7.10 14.44L6.81 13.16A5.3 5.3 0 0 1 5.19 12.49L4.09 13.19A6.5 6.5 0 0 1 2.81 11.91L3.51 10.81A5.3 5.3 0 0 1 2.84 9.19L1.56 8.90A6.5 6.5 0 0 1 1.56 7.10L2.84 6.81A5.3 5.3 0 0 1 3.51 5.19L2.81 4.09A6.5 6.5 0 0 1 4.09 2.81L5.19 3.51A5.3 5.3 0 0 1 6.81 2.84Z" />
      <circle cx="8" cy="8" r="2.3" />
    </>
  ),
  down: <path d="M4.5 6.5 8 10l3.5-3.5" />,
  up: <path d="M4.5 9.5 8 6l3.5 3.5" />,
};

export function Icon({ name }: { name: IconName }) {
  return (
    <svg className="ico" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      {PATHS[name]}
    </svg>
  );
}
