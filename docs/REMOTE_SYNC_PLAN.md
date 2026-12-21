# Remote Sync Architecture Plan

- **Goal:** users anywhere in the world work on the same dental-lab data from multiple devices, offline-first, with one organization owning all data.
- **Status:** planning document, no code yet.
- **Current app:** Tauri v2 + React 19 + TypeScript frontend; SQLite through sql.js persisted via IndexedDB/`syncCore`; Rust backend owns the SQLite file (`db_save_bytes`), the Jarvis key store and exports.
- **Read first:** `.planning/audits/2026-12-07/MASTER-REMEDIATION-PLAN.md`. Local persistence, permissions and money invariants must be fixed before sync ships, otherwise every device inherits those bugs.

## 1. Decisions already made

| Decision | Choice |
|---|---|
| Topology | Hub-and-spoke: cloud server is the shared authority, devices keep local copies |
| Tenancy | Single organization (one lab/company), multi-user, multi-device |
| Hosting | Cloud provider |
| Offline | Devices keep working with no network, sync later |
| Not chosen | Remote desktop, cloud backup only, multi-tenant SaaS |

Still open: cloud vendor and region, whether money actions require online, whether patient data may leave the country (see section 12).

## 2. Non-goals and explicit anti-patterns

- **Do not sync the raw SQLite file** (Dropbox/iCloud/SMB share on the DB). File-level replication has no conflict handling, corrupts the database on concurrent writers, and silently resurrects deleted rows. Sync rows/commands, not files.
- **Do not let the client be the money authority.** A device can be offline for days and its code can be tampered with; the server validates money invariants.
- **Do not reuse the current local role checks as the server's security model.** Local roles are a UI convenience; the server has its own authorization.
- **Do not sync tables 1:1 blindly.** Some entities replicate state (catalog, doctors), some replicate commands (payments, refunds, month close), some are server-generated (invoice numbers, audit events).

## 3. Architecture overview

```
┌─────────────────────────────┐        ┌──────────────────────────────────┐
│ Device A (Tauri desktop)    │        │ Device B (Tauri desktop)         │
│  React UI                   │        │  React UI                        │
│  AppContext                 │        │  AppContext                      │
│  local SQLite (sql.js/file)  │        │  local SQLite                    │
│  outbox / cursor / conflicts │        │  outbox / cursor / conflicts     │
│  Rust: HTTP, keychain, file  │        │  Rust: HTTP, keychain, file      │
└──────────────┬──────────────┘        └───────────────┬──────────────────┘
               │ HTTPS (mutations + deltas)              │
               ▼                                         ▼
        ┌───────────────────────────────────────────────────────┐
        │ Cloud: API service                                     │
        │  - auth / device enrollment / roles                    │
        │  - sync push/pull + idempotency                        │
        │  - money command handlers (server-authoritative)       │
        │  - conflict + audit log                                │
        ├───────────────────────────────────────────────────────┤
        │ Postgres (canonical), object storage (attachments),    │
        │ scheduled backups / PITR                               │
        └───────────────────────────────────────────────────────┘
```

- **Postgres** is the canonical store. The server owns users, roles, numbering, money validation and the audit trail.
- **Each device's SQLite** stays the working copy and offline cache. It is already the app's engine; we add three sync tables rather than replacing it.
- **Rust** performs HTTPS, token storage (OS keychain) and file writes. The webview never holds sync credentials, consistent with the existing key-custody rule.
- **Attachments** move to object storage through presigned URLs (also fixes audit `CASE-15`/`AUTH-08`: no base64 blobs in SQLite).

## 4. The core split: state replication vs command replication

| Entity class | Examples | Sync model | Conflict policy |
|---|---|---|---|
| Master data | doctors, labs, catalog, case types, shades | Row state + version | Server wins; edits are field-level if both changed different fields |
| Clinical workflow | case create/edit, notes, attachments, QC result | Mixed: fields as state, status changes as commands | State machine validated server-side; conflicting same-field edits go to a conflict inbox |
| Money | invoice issue/void, payments, receipts, refunds, credit notes, advance apply, month close | **Commands only** | Server-authoritative. Server rejects stale/invalid commands; client reconciles to canonical result |
| Numbering | invoice/case/receipt numbers | Server-generated | Never client-generated when online; offline blocks reserve ranges |
| Users/permissions | roles, clinic scopes, module locks | Server state | Server wins, never editable offline |
| Audit | audit events | Server-generated | Append-only |
| Settings | print, notification, AI provider config | Row state | Admin-only, server wins |

