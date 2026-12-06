// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { printCurrentDocument } from '../../src/utils/printDocument';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('printCurrentDocument', () => {
  it('falls back to the browser print dialog when no page box is given', async () => {
    // jsdom has no frames of its own; run them on the microtask/timer queue.
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0) as unknown as number,
    );
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});

    await expect(printCurrentDocument()).resolves.toBe(true);
    expect(print).toHaveBeenCalledTimes(1);
  });

  it('resolves false when the document is gone before the frames run', async () => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0) as unknown as number,
    );
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    const originalBody = document.body;

    const pending = printCurrentDocument();
    // Tear the page down between the call and the frame callbacks.
    Object.defineProperty(document, 'body', { value: null, configurable: true });
    try {
      await expect(pending).resolves.toBe(false);
      expect(print).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(document, 'body', { value: originalBody, configurable: true });
    }
  });
});
