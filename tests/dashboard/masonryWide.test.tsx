// @vitest-environment jsdom
/**
 * D-12 · "Make wide" reserved two columns but rendered one.
 *
 * `packColumns` already counts a wide panel against every column it spans, so
 * the neighbouring column was left with a hole - and the panel itself stayed
 * one column wide. The renderer must place the panel across the columns the
 * packer reserved.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { Masonry } from '../../src/components/dashboard/useMasonry';

afterEach(cleanup);

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  // The masonry reads the container width to decide its column count.
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1600);
  // Measured panel heights: the wide panel is the tallest, the rest are small.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const text = this.textContent ?? '';
    const height = text.includes('Wide panel') ? 400 : 100;
    return { height, width: 300, top: 0, left: 0, bottom: height, right: 300, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
  });
});

const wrapperOf = (text: string) => screen.getByText(text).parentElement as HTMLElement;

describe('D-12 · wide panels span their reserved columns', () => {
  it('gives the wide item a two-column grid span', () => {
    render(
      <Masonry
        items={[
          { key: 'wide', span: 2, children: <div>Wide panel</div> },
          { key: 'a', span: 1, children: <div>Panel A</div> },
          { key: 'b', span: 1, children: <div>Panel B</div> },
          { key: 'c', span: 1, children: <div>Panel C</div> },
        ]}
      />,
    );

    const wide = wrapperOf('Wide panel');
    // The shorthand is the contract: start line / span.
    const [colStart, colSpan] = wide.style.gridColumn.split('/').map((part) => part.trim());
    expect(colStart).toBe('1');
    expect(colSpan).toBe('span 2');
    // It occupies real rows: a positive span from the first row it can use.
    const [rowStart, rowSpan] = wide.style.gridRow.split('/').map((part) => part.trim());
    expect(Number(rowStart)).toBeGreaterThan(0);
    expect(Number(rowSpan.replace('span', '').trim())).toBeGreaterThan(0);

    // Narrow panels still occupy exactly one column.
    for (const text of ['Panel A', 'Panel B', 'Panel C']) {
      expect(wrapperOf(text).style.gridColumn).toMatch(/span 1/);
    }
  });

  it('never lets two panels share the same grid cell', () => {
    render(
      <Masonry
        items={[
          { key: 'wide', span: 2, children: <div>Wide panel</div> },
          { key: 'a', span: 1, children: <div>Panel A</div> },
          { key: 'b', span: 1, children: <div>Panel B</div> },
        ]}
      />,
    );
    const cells = ['Wide panel', 'Panel A', 'Panel B'].map((text) => {
      const el = wrapperOf(text);
      return `${el.style.gridColumn}|${el.style.gridRow}`;
    });
    expect(new Set(cells).size).toBe(cells.length);
  });
});
