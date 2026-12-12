# Google Cloud Storage backup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An operator can upload a sealed `.dentalbackup` to their own Google Cloud Storage bucket, restore it on another laptop signed into the same Google account, and have backups upload automatically on app close and after the daily backup.

**Architecture:** Google OAuth 2.0 device flow (user clicks Connect, enters a code at google.com/device) yields a refresh token that Rust seals at rest with DPAPI. Rust talks to the OAuth and GCS JSON APIs with `reqwest` (already a dependency) and never hands a credential to the webview. The frontend builds the existing sealed backup package and asks Rust to upload/list/download it. Restore reuses the existing password-protected restore pipeline.

**Tech Stack:** Rust (Tauri commands, reqwest, serde, DPAPI via the existing Jarvis key-store pattern), TypeScript/React, the existing backupService and safetySnapshotStore, Vitest.

## Global Constraints

- Credentials (refresh/access tokens, client secret) are stored ONLY in Rust, sealed with DPAPI; the webview receives at most `{ connected, email }`. Never in localStorage or the SQLite settings store.
- What leaves the machine is the already-encrypted `.dentalbackup`; no plaintext database bytes are ever uploaded.
- All network calls are bounded (30 s timeout) and failure-tolerant: a failed upload must never block app close for more than 15 s or lose data (the local database stays authoritative).
- Bucket stays private; the app never creates public objects or ACLs.
- Keep the newest 30 cloud backups; pruning is best-effort and never deletes the object just uploaded.
- The OAuth client is public: its client id may be entered in settings, its secret (if the client type requires one) lives in the sealed store.
- Restore is explicit (never automatic) and goes through the existing password + undo path.

---

### Task 1: Rust - sealed Google credential store and the device-flow commands

**Files:**
- Create: `src-tauri/src/gcs_backup.rs`
- Modify: `src-tauri/src/lib.rs` (register the commands)

**Interfaces:**
- Consumes: the DPAPI seal/unseal pattern in `src-tauri/src/jarvis_ai.rs` (reuse `pub(crate)` helpers if exported; otherwise a local copy of the CryptProtectData/CryptUnprotectData calls).
- Produces (commands):
  - `gcs_connect_start({ client_id }) -> { device_code, user_code, verification_url, expires_in, interval }`
  - `gcs_connect_poll({ client_id, device_code }) -> { status: "pending" | "connected" }`
  - `gcs_status() -> { connected: boolean }`
  - `gcs_disconnect() -> ()`
  - Internal pure helpers, unit-tested: `device_form(client_id)`, `token_form(client_id, device_code)`, `refresh_form(client_id, refresh_token)`, `expiry_from(now, expires_in)`, `parse_token_response(json) -> { access_token, refresh_token, expires_in }`.

- [ ] **Step 1: Write the failing Rust tests**

```rust
#[test]
fn the_device_code_request_names_the_storage_scope() {
    let form = device_form("abc.apps.googleusercontent.com");
    assert!(form.contains("client_id=abc.apps.googleusercontent.com"));
    assert!(form.contains("scope=devstorage.read_write"));
}

#[test]
fn a_token_response_keeps_the_refresh_token_and_an_expiry() {
    let json = r#"{"access_token":"ya29","refresh_token":"1//r","expires_in":3599}"#;
    let token = parse_token_response(json).unwrap();
    assert_eq!(token.refresh_token.as_deref(), Some("1//r"));
    assert_eq!(expiry_from(1_000, token.expires_in), 1_000 + 3_599_000 - 60_000);
}
```

- [ ] **Step 2: Run them and confirm they fail**

Run: `cd src-tauri; cargo test --lib gcs_backup`
Expected: FAIL - module/commands do not exist.

- [ ] **Step 3: Implement the module**

- Sealed store file: app data dir `gcs-credentials.bin` (DPAPI-sealed JSON `{ client_id, client_secret?, refresh_token?, access_token?, expires_at?, email? }`), written atomically with the same tmp+rename discipline as `auth_index_save`, in the directory already hardened by `dir_guard::harden_private_dir`.
- `gcs_connect_start`: POST `https://oauth2.googleapis.com/device/code` with `client_id` and `scope=https://www.googleapis.com/auth/devstorage.read_write`.
- `gcs_connect_poll`: POST `https://oauth2.googleapis.com/token` with the device code grant; `authorization_pending`/`slow_down` map to `pending`; a token response is sealed (with its refresh token) and returns `connected`.
- Access-token reuse and refresh: `access_token()` helper - if `expires_at` is in the future return the cached token, else refresh with the sealed refresh token and re-seal.
- `gcs_disconnect` deletes the sealed file.
- Register all four commands in `invoke_handler`.

