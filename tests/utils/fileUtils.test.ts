// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { openFileInBrowser } from '../../src/utils/fileUtils';

/**
 * A data: URL stored in an attachment is active content under the app's own
 * origin once it is opened as a blob document. The opener must preview only
 * media that cannot script and force everything else to a download.
 */

const b64 = (s: string) => btoa(s);

let createdBlobs: Blob[] = [];
let opened: string[] = [];
let clicked: HTMLAnchorElement[] = [];

beforeEach(() => {
  createdBlobs = [];
  opened = [];
  clicked = [];
  let n = 0;
  // jsdom has no object URLs.
  (URL as unknown as { createObjectURL: (b: Blob) => string }).createObjectURL = (b: Blob) => {
    createdBlobs.push(b);
    return `blob:mock-${++n}`;
  };
  vi.spyOn(window, 'open').mockImplementation((url: string | URL | undefined) => {
    opened.push(String(url));
    return {} as Window;
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicked.push(this);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('openFileInBrowser never renders active content same-origin', () => {
  it('ADV-07: an HTML attachment is downloaded as octet-stream, not opened as a blob page', async () => {
    await openFileInBrowser(`data:text/html;base64,${b64('<script>alert(1)</script>')}`, 'evil.html', 'text/html');

    expect(opened).toEqual([]);
    expect(clicked).toHaveLength(1);
    expect(clicked[0].download).toBe('evil.html');
    expect(createdBlobs).toHaveLength(1);
    expect(createdBlobs[0].type).toBe('application/octet-stream');
  });

  it('ADV-07: an SVG attachment is not previewed', async () => {
    await openFileInBrowser(
      `data:image/svg+xml;base64,${b64('<svg onload="alert(1)"></svg>')}`,
      'logo.svg',
      'image/svg+xml'
    );

    expect(opened).toEqual([]);
    expect(clicked).toHaveLength(1);
    expect(createdBlobs[0].type).toBe('application/octet-stream');
  });

  it('AUTH-08: a PNG attachment still previews with its safe type', async () => {
    await openFileInBrowser(
      `data:image/png;base64,${b64('\x89PNG\r\n\x1a\n0000')}`,
      'xray.png',
      'image/png'
    );

    expect(clicked).toEqual([]);
    expect(opened).toEqual(['blob:mock-1']);
    expect(createdBlobs[0].type).toBe('image/png');
  });

  it('AUTH-08: a PDF proof still previews', async () => {
    await openFileInBrowser(`data:application/pdf;base64,${b64('%PDF-1.4')}`, 'receipt.pdf', 'application/pdf');
    expect(opened).toHaveLength(1);
    expect(createdBlobs[0].type).toBe('application/pdf');
  });

  it('refuses a javascript: URL entirely', async () => {
    await openFileInBrowser('javascript:alert(1)', 'evil.txt', 'text/plain');
    expect(opened).toEqual([]);
    expect(clicked).toEqual([]);
  });

  it('keeps ordinary external links working', async () => {
    await openFileInBrowser('https://example.com/doc.pdf', 'doc.pdf', 'application/pdf');
    expect(opened).toEqual(['https://example.com/doc.pdf']);
  });
});
