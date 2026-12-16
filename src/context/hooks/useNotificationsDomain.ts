import { useCallback } from 'react';
import type { AppNotification } from '../../types';
import {
  buildGenericNotification,
  prependUniqueNotifications,
} from '../../services/notificationDomain';

/**
 * Notification domain logic (audit finding F2) — the read/unread/archive/
 * delete/list management plus the generic add path, extracted from AppContext.
 * Consumes the raw notifications state from useBillingDomain; exposes the exact
 * same function surface AppContext offered before, so the context value and
 * every consumer stay unchanged.
 */
export function useNotificationsDomain(
  setNotifications: React.Dispatch<React.SetStateAction<AppNotification[]>>,
  onBulkDelete?: (count: number) => void,
) {
  /** Insert fresh notification(s) with the shared dedupe-on-prepend rule. */
  const pushNotifications = useCallback(
    (fresh: AppNotification | AppNotification[]) => {
      const list = Array.isArray(fresh) ? fresh : [fresh];
      setNotifications((prev) => prependUniqueNotifications(prev, list));
    },
    [setNotifications],
  );

  const markNotificationRead = (id: string) => {
    setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, is_read: true, read: true } : n)));
  };

  const markNotificationUnread = (id: string) => {
    setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, is_read: false, read: false } : n)));
  };

  const markAllNotificationsRead = () => {
    setNotifications((prev) => prev.map((n) => ({ ...n, is_read: true, read: true })));
  };

  /*
   * Clear ARCHIVES instead of deleting.
   *
   * The reminder sweeps are deterministic: an overdue case or a due invoice
   * produces the same alert id again on the next data change, and the sweep's
   * dedupe only skips ids that still exist. Deleting a row therefore brought
   * it straight back - "every time I clear, they come again". An archived row
   * keeps its id (so the sweep skips it), leaves the unread badge and every
   * inbox tab except Archived, and is capped by the retention pass.
   */
  const clearReadNotifications = () => {
    setNotifications((prev) =>
      prev.map((n) => (!n.is_read && !n.read ? n : { ...n, is_archived: true })),
    );
  };

  const clearAllNotifications = () => {
    setNotifications((prev) => prev.map((n) => ({ ...n, is_archived: true })));
  };

  const archiveNotification = (id: string) => {
    setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, is_archived: true } : n)));
  };

  const restoreNotification = (id: string) => {
    setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, is_archived: false } : n)));
  };

  const deleteNotification = (id: string) => {
    setNotifications((prev) => prev.filter((n) => n.id !== id));
  };

  const bulkDeleteNotifications = (ids: string[]) => {
    setNotifications((prev) => prev.filter((n) => !ids.includes(n.id)));
    onBulkDelete?.(ids.length);
  };

  const addNotification = (n: Omit<AppNotification, 'id' | 'created_at'>) => {
    pushNotifications(buildGenericNotification(n as any, `notif-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`));
  };

  return {
    pushNotifications,
    markNotificationRead,
    markNotificationUnread,
    markAllNotificationsRead,
    clearReadNotifications,
    clearAllNotifications,
    archiveNotification,
    restoreNotification,
    deleteNotification,
    bulkDeleteNotifications,
    addNotification,
  };
}
