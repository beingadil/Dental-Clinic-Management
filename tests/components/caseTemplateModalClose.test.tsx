// @vitest-environment jsdom
/**
 * The case template library's close control.
 *
 * `CaseTemplateModalProps.onClose` was declared and never read: the component
 * took only `onApplyTemplate`, and the sole way to dismiss the library was the
 * X that CaseListView drew on the overlay wrapped around it. The component owns
 * its own dismissal now — like every other dialog in the app — so there is
 * exactly one close control and it cannot go missing when a caller forgets to
 * draw one.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';

vi.mock('../../src/context/AppContext', () => {
  const __app: any = {
  useApp: () => ({
    templates: [],
    caseTypes: [],
    deleteTemplate: () => {},
    saveAsTemplate: () => {},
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

import { CaseTemplateModal } from '../../src/components/cases/CaseTemplateModal';

afterEach(cleanup);

describe('CaseTemplateModal close control', () => {
  it('dismisses through its own close button', () => {
    const onClose = vi.fn();
    render(<CaseTemplateModal onClose={onClose} />);

    fireEvent.click(screen.getByLabelText('Close template library'));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders no dead close control when the caller passes no handler', () => {
    // A button with nothing behind it is worse than no button: it reads as a
    // way out and does nothing.
    render(<CaseTemplateModal />);

    expect(screen.queryByLabelText('Close template library')).toBeNull();
  });
});
