import { describe, it, expect, vi } from 'vitest';
import { registerCloseTask, runCloseTasks } from '../../src/db/persistence';

/**
 * Task 5 of the Google Cloud Storage backup plan: the desktop close path.
 *
 * The cloud upload runs as a registered close task, so the guarantees that
 * matter are: registration order, isolation between tasks (one failure must
 * not skip the rest), and a hard bound per task (a hung network call must
 * never make the app unclosable).
 */

describe('close tasks', () => {
  it('runs registered tasks in order and survives a failing one', async () => {
    const order: string[] = [];
    registerCloseTask(async () => {
      order.push('first');
    });
    registerCloseTask(async () => {
      order.push('second');
      throw new Error('network down');
    });
    registerCloseTask(async () => {
      order.push('third');
    });

    await runCloseTasks();

    expect(order).toEqual(['first', 'second', 'third']);
  });

  it('abandons a task that outlives its bound and still runs the next', async () => {
    vi.useFakeTimers();
    try {
      let secondRan = false;
      registerCloseTask(() => new Promise<void>(() => {
        /* never settles: a hung upload */
      }));
      registerCloseTask(async () => {
        secondRan = true;
      });

      const run = runCloseTasks();
      await vi.advanceTimersByTimeAsync(5000);
      await run;

      expect(secondRan).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
