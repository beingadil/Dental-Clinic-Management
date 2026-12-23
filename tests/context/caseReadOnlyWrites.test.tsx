// @vitest-environment jsdom
/**
 * CASE-10 · notes, attachments and archive/restore bypassed RBAC.
 *
 * These seven commands had no authority check at all: an Audit Checker (a
 * read-only role by design) could add, edit and permanently delete clinical
 * notes and attachments, and archive/restore cases. The service layer is the
 * enforcement point; this pins it for a read-only role and for a role that
 * may edit cases.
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
    id: 'u-ro',
    name: 'Read Only Fixture',
    username: 'rofixture',
    email: 'rofixture@localhost',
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

const ACTIVE_CASE = 'case-ro-active';
const ARCHIVED_CASE = 'case-ro-archived';

beforeAll(async () => {
  const SQL = await initSqlJs();
  engine = await SqliteEngine.create(SQL, null);
  engine.migrate(MIGRATIONS);
  setDatabase(engine);

  labsRepo.insert({ id: 'lab-ro', name: 'RO Clinic', doctor_name: 'Dr RO' });
  usersRepo.insert({
    id: 'u-ro',
    username: 'rofixture',
    email: 'rofixture@localhost',
    name: 'Read Only Fixture',
    role: 'Custom Role',
    password_hash: 'x',
    password_salt: 'y',
  });

  const baseCase = {
    lab_id: 'lab-ro',
    lab_name: 'RO Clinic',
    case_type_id: 'ct-ro',
    case_type_name: 'Zirconia Crown',
    doctor_name: 'Dr RO',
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
  casesRepo.insert({ ...baseCase, id: ACTIVE_CASE, case_number: 'DS-7001', archived_at: null });
  casesRepo.insert({ ...baseCase, id: ARCHIVED_CASE, case_number: 'DS-7002', archived_at: '2026-12-01 10:00' });

  caseNotesRepo.insert({ case_id: ACTIVE_CASE, note_text: 'Original note', author: 'Seed' });
  attachmentsRepo.insert({
    id: 'att-ro-1',
    entity_type: 'case',
    entity_id: ACTIVE_CASE,
    original_filename: 'scan.png',
    stored_filename: 'scan.png',
    mime_type: 'image/png',
    storage_path: 'attachments/scan.png',
    uploaded_by: 'Seed',
  });
});

afterEach(() => {
  cleanup();
  latest = null;
  vi.clearAllMocks();
});

const boot = async () => {
  render(
    <AppProvider>
      <Probe />
    </AppProvider>,
  );
  await waitFor(() => expect(app().user).not.toBeNull());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
};

const noteId = () => app().caseNotes[ACTIVE_CASE][0].id;
const noteText = () => app().caseNotes[ACTIVE_CASE][0].note_text;
const attachments = () => app().caseAttachments[ACTIVE_CASE] || [];
const archivedAt = (id: string) => app().cases.find((c) => c.id === id)!.archived_at;

const newAttachment = {
  filename: 'new.png',
  file_type: 'image/png',
  file_url: 'data:image/png;base64,AA==',
  uploaded_by: 'Checker',
  file_size: '1 B',
};

describe('case writes require case:edit', () => {
  it('refuses notes, attachments and archive/restore for a read-only role', async () => {
    authState.user = userWith(['dashboard:view', 'cases:view']);
    await boot();

    const beforeNotes = app().caseNotes[ACTIVE_CASE].length;
    act(() => app().addCaseNote(ACTIVE_CASE, 'blocked note', 'Checker'));
    expect(app().caseNotes[ACTIVE_CASE].length).toBe(beforeNotes);

    act(() => app().editCaseNote(ACTIVE_CASE, noteId(), 'tampered'));
    expect(noteText()).toBe('Original note');

    act(() => app().deleteCaseNote(ACTIVE_CASE, noteId()));
    expect(app().caseNotes[ACTIVE_CASE]).toHaveLength(beforeNotes);

    const beforeAttachments = attachments().length;
    act(() => app().addCaseAttachment(ACTIVE_CASE, newAttachment));
    expect(attachments()).toHaveLength(beforeAttachments);

    act(() => app().deleteCaseAttachment(ACTIVE_CASE, 'att-ro-1'));
    expect(attachments().some((a) => a.id === 'att-ro-1')).toBe(true);

    act(() => app().archiveCase(ACTIVE_CASE));
    expect(archivedAt(ACTIVE_CASE)).toBeFalsy();

    act(() => app().restoreCase(ARCHIVED_CASE));
    expect(archivedAt(ARCHIVED_CASE)).toBeTruthy();

    expect(app().toast?.message).toBe('Insufficient permission');
    expect(app().toast?.type).toBe('error');
  });

  it('still performs every command for a role that may edit cases', async () => {
    authState.user = userWith(['dashboard:view', 'cases:view', 'case:edit']);
    await boot();

    act(() => app().addCaseNote(ACTIVE_CASE, 'allowed note', 'Editor'));
    expect(app().caseNotes[ACTIVE_CASE].some((n) => n.note_text === 'allowed note')).toBe(true);

    act(() => app().editCaseNote(ACTIVE_CASE, noteId(), 'edited note'));
    expect(app().caseNotes[ACTIVE_CASE].some((n) => n.note_text === 'edited note')).toBe(true);

    act(() => app().addCaseAttachment(ACTIVE_CASE, newAttachment));
    expect(attachments().some((a) => a.filename === 'new.png')).toBe(true);

    act(() => app().deleteCaseAttachment(ACTIVE_CASE, 'att-ro-1'));
    expect(attachments().some((a) => a.id === 'att-ro-1')).toBe(false);

    act(() => app().deleteCaseNote(ACTIVE_CASE, noteId()));
    expect(app().caseNotes[ACTIVE_CASE].some((n) => n.note_text === 'edited note')).toBe(false);

    act(() => app().archiveCase(ACTIVE_CASE));
    expect(archivedAt(ACTIVE_CASE)).toBeTruthy();

    act(() => app().restoreCase(ACTIVE_CASE));
    expect(archivedAt(ACTIVE_CASE)).toBeFalsy();
  });
});
