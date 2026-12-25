/** The story moves when the reader has not asked for less motion and the window has the height. */
export const MOVES = "(prefers-reduced-motion: no-preference) and (min-height: 480px)";

/** What the stage is built with. A browser without it shows the still pictures. */
export const canMove = () =>
  "roundRect" in CanvasRenderingContext2D.prototype && CSS.supports("height", "1svh");

/** The same two questions while the page is read, so the track has its height before the first paint. */
export const SAYS_IF_IT_MOVES = `if(matchMedia("${MOVES}").matches&&"roundRect"in CanvasRenderingContext2D.prototype&&CSS.supports("height","1svh"))document.documentElement.dataset.motion="on"`;
