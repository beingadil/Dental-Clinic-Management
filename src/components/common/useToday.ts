import { useEffect, useState } from 'react';
import { getTodayStr } from '../../utils/dateUtils';

/**
 * The local calendar day as reactive state.
 *
 * `getTodayStr()` is a pure read: a component that calls it during render keeps
 * yesterday's date until something else forces a re-render. An app left open
 * overnight therefore kept a stale "today" for date filters, overdue badges and
 * reminder sweeps until the operator happened to click something.
 *
 * The timer is aimed at the NEXT local midnight (not a fixed interval), so it
 * wakes once per day. A laptop that slept through midnight can miss it -
 * browsers throttle background timers - so a visibility/focus check re-reads
 * the day on wake as well.
 */
const msUntilNextMidnight = (now: Date): number => {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 0);
  return Math.max(1000, next.getTime() - now.getTime());
};

export function useToday(): string {
  const [today, setToday] = useState<string>(() => getTodayStr());

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;

    const refresh = () => {
      setToday((previous) => {
        const next = getTodayStr();
        return next === previous ? previous : next;
      });
    };

    const schedule = () => {
      timer = setTimeout(() => {
        refresh();
        schedule();
      }, msUntilNextMidnight(new Date()));
    };

    schedule();

    const onWake = () => {
      if (typeof document === 'undefined' || document.visibilityState !== 'hidden') refresh();
    };
    document.addEventListener('visibilitychange', onWake);
    window.addEventListener('focus', onWake);

    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onWake);
      window.removeEventListener('focus', onWake);
    };
  }, []);

  return today;
}

export default useToday;
