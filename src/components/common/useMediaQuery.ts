import { useEffect, useState } from 'react';

/**
 * Reactive CSS media query.
 *
 * Needed where the DOM state must differ by breakpoint, not merely the paint:
 * the mobile rail is a drawer that has to be `inert` while closed, and no
 * Tailwind class can express that (a transform only moves it, it stays in the
 * tab order). `inert` cannot be responsive either, so the breakpoint has to be
 * a JS value.
 *
 * `fallback` is returned when matchMedia is unavailable (jsdom, old engines) so
 * each caller chooses the safe default: the rail falls back to desktop, where
 * nothing is hidden.
 */
export function useMediaQuery(query: string, fallback = false): boolean {
  const read = () =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia(query).matches
      : fallback;

  const [matches, setMatches] = useState<boolean>(read);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(query);
    const onChange = (event: MediaQueryListEvent) => setMatches(event.matches);
    setMatches(mq.matches);
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    // Safari < 14 / older WebViews.
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, [query]);

  return matches;
}
