/**
 * File utilities for viewing, previewing, and opening dental case attachments & photos in the browser.
 *
 * ADV-07 / AUTH-08: an attachment's MIME type is stored metadata chosen by
 * whoever uploaded the file. Opening it as-is in a blob document would let an
 * HTML/SVG attachment run as a same-origin page with the app's storage (session
 * token included) reachable. Only media that cannot script is ever previewed;
 * everything else is forced through a download with an inert type.
 */

/** The only types that may be rendered in a top-level tab. No SVG, no HTML. */
const PREVIEWABLE_MIME = /^(image\/(png|jpe?g|gif|webp|bmp)|application\/pdf)$/i;

/** Schemes an attachment link may use. `javascript:`/`file:` are refused. */
const SAFE_URL_SCHEME = /^(https?:|blob:|data:)/i;

export const isPreviewableMime = (mime: string): boolean => PREVIEWABLE_MIME.test(mime);

export const isSafeFileUrl = (url: string | undefined | null): url is string =>
  !!url && SAFE_URL_SCHEME.test(url);

const openUrl = (url: string) => {
  const win = window.open(url, '_blank', 'noopener,noreferrer');
  if (!win) {
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
  }
};

const triggerDownload = (href: string, filename: string) => {
  const link = document.createElement('a');
  link.href = href;
  link.download = filename || 'document';
  link.rel = 'noopener noreferrer';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
};

/** Read a file into a data URL using the caller-provided (verified) type. */
export const readFileAsDataUrl = (file: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error('Unable to read file'));
    reader.onload = () => resolve(String(reader.result || ''));
    reader.readAsDataURL(file);
  });

const dataUrlToBlob = (dataUrl: string): Blob => {
  const comma = dataUrl.indexOf(',');
  const meta = comma >= 0 ? dataUrl.slice(0, comma) : dataUrl;
  const payload = comma >= 0 ? dataUrl.slice(comma + 1) : '';
  const mime = meta.match(/^data:([^;,]*)/i)?.[1] || 'application/octet-stream';
  const isBase64 = /;base64/i.test(meta);
  const bytes = isBase64
    ? Uint8Array.from(atob(payload), (c) => c.charCodeAt(0))
    : new TextEncoder().encode(decodeURIComponent(payload));
  return new Blob([bytes], { type: mime });
};

export const openFileInBrowser = async (
  fileUrl: string,
  filename: string = 'document',
  fileType: string = 'application/octet-stream'
): Promise<void> => {
  if (!fileUrl || !isSafeFileUrl(fileUrl)) return;

  try {
    // External links are not rendered in the app's origin.
    if (/^https?:/i.test(fileUrl)) {
      openUrl(fileUrl);
      return;
    }

    const blob = /^blob:/i.test(fileUrl) ? await (await fetch(fileUrl)).blob() : dataUrlToBlob(fileUrl);
    const mime = (blob.type || fileType || '').toLowerCase();

    if (isPreviewableMime(mime)) {
      openUrl(URL.createObjectURL(new Blob([blob], { type: mime })));
    } else {
      triggerDownload(URL.createObjectURL(new Blob([blob], { type: 'application/octet-stream' })), filename);
    }
  } catch (err) {
    console.warn('Unable to open file in browser tab directly:', err);
    // Downloading the original URL never navigates the app's origin.
    triggerDownload(fileUrl, filename);
  }
};
