// @vitest-environment jsdom
import { describe, it, expect, afterEach, beforeAll, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';

/* jsdom's Blob has no arrayBuffer(); real browsers (WebView2) do. */
beforeAll(() => {
  if (typeof Blob.prototype.arrayBuffer !== 'function') {
    Blob.prototype.arrayBuffer = function (this: Blob) {
      return new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(this);
      });
    };
  }
});

/**
 * Attachments are persisted as base64 inside the synced SQLite row, so the
 * upload gate must refuse oversized files and anything whose content is not a
 * known-safe type - regardless of what the browser says the file is.
 */

const addCaseAttachment = vi.fn();
const deleteCaseAttachment = vi.fn();

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    caseAttachments: {},
    addCaseAttachment,
    deleteCaseAttachment,
    user: { id: 'u1', name: 'Tester', role: 'Super Admin' },
  }),
};
  return {
    ...__app,
    useAppData: __app.useAppData ?? __app.useApp,
    useAppCases: __app.useAppCases ?? __app.useAppData ?? __app.useApp,

    useAppBilling: __app.useAppBilling ?? __app.useAppData ?? __app.useApp,

    useAppLabs: __app.useAppLabs ?? __app.useAppData ?? __app.useApp,

    useAppNotifications: __app.useAppNotifications ?? __app.useAppData ?? __app.useApp,

    useAppAudit: __app.useAppAudit ?? __app.useAppData ?? __app.useApp,

    useAppCascade: __app.useAppCascade ?? __app.useAppData ?? __app.useApp,

    useAppSettings: __app.useAppSettings ?? __app.useAppData ?? __app.useApp,

    useAppAuth: __app.useAppAuth ?? __app.useApp,
    useAppActions: __app.useAppActions ?? __app.useApp,
    useAppUi: __app.useAppUi ?? __app.useApp,
    useAppToast: __app.useAppToast ?? __app.useApp,
  };
});

import { CaseAttachmentsPanel } from '../../src/components/cases/CaseAttachmentsPanel';

const fileInput = (container: HTMLElement) => container.querySelector('input[type="file"]') as HTMLInputElement;

const upload = (container: HTMLElement, file: File) => {
  const input = fileInput(container);
  Object.defineProperty(input, 'files', { value: [file], configurable: true });
  fireEvent.change(input);
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('CaseAttachmentsPanel upload gate (CASE-15 / AUTH-08 / ADV-08)', () => {
  it('refuses an oversized file and never stores it', async () => {
    const { container } = render(<CaseAttachmentsPanel caseId="case-1" />);
    upload(container, new File([new Uint8Array(6 * 1024 * 1024)], 'huge.png', { type: 'image/png' }));

    await waitFor(() => expect(screen.getByText(/limit is 5 MB/i)).toBeTruthy());
    expect(addCaseAttachment).not.toHaveBeenCalled();
  });

  it('refuses HTML content disguised as a PNG', async () => {
    const { container } = render(<CaseAttachmentsPanel caseId="case-1" />);
    upload(container, new File(['<!DOCTYPE html><script>alert(1)</script>'], 'photo.png', { type: 'image/png' }));

    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy());
    expect(addCaseAttachment).not.toHaveBeenCalled();
  });

  it('refuses a file with an empty MIME type and unknown content', async () => {
    const { container } = render(<CaseAttachmentsPanel caseId="case-1" />);
    upload(container, new File(['<html><script>alert(1)</script></html>'], 'payload', { type: '' }));

    await waitFor(() => expect(screen.getByRole('status')).toBeTruthy());
    expect(addCaseAttachment).not.toHaveBeenCalled();
  });

  it('stores a real image with its sniffed type', async () => {
    const { container } = render(<CaseAttachmentsPanel caseId="case-1" />);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);
    upload(container, new File([png], 'xray.png', { type: 'image/png' }));

    await waitFor(() => expect(addCaseAttachment).toHaveBeenCalledTimes(1));
    const [caseId, attachment] = addCaseAttachment.mock.calls[0];
    expect(caseId).toBe('case-1');
    expect(attachment.file_type).toBe('image/png');
    expect(attachment.filename).toBe('xray.png');
    expect(String(attachment.file_url)).toMatch(/^data:image\/png;base64,/);
  });
});
