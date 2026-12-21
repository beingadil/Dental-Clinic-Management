// @vitest-environment jsdom
/**
 * CASE-10 · the two halves the RBAC wave left open.
 *
 * 1. Note and attachment DELETIONS removed clinical data with no audit row:
 *    the only trace that a note or a scan ever existed was the row being
 *    removed. A deletion now has to name what it removed.
 * 2. The seven case-entity commands guarded with `user && !can(...)`, which
 *    skips the check when there is no signed-in user (AUTH-18 shape). Silence
 *    must be a denial: with `user = null` nothing may be written.
 *
 * The service layer is the enforcement point; these tests drive the real
 * AppContext commands, not copies of their logic.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { render, cleanup, act, waitFor } from '@testing-library/react';
import React from 'react';
import initSqlJs from 'sql.js';
import { SqliteEngine } from '../../src/db/engine';
import { setDatabase } from '../../src/db/core';
import { MIGRATIONS } from '../../src/db/migrations';
import { casesRepo, labsRepo, usersRepo, caseNotesRepo, attachmentsRepo } from '../../src/db/repos';
import type { UserProfile } from '../../src/types';

const authState = vi.hoisted(() => ({ user: null as unknown as UserProfile | null }));

vi.mock('../../src/context/hooks/useAuthDomain', async () => {
  const React = await import('react');
  return {
    useAuthDomain: (deps: { setUser: (u: UserProfile | null) => void }) => {
      React.useEffect(() => {
        deps.setUser(authState.user);
      }, [deps.setUser]);
      return {
        createInitialAdmin: async () => {},
        login: async () => true,
        logout: () => {},
        addUser: async () => undefined,
        updateUser: () => {},
        deleteUser: () => {},
        changePassword: async () => ({ success: false, message: '' }),
        setUserPermissions: () => {},
        setUserClinicScope: () => {},
        getBackupData: () => ({}),
        wipeAllData: () => {},
      };
    },
  };
});

import { AppProvider, useApp } from '../../src/context/AppContext';

const userWith = (permissions: string[]): UserProfile =>
  ({
    id: 'u-case-audit',
    name: 'Case Audit Fixture',
    username: 'caseaudit',
    email: 'caseaudit@localhost',
    role: 'Custom Role',
    permissions,
    isSuperAdmin: false,
  }) as unknown as UserProfile;

let engine: SqliteEngine;
type App = ReturnType<typeof useApp>;
let latest: App | null = null;

const Probe: React.FC = () => {
  latest = useApp();
  return null;
};

const app = (): App => {
  if (!latest) throw new Error('AppProvider did not render');
  return latest;
};

const AUDIT_CASE = 'case-audit-target';
const RO_CASE = 'case-ro-target';
const NULL_CASE = 'case-null-target';
const NULL_ARCHIVED = 'case-null-archived';

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS);
  setDatabase(engine);

  labsRepo.insert({ id: 'lab-audit', name: 'Audit Clinic', doctor_name: 'Dr Audit' });
  usersRepo.insert({
    id: 'u-case-audit',
    username: 'caseaudit',
    email: 'caseaudit@localhost',
    name: 'Case Audit Fixture',
    role: 'Custom Role',
    password_hash: 'x',
    password_salt: 'y',
  });

  const baseCase = {
    lab_id: 'lab-audit',
    lab_name: 'Audit Clinic',
    case_type_id: 'ct-audit',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr Audit',
    selected_teeth: [11],
    shade: 'A2',
    delivery_date: '2026-12-20',
    received_date: '2026-12-01',
    priority: 'normal',
    price: 1000,
    discount: 0,
    final_price: 1000,
    status: 'received',
  } as const;

  casesRepo.insert({ ...baseCase, id: AUDIT_CASE, case_number: 'DS-8101', archived_at: null });
  casesRepo.insert({ ...baseCase, id: RO_CASE, case_number: 'DS-8102', archived_at: null });
  casesRepo.insert({ ...baseCase, id: NULL_CASE, case_number: 'DS-8103', archived_at: null });
  casesRepo.insert({ ...baseCase, id: NULL_ARCHIVED, case_number: 'DS-8104', archived_at: '2026-12-01 10:00' });

  caseNotesRepo.insert({ case_id: RO_CASE, note_text: 'Read-only note must survive', author: 'Seed' });
  caseNotesRepo.insert({ case_id: NULL_CASE, note_text: 'Null-user note must survive', author: 'Seed' });

  const attachment = (id: string, caseId: string, filename: string) => ({
    id,
    entity_type: 'case',
    entity_id: caseId,
    original_filename: filename,
    stored_filename: filename,
    mime_type: 'image/png',
    storage_path: `attachments/${filename}`,
    uploaded_by: 'Seed',
  });
  attachmentsRepo.insert(attachment('att-ro-1', RO_CASE, 'ro-proof.png'));
  attachmentsRepo.insert(attachment('att-null-1', NULL_CASE, 'null-proof.png'));
});

afterEach(() => {
  cleanup();
  latest = null;
  vi.clearAllMocks();
});

const boot = async (expectUser = true) => {
  render(
    <AppProvider>
      <Probe />
    </AppProvider>,
  );
  await waitFor(() => expect(app()).toBeTruthy());
  if (expectUser) await waitFor(() => expect(app().user).not.toBeNull());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
};

const auditsFor = (action: string) => app().auditEvents.filter((a) => a.action === action);

const newAttachment = {
  filename: 'bitewing-xray.png',
  file_type: 'image/png',
  file_url: 'data:image/png;base64,AA==',
  uploaded_by: 'Editor',
  file_size: '1 B',
};

describe('CASE-10 - deletions leave an audit row that names what was removed', () => {
  it('audits a deleted case note with its text and author', async () => {
    authState.user = userWith(['dashboard:view', 'cases:view', 'case:edit']);
    await boot();

    const text = 'Margin rework requested on the distal surface';
    act(() => app().addCaseNote(AUDIT_CASE, text, 'Editor'));
    const note = app().caseNotes[AUDIT_CASE].find((n) => n.note_text === text)!;
    expect(note).toBeTruthy();

    act(() => app().deleteCaseNote(AUDIT_CASE, note.id));

    expect(app().caseNotes[AUDIT_CASE].some((n) => n.id === note.id)).toBe(false);
    const rows = auditsFor('CASE_NOTE_DELETED');
    expect(rows).toHaveLength(1);
    expect(rows[0].entity_type).toBe('case');
    expect(rows[0].entity_id).toBe(AUDIT_CASE);
    expect(rows[0].entity_ref).toBe('DS-8101');
    expect(rows[0].actor).toBe('Case Audit Fixture');
    expect(rows[0].old_state).toMatchObject({ note_id: note.id, note_text: text, author: 'Editor' });
    expect(rows[0].notes).toContain(text);
  });

  it('audits a deleted case attachment with its filename', async () => {
    authState.user = userWith(['dashboard:view', 'cases:view', 'case:edit']);
    await boot();

    act(() => app().addCaseAttachment(AUDIT_CASE, newAttachment));
    const att = app().caseAttachments[AUDIT_CASE].find((a) => a.filename === 'bitewing-xray.png')!;
    expect(att).toBeTruthy();

    act(() => app().deleteCaseAttachment(AUDIT_CASE, att.id));

    expect(app().caseAttachments[AUDIT_CASE].some((a) => a.id === att.id)).toBe(false);
    const rows = auditsFor('CASE_ATTACHMENT_DELETED');
    expect(rows).toHaveLength(1);
    expect(rows[0].entity_type).toBe('case');
    expect(rows[0].entity_id).toBe(AUDIT_CASE);
    expect(rows[0].entity_ref).toBe('DS-8101');
    expect(rows[0].old_state).toMatchObject({ attachment_id: att.id, filename: 'bitewing-xray.png' });
    expect(rows[0].notes).toContain('bitewing-xray.png');
  });
});

describe('CASE-10 - a denied deletion changes nothing and writes no audit row', () => {
  it('refuses note/attachment deletes for a read-only role', async () => {
    authState.user = userWith(['dashboard:view', 'cases:view']);
    await boot();

    const note = app().caseNotes[RO_CASE][0];
    const att = app().caseAttachments[RO_CASE][0];
    const auditCount = app().auditEvents.length;

    act(() => app().deleteCaseNote(RO_CASE, note.id));
    act(() => app().deleteCaseAttachment(RO_CASE, att.id));

    expect(app().caseNotes[RO_CASE].some((n) => n.id === note.id)).toBe(true);
    expect(app().caseAttachments[RO_CASE].some((a) => a.id === att.id)).toBe(true);
    expect(app().auditEvents.length).toBe(auditCount);
    expect(app().toast?.type).toBe('error');
  });
});

describe('CASE-10 - the seven case-entity commands fail closed with no user', () => {
  it('writes nothing when user is null', async () => {
    authState.user = null;
    await boot(false);
    expect(app().user).toBeNull();

    const note = app().caseNotes[NULL_CASE][0];
    const noteCount = app().caseNotes[NULL_CASE].length;

    act(() => app().addCaseNote(NULL_CASE, 'should never appear', 'Nobody'));
    expect(app().caseNotes[NULL_CASE].length).toBe(noteCount);

    act(() => app().editCaseNote(NULL_CASE, note.id, 'tampered'));
    expect(app().caseNotes[NULL_CASE].find((n) => n.id === note.id)!.note_text).toBe('Null-user note must survive');

    act(() => app().deleteCaseNote(NULL_CASE, note.id));
    expect(app().caseNotes[NULL_CASE].some((n) => n.id === note.id)).toBe(true);

    const attCount = app().caseAttachments[NULL_CASE].length;
    act(() => app().addCaseAttachment(NULL_CASE, newAttachment));
    expect(app().caseAttachments[NULL_CASE].length).toBe(attCount);

    act(() => app().deleteCaseAttachment(NULL_CASE, 'att-null-1'));
    expect(app().caseAttachments[NULL_CASE].some((a) => a.id === 'att-null-1')).toBe(true);

    act(() => app().archiveCase(NULL_CASE));
    expect(app().cases.find((c) => c.id === NULL_CASE)!.archived_at).toBeFalsy();

    act(() => app().restoreCase(NULL_ARCHIVED));
    expect(app().cases.find((c) => c.id === NULL_ARCHIVED)!.archived_at).toBeTruthy();
  });
});
