import { type RefObject, useLayoutEffect, useRef, useState } from 'react';

/**
 * Whether a text is larger than its box. Then the keyboard has to be able to stop there. While
 * something of it follows below the edge, the box has the mark `data-more` and fades out there.
 */
export function useScrolls<E extends HTMLElement>(
  text: string,
): [box: RefObject<E | null>, scrolls: boolean] {
  const box = useRef<E>(null);
  const [scrolls, setScrolls] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another text has another size.
  useLayoutEffect(() => {
    const { current } = box;
    if (!current) return;
    const mark = () => {
      if (current.scrollHeight - current.clientHeight - current.scrollTop > 1)
        current.setAttribute('data-more', '');
      else current.removeAttribute('data-more');
    };
    const look = () => {
      setScrolls(
        current.scrollHeight > current.clientHeight || current.scrollWidth > current.clientWidth,
      );
      mark();
    };
    look();
    if (typeof ResizeObserver === 'undefined') return;
    current.addEventListener('scroll', mark, { passive: true });
    // In a closed fold it has no size yet.
    const watch = new ResizeObserver(look);
    watch.observe(current);
    return () => {
      current.removeEventListener('scroll', mark);
      watch.disconnect();
    };
  }, [text]);
  return [box, scrolls];
}