- [ ] **Step 4: Run the tests and the whole Rust suite**

Run: `cd src-tauri; cargo test --lib`
Expected: PASS (the existing 50 + the new ones).

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/gcs_backup.rs src-tauri/src/lib.rs
git commit -m "feat(cloud): Google device-flow sign-in with a sealed credential store"
```

---

### Task 2: Rust - the GCS object commands

**Files:**
- Modify: `src-tauri/src/gcs_backup.rs`
- Test: the same module's `#[cfg(test)]`

**Interfaces:**
- Consumes: `access_token()` from Task 1.
- Produces (commands):
  - `gcs_check_bucket({ bucket }) -> { ok: boolean, message: string }`
  - `gcs_upload({ bucket, object, bytes_b64 }) -> { name, size }`
  - `gcs_list({ bucket, prefix }) -> { objects: [{ name, size, updated }] }`
  - `gcs_download({ bucket, object }) -> { bytes_b64 }`
  - `gcs_delete({ bucket, object }) -> ()`
  - Pure helpers, unit-tested: `object_url(bucket, object) -> String` (percent-encodes the object name), `backup_object_name(device, at) -> String`.

- [ ] **Step 1: Write the failing tests**

```rust
#[test]
fn object_names_sort_by_time_and_stay_inside_the_lab_prefix() {
    let name = backup_object_name("workshop-pc", "2026-12-12T18:04:05Z");
    assert_eq!(name, "dental-backups/workshop-pc/2026-12-12T18-04-05Z.dentalbackup");
}

#[test]
fn an_object_name_is_encoded_for_the_url() {
    assert_eq!(
        object_url("my-bucket", "dental-backups/a b/c.dentalbackup"),
        "https://storage.googleapis.com/storage/v1/b/my-bucket/o/dental-backups%2Fa%20b%2Fc.dentalbackup"
    );
}
```

- [ ] **Step 2: Run and confirm they fail**

Run: `cd src-tauri; cargo test --lib gcs_backup`
Expected: FAIL - helpers missing.

- [ ] **Step 3: Implement**

- Upload: POST `https://storage.googleapis.com/upload/storage/v1/b/{bucket}/o?uploadType=media&name={encoded}` with `Authorization: Bearer …`.
- List: GET `.../storage/v1/b/{bucket}/o?prefix=…` and map `items[]` to `{ name, size, updated }`.
- Download: GET `.../storage/v1/b/{bucket}/o/{encoded}?alt=media` and base64-encode.
- Delete: DELETE the object URL.
- Every command maps HTTP status to a readable message ("The bucket does not exist or this account cannot see it (404)."), never returning raw JSON errors.
- Reject empty bucket/object names and a `..` path segment before any request.

- [ ] **Step 4: Run the tests**

Run: `cd src-tauri; cargo test --lib`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src-tauri/src/gcs_backup.rs
git commit -m "feat(cloud): GCS upload/list/download/delete commands over the sealed token"
```

---

### Task 3: Frontend service - config, upload, list, restore, retention

**Files:**
- Create: `src/services/cloudBackup.ts`
- Test: `tests/services/cloudBackup.test.ts`

**Interfaces:**
- Consumes: the Rust commands above (mocked in tests), `createBackup`/`serializeBackup` from `backupService`, `settingsRepo`.
- Produces:
  - `interface CloudBackupConfig { bucket: string; clientId: string; autoUpload: boolean }`
  - `loadCloudBackupConfig(): CloudBackupConfig`, `saveCloudBackupConfig(patch: Partial<CloudBackupConfig>): CloudBackupConfig`
  - `connectGoogle(): Promise<{ userCode: string; verificationUrl: string }>` (starts the flow and polls in the background until connected or expired)
  - `disconnectGoogle(): Promise<void>`
  - `isCloudConnected(): Promise<boolean>`
  - `uploadBackupNow(reason: 'manual' | 'scheduled' | 'close'): Promise<{ ok: boolean; detail: string }>`
  - `listCloudBackups(): Promise<{ name: string; size: number; updated: string }[]>`
  - `downloadCloudBackup(name: string): Promise<string>` (returns the .dentalbackup JSON text)
  - `pruneCloudBackups(keep = 30): Promise<void>`
  - `CLOUD_RETENTION = 30`

- [ ] **Step 1: Write the failing tests**

```ts
// tests/services/cloudBackup.test.ts
import { describe, it, expect, vi, beforeEach } from 'vitest';

