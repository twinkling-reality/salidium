import { type RefCallback, useCallback } from 'react';

/**
 * Publishes an element's height as a custom property on the document root.
 *
 * The sheets are fixed to the window and stand between the toolbar and the dock, which are not
 * their ancestors and are not one fixed height: the toolbar wraps to several rows on a narrow
 * screen and the dock is as tall as the tool in it. The property is absent while the element is,
 * so a rule that reads it states its own fallback.
 */
export function usePublishedHeight(property: `--${string}`): RefCallback<HTMLElement> {
  return useCallback(
    (element) => {
      if (!element) return;
      const { style } = document.documentElement;
      const publish = () => style.setProperty(property, `${element.offsetHeight}px`);
      publish();
      const observer = new ResizeObserver(publish);
      observer.observe(element, { box: 'border-box' });
      return () => {
        observer.disconnect();
        style.removeProperty(property);
      };
    },
    [property],
  );
}
