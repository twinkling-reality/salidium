/**
 * The icon set. Inline SVG on a 16-unit grid, stroked with `currentColor` so an icon takes the
 * colour of whatever control holds it, and sized once by `.ico` in `base.css` so no caller picks its
 * own dimensions.
 *
 * Drawn rather than typed: the glyphs that would stand in for these have other weights and baselines
 * on every system.
 */

export type IconName = 'panel' | 'search' | 'close' | 'map' | 'more' | 'settings' | 'down' | 'up';

const PATHS: Record<IconName, React.ReactNode> = {
  /* A page with its side panel: the control that folds the session list. */
  panel: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="2" />
      <path d="M6.5 3v10" />
    </>
  ),
  /* A lens over a list: find the one you are after. Not the funnel: that one chooses kinds. */
  search: (
    <>
      <circle cx="7.2" cy="7.2" r="4.2" />
      <path d="M10.3 10.3 13.5 13.5" />
    </>
  ),
  close: <path d="M4 4l8 8M12 4l-8 8" />,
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