const state = vi.hoisted(() => ({ connected: true, uploaded: [] as any[], listed: [] as any[], deleted: [] as string[] }));
vi.mock('../../src/db/repos', () => ({
  settingsRepo: {
    get: () => null,
    set: () => {},
  },
}));
vi.mock('../../src/services/backupService', () => ({
  createBackup: async () => ({ manifest: { table_counts: {} }, database_b64: 'AA==' }),
  serializeBackup: () => '{"manifest":{},"database_b64":"AA=="}',
}));
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: any) => {
    if (cmd === 'gcs_upload') { state.uploaded.push(args); return { name: args.object, size: 1 }; }
    if (cmd === 'gcs_list') return { objects: state.listed };
    if (cmd === 'gcs_delete') { state.deleted.push(args.object); return null; }
    if (cmd === 'gcs_status') return { connected: state.connected };
    return null;
  }),
}));

import { uploadBackupNow, pruneCloudBackups, CLOUD_RETENTION } from '../../src/services/cloudBackup';

describe('cloud backup', () => {
  it('uploads the sealed package under a timestamped object name', async () => {
    const result = await uploadBackupNow('manual');
    expect(result.ok).toBe(true);
    expect(state.uploaded[0].object).toMatch(/^dental-backups\/.+\/\d{4}-\d{2}-\d{2}T.+\.dentalbackup$/);
  });

  it('keeps the newest CLOUD_RETENTION objects and never the one just uploaded', async () => {
    state.listed = Array.from({ length: CLOUD_RETENTION + 5 }, (_, i) => ({ name: `b-${i}.dentalbackup`, size: 1, updated: String(i) }));
    await pruneCloudBackups();
    expect(state.deleted).toHaveLength(5);
  });
});
```

- [ ] **Step 2: Run and confirm they fail**

Run: `npx vitest run tests/services/cloudBackup.test.ts`
Expected: FAIL - module missing.

- [ ] **Step 3: Implement**

- Config in `settingsRepo` (`cloud_backup` / `config`); nothing secret in it.
- `uploadBackupNow`: build the package once (`createBackup`), name it from the device label in the config (default: the lab name from branding) and the ISO time, invoke `gcs_upload`, then `pruneCloudBackups()` best-effort. A locked session returns `{ ok: false, detail: 'Sign in to upload a backup.' }` rather than throwing.
- `connectGoogle`: invoke `gcs_connect_start`, then poll `gcs_connect_poll` every `interval` seconds until `connected`, the code expires, or the caller stops.
- `downloadCloudBackup` returns the text; the UI feeds it to the existing `handleSelectRestoreFile`.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run tests/services/cloudBackup.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/services/cloudBackup.ts tests/services/cloudBackup.test.ts
git commit -m "feat(cloud): frontend cloud-backup service with retention"
```

---

### Task 4: Settings UI - the cloud card and restore-from-cloud

**Files:**
- Modify: `src/components/settings/BackupTab.tsx`
- Test: `tests/components/cloudBackupCard.test.tsx`
- Modify: `docs/SMOKE_TEST_CHECKLIST.md` (the manual Google setup steps)

**Interfaces:**
- Consumes: everything from Task 3.
- Produces: a "Cloud backup (Google Cloud Storage)" card with: Connect/Disconnect (showing the user code and a link while connecting), a Bucket input, an OAuth client id input, an "Upload when closing" toggle, "Upload now", and the last result. A "Restore from cloud" button in the restore card opens a list (date, device, size) whose rows download and feed the existing restore pending-state.

- [ ] **Step 1: Write the failing component test**

```tsx
// tests/components/cloudBackupCard.test.tsx
import { render, screen, fireEvent } from '@testing-library/react';
// mock ../../src/services/cloudBackup: connected, list of two backups
it('lists cloud backups and hands the chosen one to the restore flow', async () => {
  render(<BackupTab />);
  fireEvent.click(await screen.findByText('Restore from cloud'));
  expect(await screen.findByText(/workshop-pc/)).toBeTruthy();
  fireEvent.click(screen.getAllByText('Restore this backup')[0]);
  // the restore confirmation block appears with the package's users
});
```

