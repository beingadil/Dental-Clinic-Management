/**
 * Installs the dev-only `window.__perfSnapshot()` / `window.__perfClear()`
 * surface and observes long tasks. Dynamically imported only when
 * `import.meta.env.DEV` is true, so it never ships in production.
 */
import { clearPerfSpans, getPerfSpans } from './perf';

interface LongTaskRecord {
  startTime: number;
  duration: number;
  name?: string;
}

const longTasks: LongTaskRecord[] = [];

export function installPerfProbe(): void {
  if (!import.meta.env.DEV) return;

  if (typeof PerformanceObserver !== 'undefined') {
    try {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longTasks.push({ startTime: entry.startTime, duration: entry.duration, name: entry.name });
        }
        if (longTasks.length > 200) longTasks.splice(0, longTasks.length - 200);
      });
      observer.observe({ entryTypes: ['longtask'] });
    } catch {
      /* longtask is not supported in every WebView2 build */
    }
  }

  const w = window as unknown as {
    __perfSnapshot?: () => {
      spans: ReturnType<typeof getPerfSpans>;
      longTasks: LongTaskRecord[];
      navigation: PerformanceNavigationTiming | null;
    };
    __perfClear?: () => void;
  };

  w.__perfSnapshot = () => ({
    spans: getPerfSpans(),
    longTasks: longTasks.slice(),
    navigation:
      typeof performance !== 'undefined'
        ? (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined) ?? null
        : null,
  });

  w.__perfClear = () => {
    clearPerfSpans();
    longTasks.length = 0;
  };
}
