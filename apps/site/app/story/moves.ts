/** The story moves when the reader has not asked for less motion and the window has the height. */
export const MOVES = "(prefers-reduced-motion: no-preference) and (min-height: 480px)";

/** What the stage is built with. A browser without it shows the still pictures. */
export const canMove = () =>
  "roundRect" in CanvasRenderingContext2D.prototype && CSS.supports("height", "1svh");

/**
 * The same two questions while the page is read, so the track has its height before the first paint.
 * What stands in the track is shown two frames later. The first screen does not wait for it.
 */
export const SAYS_IF_IT_MOVES = `if(matchMedia("${MOVES}").matches&&"roundRect"in CanvasRenderingContext2D.prototype&&CSS.supports("height","1svh")){const r=document.documentElement.dataset;r.motion="soon";requestAnimationFrame(()=>requestAnimationFrame(()=>{if(r.motion==="soon")r.motion="on"}))}`;
