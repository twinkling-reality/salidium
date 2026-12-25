/** The story moves when the reader has not asked for less motion and the window has the height. */
export const MOVES = "(prefers-reduced-motion: no-preference) and (min-height: 480px)";

/** Runs while the page is read, so the track has its height before anything is painted. */
export const SAYS_IF_IT_MOVES = `if(matchMedia("${MOVES}").matches)document.documentElement.dataset.motion="on"`;
