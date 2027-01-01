import { useCallback, useRef } from 'react';

/**
 * Tells the last question from those before it. Called when something is asked, it gives back whether
 * nothing was asked since, so that a late answer does not take the place of a newer one.
 */
export function useLast(): () => () => boolean {
  const count = useRef(0);
  return useCallback(() => {
    const own = ++count.current;
    return () => own === count.current;
  }, []);
}