- [ ] **Step 2: Run and confirm it fails**

Run: `npx vitest run tests/components/cloudBackupCard.test.tsx`
Expected: FAIL - no cloud card.

- [ ] **Step 3: Implement the card**

- Nothing renders the connect flow when not connected except the button; while connecting, show `Enter ABCD-EFGH at google.com/device`.
- Bucket/client-id fields save on blur through `saveCloudBackupConfig`.
- "Upload now" runs `uploadBackupNow('manual')` and reports through the tab's existing transient message.
- Restore-from-cloud reuses `handleSelectRestoreFile` by wrapping the downloaded text in a `File` (`new File([text], name, { type: 'application/json' })`).

- [ ] **Step 4: Run the test**

Run: `npx vitest run tests/components/cloudBackupCard.test.tsx`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/components/settings/BackupTab.tsx tests/components/cloudBackupCard.test.tsx docs/SMOKE_TEST_CHECKLIST.md
git commit -m "feat(cloud): Settings card for Google Cloud Storage backups and cloud restore"
```

---

### Task 5: Automatic upload on close and after the scheduled backup

**Files:**
- Modify: `src/db/persistence.ts` (the `onCloseRequested` handler, ~line 793)
- Modify: `src/services/backupScheduler.ts` (`runScheduledBackup`, line 111)
- Modify: `src/main.tsx` (register the close task)
- Test: `tests/db/closeTasks.test.ts`, `tests/services/backupScheduler.test.ts`

**Interfaces:**
- Produces: `registerCloseTask(task: () => Promise<void>): void` in `persistence.ts` - tasks run in order after `flushNow()`, each bounded by 5 s, and a failing task never prevents the window from closing.

- [ ] **Step 1: Write the failing tests**

```ts
// tests/db/closeTasks.test.ts
it('runs a registered close task after the flush and survives its failure', async () => {
  const order: string[] = [];
  registerCloseTask(async () => { order.push('first'); });
  registerCloseTask(async () => { order.push('second'); throw new Error('network down'); });
  registerCloseTask(async () => { order.push('third'); });
  await runCloseTasks();
  expect(order).toEqual(['first', 'second', 'third']);
});
```

- [ ] **Step 2: Run and confirm they fail**

Run: `npx vitest run tests/db/closeTasks.test.ts`
Expected: FAIL - `registerCloseTask` missing.

- [ ] **Step 3: Implement**

- `persistence.ts`: `const closeTasks: Array<() => Promise<void>> = []`, `registerCloseTask`, `runCloseTasks` (sequential, 5 s per task via `Promise.race`, errors logged and skipped). The `onCloseRequested` handler awaits `runCloseTasks()` after `flushNow()` inside the existing 3 s bound - raise that bound to 3 s + 5 s per task, capped at 20 s.
- `main.tsx`: `registerCloseTask(async () => { if (config.autoUpload) await uploadBackupNow('close'); })`.
- `backupScheduler.ts`: after a successful desktop backup, `if (loadCloudBackupConfig().autoUpload) void uploadBackupNow('scheduled')` (not awaited; the scheduler must not fail over the network).

- [ ] **Step 4: Run the tests**

Run: `npx vitest run tests/db/closeTasks.test.ts tests/services/backupScheduler.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/db/persistence.ts src/services/backupScheduler.ts src/main.tsx tests/db/closeTasks.test.ts tests/services/backupScheduler.test.ts
git commit -m "feat(cloud): upload the backup on close and after the daily backup"
```

---

### Task 6: Release notes, version, and the manual Google setup doc

**Files:**
- Modify: `CHANGELOG.md`, `docs/PROJECT_STATUS.md`, `docs/DATABASE.md`
- Modify: `package.json`, `package-lock.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`, `src-tauri/tauri.conf.json` (next minor)

- [ ] **Step 1:** Document in `docs/DATABASE.md`: the object layout, retention, what is uploaded (ciphertext + public auth index), and the one-time Google setup (project, enable Cloud Storage, create an OAuth client of type "TV and limited input device", create a private bucket, enter the client id + bucket in Settings).
- [ ] **Step 2:** Add the changelog entry and bump the version.
- [ ] **Step 3:** Run `npm run lint` (the version guard) and commit.
