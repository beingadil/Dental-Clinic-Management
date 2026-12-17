import { describe, it, expect, beforeEach, vi } from 'vitest';

/**
 * The Drive transport is one thin layer over the Rust commands, so `invoke`
 * is the whole boundary. What matters here: a name is resolved to the Drive
 * file ID the download/delete commands actually take, the listing is cached
 * (one Drive call per cycle, not one per object), and the bytes cross the IPC
 * boundary in the commands' base64 shape.
 */
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

import { invoke } from '@tauri-apps/api/core';
import { createGdriveSyncTransport } from '../../src/services/gdriveSyncTransport';

const mockedInvoke = vi.mocked(invoke);

/** What the Rust commands answer, mutable per test. */
const drive = {
  files: [] as Array<{ id: string; name: string }>,
  downloaded: 'AQID', // bytes [1, 2, 3]
};

beforeEach(() => {
  drive.files = [
    { id: 'file-pkg', name: 'dev-a-0-7.dsync' },
    { id: 'file-manifest', name: 'dev-a.applied.json' },
  ];
  drive.downloaded = 'AQID';
  mockedInvoke.mockReset();
  mockedInvoke.mockImplementation(async (command: string, args?: any) => {
    switch (command) {
      case 'gdrive_list':
        return { files: drive.files.map((file) => ({ ...file, size: 1, updated: '' })) };
      case 'gdrive_upload':
        return { id: 'uploaded-id', name: args.name, size: 3 };
      case 'gdrive_download':
        return { bytes_b64: drive.downloaded };
      case 'gdrive_delete':
        return undefined;
      default:
        throw new Error(`unexpected command ${command}`);
    }
  });
});

describe('the Google Drive sync transport', () => {
  it('uploads a sealed package as base64 through gdrive_upload', async () => {
    const transport = createGdriveSyncTransport();

    await transport.upload('dev-a-8-9.dsync', new Uint8Array([1, 2, 3]));

    expect(mockedInvoke).toHaveBeenCalledWith('gdrive_upload', {
      name: 'dev-a-8-9.dsync',
      bytesB64: 'AQID',
    });
  });

  it('lists object names from the sync family of the shared folder', async () => {
    const transport = createGdriveSyncTransport();

    expect(await transport.list()).toEqual(['dev-a-0-7.dsync', 'dev-a.applied.json']);
    // One folder serves backups and sync; `kind` asks for the sync family.
    expect(mockedInvoke).toHaveBeenCalledWith('gdrive_list', { kind: 'sync' });
  });

  it('resolves a name to its file id before downloading, from a cached listing', async () => {
    const transport = createGdriveSyncTransport();

    const bytes = await transport.download('dev-a-0-7.dsync');
    expect(bytes).toEqual(new Uint8Array([1, 2, 3]));
    // The download command takes an id, never a name.
    expect(mockedInvoke).toHaveBeenCalledWith('gdrive_download', { fileId: 'file-pkg' });

    // A second name resolves from the same cache: no second Drive listing.
    drive.downloaded = 'BAU='; // bytes [4, 5]
    await transport.download('dev-a.applied.json');
    expect(mockedInvoke).toHaveBeenCalledWith('gdrive_download', { fileId: 'file-manifest' });
    expect(mockedInvoke.mock.calls.filter(([command]) => command === 'gdrive_list')).toHaveLength(1);
  });

  it('resolves a name to its file id before deleting', async () => {
    const transport = createGdriveSyncTransport();

    await transport.remove('dev-a-0-7.dsync');

    expect(mockedInvoke).toHaveBeenCalledWith('gdrive_delete', { fileId: 'file-pkg' });
  });

  it('refreshes a stale cache when a name is not in the listing', async () => {
    const transport = createGdriveSyncTransport();
    await transport.list(); // cache without the peer's new package

    drive.files.push({ id: 'file-new', name: 'dev-b-3-4.dsync' });
    await transport.download('dev-b-3-4.dsync');

    expect(mockedInvoke).toHaveBeenCalledWith('gdrive_download', { fileId: 'file-new' });
  });

  it('fails loudly for a name Drive does not have', async () => {
    const transport = createGdriveSyncTransport();

    await expect(transport.download('missing.dsync')).rejects.toThrow(/not in Google Drive/);
  });
});
