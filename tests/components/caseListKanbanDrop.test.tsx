// @vitest-environment jsdom
/**
 * QC-01 remainder · the kanban must not accept an illegal drop.
 *
 * `updateCase` already refuses illegal transitions, but a board that lets the
 * card land and then silently snaps back is a lie about what happened. The
 * drop target itself has to ask `nextCaseStatus` first: terminal cases cannot
 * be dragged back, and `ready` needs a passing inspection.
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';

const store = vi.hoisted(() => ({
  cases: [] as unknown[],
  updateCase: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    cases: store.cases,
    labs: [{ id: 'lab-1', name: 'Alpha Dental', phone: '0300-1234567' }],
    caseTypes: [],
    searchTerm: '',
    setSearchTerm: () => {},
    updateCase: store.updateCase,
    brandingSettings: {},
    todayStr: '2026-10-10',
    archiveCase: () => {},
    restoreCase: () => {},
    deleteCasePermanently: () => {},
    showToast: store.showToast,
    qcInspections: [],
    user: { id: 'u1', name: 'Tester', role: 'Super Admin', permissions: [] },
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
    useAppSearch: __app.useAppSearch ?? __app.useApp,
    useAppToast: __app.useAppToast ?? __app.useApp,
  };
});

import { CaseListView } from '../../src/components/cases/CaseListView';
import { DentalCase } from '../../src/types';

const makeCase = (overrides: Partial<DentalCase> & { id: string }): DentalCase =>
  ({
    case_number: 'DS-0001',
    patient_name: 'Patient',
    lab_id: 'lab-1',
    lab_name: 'Alpha Dental',
    case_type_id: 'ct-1',
    case_type_name: 'Zirconia',
    doctor_name: 'Tariq Mahmood',
    selected_teeth: [11],
    delivery_date: '2026-10-20',
    received_date: '2026-09-20',
    priority: 'normal',
    price: 100,
    discount: 0,
    final_price: 100,
    status: 'received',
    created_at: '2026-09-20 09:00',
    updated_at: '2026-09-20 09:00',
    history: [],
    ...overrides,
  }) as DentalCase;

beforeEach(() => {
  localStorage.setItem('dentlab_workstation_view_mode', 'kanban');
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  store.updateCase.mockClear();
  store.showToast.mockClear();
});

/** Column order matches KANBAN_STAGES: received, in_progress, qc, ready, delivered, revision. */
const columns = (container: HTMLElement) => container.querySelectorAll('.cas-col');

describe('kanban drops obey the case workflow (QC-01)', () => {
  it('refuses to drag a delivered case back to received', () => {
    store.cases = [makeCase({ id: 'c1', status: 'delivered' })];
    const { container } = render(<CaseListView />);

    fireEvent.drop(columns(container)[0], { dataTransfer: { getData: () => 'c1' } });

    expect(store.updateCase).not.toHaveBeenCalled();
  });

  it('accepts a drop to ready without an inspection (the QC gate was removed on request)', () => {
    store.cases = [makeCase({ id: 'c1', status: 'qc' })];
    const { container } = render(<CaseListView />);

    // Ready column (index 3): no QC event exists for this case, and that no
    // longer blocks the move.
    fireEvent.drop(columns(container)[3], { dataTransfer: { getData: () => 'c1' } });

    expect(store.updateCase).toHaveBeenCalledWith(
      'c1',
      { status: 'ready' },
      expect.stringContaining('ready'),
    );
  });

  it('still accepts a legal forward move', () => {
    store.cases = [makeCase({ id: 'c1', status: 'received' })];
    const { container } = render(<CaseListView />);

    fireEvent.drop(columns(container)[1], { dataTransfer: { getData: () => 'c1' } });

    expect(store.updateCase).toHaveBeenCalledWith(
      'c1',
      { status: 'in_progress' },
      expect.stringContaining('in progress'),
    );
  });
});
