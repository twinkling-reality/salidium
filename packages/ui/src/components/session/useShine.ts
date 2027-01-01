import { type RefObject, useEffect } from 'react';

/**
 * What is pointed at in the words lights up in the record, and the other way round. `data-of` names
 * what something stands for, several names with a space between them.
 */
export function useShine(shell: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const root = shell.current;
    if (!root) return;
    let lit: Element[] = [];
    const none = () => {
      for (const one of lit) one.classList.remove('is-lit');
      lit = [];
    };
    const light = ({ target }: Event) => {
      const of = (target as Element).closest<HTMLElement>('[data-of]')?.dataset.of?.split(' ');
      none();
      if (!of) return;
      lit = Array.from(root.querySelectorAll<HTMLElement>('[data-of]')).filter((one) =>
        one.dataset.of?.split(' ').some((name) => of.includes(name)),
      );
      for (const one of lit) one.classList.add('is-lit');
    };
    root.addEventListener('pointerover', light);
    root.addEventListener('focusin', light);
    root.addEventListener('pointerleave', none);
    return () => {
      none();
      root.removeEventListener('pointerover', light);
      root.removeEventListener('focusin', light);
      root.removeEventListener('pointerleave', none);
    };
  }, [shell]);
}
