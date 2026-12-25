import { LENGTH, POUR, REST, RISE } from "./timeline.ts";

/*
 * The way through the story depends on the height of the window, and still pictures are far shorter
 * than the stage that moves. When a phone is turned or the one takes the place of the other, the
 * reader goes on at the same part, and whoever is below the story stays where they are.
 *
 * The browser has laid the page out anew before it says that the window changed. So the place is
 * noted while the reader scrolls, and not at the change.
 */

const RESTS = Object.values(REST);
const isLong = () => "motion" in document.documentElement.dataset;

export function keepPlace(track: HTMLElement) {
  const pin = track.querySelector<HTMLElement>(".story-pin")!;
  const stills = [...track.querySelectorAll<HTMLElement>(".still")];
  const stick = () => parseFloat(getComputedStyle(pin).top) || 0;
  const unit = () => (track.offsetHeight - pin.offsetHeight) / LENGTH;

  const look = () => {
    const { top, bottom } = track.getBoundingClientRect();
    const middle = innerHeight / 2;
    const long = isLong();
    const point = long ? (stick() - top) / unit() : 0;
    const still = stills.findIndex((picture) => picture.getBoundingClientRect().bottom > middle);
    return {
      long,
      height: track.offsetHeight,
      where: top >= middle ? "above" : bottom <= middle ? "below" : "in",
      bottom,
      point,
      part: long ? (point < POUR[0] ? 0 : point < RISE[0] ? 1 : 2) : Math.max(0, still),
    };
  };
  let place = look();

  const go = (top: number) => scrollTo({ top, behavior: "instant" });
  /** Puts the reader back to the place that was noted last. */
  const restore = () => {
    const box = track.getBoundingClientRect();
    const long = isLong();
    if (place.where === "below") go(scrollY + box.bottom - place.bottom);
    if (place.where === "in") {
      if (long) go(scrollY + box.top - stick() + (place.long ? place.point : RESTS[place.part]) * unit());
      else if (place.long) stills[place.part].scrollIntoView({ block: "center", behavior: "instant" });
    }
    place = look();
  };

  return {
    /** While the reader scrolls. A scroll that comes from a window of another size says nothing. */
    note() {
      if (track.offsetHeight === place.height && isLong() === place.long) place = look();
    },
    /** When the window has another size. */
    resized() {
      if (track.offsetHeight === place.height) return;
      if (isLong() && place.long) restore();
      else place = look();
    },
    /** Lets the stage and the still pictures change places. */
    through(change: () => void) {
      change();
      if (isLong() !== place.long) restore();
      else place = look();
    },
  };
}
