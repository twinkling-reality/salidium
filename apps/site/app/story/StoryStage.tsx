"use client";

import { type ReactNode, useEffect, useRef } from "react";
import { keepPlace } from "./keepPlace";
import { canMove, FONTS, MOVES, PATIENCE } from "./moves";

/**
 * Decides whether the story moves. What moves it is another file, and it is fetched when the reader
 * comes near. If it cannot be had, or does not come in time, the still pictures are the story.
 */
export function StoryStage({ children }: { children: ReactNode }) {
  const pin = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const root = document.documentElement;
    const track = pin.current!.parentElement!;
    const stills = track.querySelector<HTMLElement>(".stills")!;
    const place = keepPlace(track);
    const moves = matchMedia(MOVES);
    let stop = () => {};

    /** The stage or the pictures: the other one is not there for the keyboard and for a screen reader. */
    const show = (stage: boolean) => {
      if (stage) root.dataset.motion = "on";
      else delete root.dataset.motion;
      stills.inert = stage;
    };

    const begin = () => {
      let isOver = false;
      let end = () => {};
      let late = 0;
      const leave = () => {
        isOver = true;
        clearTimeout(late);
        near.disconnect();
        end();
        show(false);
      };
      const giveUp = () => {
        if (!isOver) place.through(leave);
      };
      show(true);
      const near = new IntersectionObserver(
        (seen) => {
          // A busy browser says in one call that the story was far and that it is near by now.
          if (!seen.some(({ isIntersecting }) => isIntersecting)) return;
          near.disconnect();
          late = window.setTimeout(giveUp, PATIENCE);
          const fonts = Promise.allSettled(FONTS.map((font) => document.fonts.load(font)));
          Promise.all([import("./play"), fonts])
            .then(([{ play }]) => {
              clearTimeout(late);
              if (!isOver) end = play(track, giveUp);
            })
            .catch(giveUp);
        },
        { rootMargin: "0px 0px 35%" },
      );
      near.observe(track);
      return leave;
    };
    const choose = () =>
      place.through(() => {
        stop();
        stop = moves.matches ? begin() : () => show(false);
        if (!moves.matches) stop();
      });
    // The page may have given up on this script already. Then the story stays as the reader sees it.
    const isRead = "still" in root.dataset && track.getBoundingClientRect().top < innerHeight;
    if (!canMove() || isRead) return show(false);
    choose();
    moves.addEventListener("change", choose);
    addEventListener("scroll", place.note, { passive: true });
    addEventListener("resize", place.resized);
    return () => {
      moves.removeEventListener("change", choose);
      removeEventListener("scroll", place.note);
      removeEventListener("resize", place.resized);
      stop();
    };
  }, []);

  return (
    <div className="story-pin" ref={pin}>
      {children}
    </div>
  );
}
