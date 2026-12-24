import { type RefObject, useEffect } from 'react';

const CONTROL =
  'a[href], button, input, select, textarea, summary, [tabindex]:not([tabindex="-1"])';

interface Span {
  left: number;
  right: number;
}

/**
 * Whether a control lies wholly under a sheet. Only the width counts: the sheet is as tall as the
 * report, and a control above or below the screen is scrolled in under it.
 */
export function isCovered(control: Span, sheet: Span): boolean {
  return control.left >= sheet.left - 1 && control.right <= sheet.right + 1;
}

/**
 * Keeps Tab from stopping on a control of the report that an open sheet hides. Those are inert
 * from the key press on, read again at every press, and all handed back when the sheet closes.
 */
export function useSkipCovered(active: boolean, sheetRef: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    if (!active) return;
    let skipped: HTMLElement[] = [];
    const handBack = () => {
      for (const control of skipped) control.inert = false;
      skipped = [];
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const sheet = sheetRef.current;
      if (event.key !== 'Tab' || !sheet) return;
      handBack();
      const box = sheet.getBoundingClientRect();
      const controls = document.querySelectorAll<HTMLElement>(
        CONTROL.split(', ')
          .map((selector) => `.session-content ${selector}`)
          .join(', '),
      );
      skipped = Array.from(controls).filter((control) => {
        if (control.contains(document.activeElement) || control.closest('[inert], .studio-sheet'))
          return false;
        const own = control.getBoundingClientRect();
        return own.width > 0 && isCovered(own, box);
      });
      for (const control of skipped) control.inert = true;
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      handBack();
    };
  }, [active, sheetRef]);
}
