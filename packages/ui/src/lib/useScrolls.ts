import { type RefObject, useLayoutEffect, useRef, useState } from 'react';

/** Whether a text is larger than its box. Then the keyboard has to be able to stop there. */
export function useScrolls<E extends HTMLElement>(
  text: string,
): [box: RefObject<E | null>, scrolls: boolean] {
  const box = useRef<E>(null);
  const [scrolls, setScrolls] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: another text has another size.
  useLayoutEffect(() => {
    const { current } = box;
    if (!current) return;
    const look = () =>
      setScrolls(
        current.scrollHeight > current.clientHeight || current.scrollWidth > current.clientWidth,
      );
    look();
    if (typeof ResizeObserver === 'undefined') return;
    // In a closed fold it has no size yet.
    const watch = new ResizeObserver(look);
    watch.observe(current);
    return () => watch.disconnect();
  }, [text]);
  return [box, scrolls];
}