Rule of thumb: **if the entity moves money or legal documents, sync the intent (command) and let the server compute the state.** If it is reference data, sync the row.

## 5. Data model (server)

```sql
org(id, name, created_at)
app_user(id, org_id, email, name, role, is_active, ...)
device(id, org_id, user_id, name, public_key, last_seen_at, revoked_at)

-- canonical domain tables (invoices, payments, cases, ...) mirror the app's domain
-- every table carries: id, org_id, version, created_at, updated_at, updated_by, deleted_at

change_log(
  seq bigserial primary key,        -- global server cursor per org
  org_id, entity_type, entity_id,
  op,                              -- upsert | delete | command_result
  payload jsonb,
  server_version bigint,
  created_at timestamptz
)

mutation_log(                      -- idempotency: retries after timeouts are safe
  mutation_id uuid primary key,
  device_id, org_id, applied_at,
  result jsonb
)

audit_event(id, org_id, actor_id, device_id, action, entity_type, entity_id, before jsonb, after jsonb, at)
```

Client additions in SQLite:

```sql
sync_outbox(id, mutation_id, kind, entity_type, entity_id, base_version, payload,
            created_at, attempts, last_error, status)     -- pending|sent|rejected|conflict
sync_cursor(kind, value)                                   -- last applied server seq
sync_conflict(id, entity_type, entity_id, local_payload, server_payload, created_at, resolved_at)
device_meta(device_id, org_id, user_id, last_sync_at)
```

Every local write that is syncable appends to `sync_outbox` **in the same SQLite transaction** as the data write. If the app crashes between the two, the change is either fully queued or not made at all.

## 6. Protocol

```
POST /auth/login                  -> access + refresh token (or OIDC)
POST /devices/enroll              -> device_id, device token (one-time code from admin)
POST /devices/revoke              -> admin only

GET  /sync/bootstrap?schema=42    -> snapshot URL + cursor   (new/recovering device)
GET  /sync/changes?since=<seq>&limit=500
                                  -> [{seq, entity_type, entity_id, op, payload, version}], next
POST /sync/push                  -> { mutations: [{mutation_id, kind, entity_id, base_version, payload}] }
                                  -> per mutation: applied | rejected(stale) | conflict(server_payload) | error
POST /commands                   -> money/domain commands, same idempotency contract
POST /attachments/presign        -> upload/download URL
GET  /audit?entity=…             -> admin only
```

Protocol rules:

1. **Idempotency:** every mutation has a client UUID; the server stores results and replays them on retry. Network timeouts never duplicate a payment.
2. **Ordering:** pull applies changes in `seq` order inside one transaction, then advances the cursor. A crash mid-apply replays from the last cursor.
3. **Optimistic concurrency:** push carries `base_version`; a stale write is rejected with the current server row, never silently merged.
4. **Bootstrap:** a new or repaired device downloads a server-built snapshot, then deltas. This also becomes the disaster-recovery path when a local DB is corrupt.
5. **Schema negotiation:** client sends `schema_version`; the server has a min/max supported window and refuses incompatible clients with a clear "update the app" message.
6. **Bounded payloads:** 500 rows / 1 MB per batch, gzip, backoff with jitter. A hostile or huge payload is rejected server-side.
7. **Server time only:** ordering uses server timestamps and sequence numbers. Client clocks are data, never ordering keys (the audit already found mixed timestamp encodings, `DATA-14`/`ML-10`).

## 7. Offline behavior

- The app keeps working for days offline; the outbox grows and retries with exponential backoff (this is the failure path the audit found unhandled in `DATA-01`).
- On reconnect: push outbox in order, pull deltas, then reconcile.
- Conflicts appear in an inbox with a field diff (local vs server), never a silent overwrite. Money conflicts are resolved by the server's canonical result and shown as an explanation, not a merge choice.
- A device that has not synced for longer than the server's retention window must re-bootstrap from a snapshot.
- Sensitive actions can require online: month close, refunds, permission changes, credit notes. Decide this explicitly (section 12).

## 8. Security and privacy

- TLS only; API behind a WAF/rate limit.
- OIDC or managed auth; short-lived access tokens; refresh token + device key in the OS keychain through Rust.
- Server-side RBAC and row scoping by `org_id` (and clinic scope), independent of the client's claims.
- Device enrollment + revocation list; a stolen laptop can be cut off.
- Encryption at rest: Postgres/storage provider encryption, plus SQLCipher for the local database (currently absent, audit `AUTH-11`/`DATA-20`).
- Minimize PHI in logs and error reports; redact patient names in telemetry.
- Audit every write with actor, device, before/after.
- Backups: Postgres PITR + object-storage versioning; quarterly restore drill.

