/**
 * The story moves when the reader has not asked for less motion, the window has the height, and the
 * colours are ours: what is painted on a canvas does not follow the colours a reader has set.
 */
export const MOVES =
  "(prefers-reduced-motion: no-preference) and (min-height: 480px) and (forced-colors: none)";

/** What the stage is built with. A browser without it shows the still pictures. */
export const canMove = () =>
  "roundRect" in CanvasRenderingContext2D.prototype && CSS.supports("height", "1svh");

/** What the stage is written in. */
export const FONTS = ['12px "IBM Plex Mono"', '500 14px "Instrument Sans"', '520 100px "Instrument Sans"'];

/** So many milliseconds the still pictures wait for a story that does not come. */
export const PATIENCE = 3000;

/**
 * The same two questions while the page is read, so the track has its height before the first paint.
 * When the page is there and its scripts are not, they do not come: the mark is taken back, and
 * `still` says so to scripts that come after all.
 */
export const SAYS_IF_IT_MOVES = `if(matchMedia("${MOVES}").matches&&"roundRect"in CanvasRenderingContext2D.prototype&&CSS.supports("height","1svh")){let d=document.documentElement.dataset;d.motion="asked";setTimeout(()=>{if(d.motion=="asked"){delete d.motion;d.still=""}},${PATIENCE})}`;
