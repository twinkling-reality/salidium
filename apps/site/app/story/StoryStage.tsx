"use client";

import { type ReactNode, useEffect, useRef } from "react";
import { canMove, MOVES } from "./moves";

/**
 * Decides whether the story moves. What moves it is another file, and it is fetched when the reader
 * comes near. If it cannot be had, the still pictures are the story.
 */
export function StoryStage({ children }: { children: ReactNode }) {
  const pin = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!canMove()) return;
    const root = document.documentElement;
    const track = pin.current!.parentElement!;
    const moves = matchMedia(MOVES);
    let stop = () => {};

    const begin = () => {
      let over = false;
      let end = () => {};
      root.dataset.motion = "on";
      const near = new IntersectionObserver(
        ([entry]) => {
          if (!entry.isIntersecting) return;
          near.disconnect();
          import("./play")
            .then(({ play }) => play(track))
            .then((ended) => {
              if (over) ended();
              else end = ended;
            })
            .catch(() => delete root.dataset.motion);
        },
        { rootMargin: "0px 0px 35%" },
      );
      near.observe(track);
      return () => {
        over = true;
        near.disconnect();
        end();
        delete root.dataset.motion;
      };
    };
    const choose = () => {
      stop();
      stop = moves.matches ? begin() : () => {};
      if (!moves.matches) delete root.dataset.motion;
    };
    choose();
    moves.addEventListener("change", choose);
    return () => {
      moves.removeEventListener("change", choose);
      stop();
    };
  }, []);

  return (
    <div className="story-pin" ref={pin}>
      {children}
    </div>
  );
}