## 9. Compatibility with the current codebase

| Existing piece | Role in the new system |
|---|---|
| `src/db/syncCore.ts` | Extend from collections→SQLite to outbox/inbox; keep the per-table rebuild but make it savepoint-isolated |
| `src/db/persistence.ts` | Local save path; add sync tables to the schema/migrations |
| `src/db/migrations.ts` | Local schema migrations; sync payload DTOs are versioned separately from raw tables |
| `src-tauri/src/lib.rs` (`db_save_bytes`) | Local file safety fixes first (`RB-02`); add HTTP command(s) and token storage |
| `src/context/AppContext.tsx` | UI reads local data; money actions call server commands when online, queue when offline |
| `src/services/permissions.ts` | Keep for offline UI; server duplicates the rules authoritatively |
| `src/services/ledgerDomain.ts`, `financeDomain.ts` | Port/share the money rules into the server package; the server needs its own tested copy |

The frontend can keep sql.js; sync runs in the same TypeScript layer that already owns persistence. Rust only does network + secrets. If the sql.js/IndexedDB architecture is ever replaced with native SQLite over IPC, sync gets easier, but that is a separate project.

## 10. Implementation phases

| Phase | Deliverable | Exit criteria | Est. |
|---|---|---|---|
| S0 | Local remediation Phases 0-3 from the audit plan | S0/S1 local data, money and permission bugs closed | as planned |
| S1 | Cloud skeleton: Postgres, API, auth, device enrollment, admin console | A device can log in and is registered/revoked | 1-2 wk |
| S2 | Encrypted cloud backup + bootstrap snapshot | Restore a wiped device from the server | 1-2 wk |
| S3 | Pull replication for master data (doctors, catalog, labs) | Two devices converge read-only | 2-3 wk |
| S4 | Push for low-risk entities + conflict inbox | Concurrent edits visible and resolvable | 3-4 wk |
| S5 | Money commands server-authoritative (invoice, payment, refund, credit, close) | Server invariant tests + two-device money scenario | 4-6 wk |
| S6 | Attachments to object storage, audit console, role/clinic scope from server | Full round-trip on a real dataset | 2-3 wk |
| S7 | Hardening: partitions, duplicate delivery, clock skew, schema upgrade mid-sync, load test, DR drill | Chaos suite green | 2-3 wk |

Total: roughly 14-20 engineer-weeks for a robust v1 with one or two developers. A managed platform (Supabase for Postgres/Auth/Storage) removes 2-4 weeks of infrastructure work but not the domain work.

## 11. Testing strategy

- **Two-device simulation harness** in CI: edit concurrently, cut the network, reorder and duplicate messages, reconnect, assert convergence.
- **Server invariant tests** (shared with the local domain tests): wallet conservation, invoice balance, journal balance, idempotent commands.
- **Fault injection:** crash between local write and outbox append; crash mid-pull; expired token; revoked device; schema mismatch; server 500 mid-batch.
- **Security tests:** a device cannot read another org's rows, a stale token cannot push, a tampered payload is rejected.
- **Load:** 50k cases, 500k journal rows, 20 devices; measure sync latency and server query plans.
- **Restore drill:** server snapshot → new device → data equal.

## 12. Open decisions to settle before S1

1. **Cloud vendor and region:** Supabase / AWS / Azure / Cloudflare. Pick the region nearest the main lab; users worldwide connect over HTTPS.
2. **Online-only actions:** which money actions (refund, month close, credit note, permission change) must require connectivity? Default recommendation: all destructive or authority-changing money actions.
3. **Data residency and compliance:** patient data may be health data. Confirm HIPAA/GDPR/local rules, sign the provider agreements, and decide whether field-level encryption or a regional deployment is required.
4. **Who hosts and administers:** the lab needs an admin console and a named owner for users, devices and backups.
5. **SQLCipher now or later:** local DB encryption is currently missing; doing it with the sync work is cheaper than later.
6. **Server-side money rules:** share the TypeScript domain package with the server, or reimplement and port the tests? Sharing is faster but couples releases.

## 13. Recommended first step

Finish the local audit remediation (Phases 0-3), then start S1 with a **backup + bootstrap** slice: it proves auth, device enrollment, storage and restore end-to-end without touching money sync. Sync the money only after the server owns tested invariants.
