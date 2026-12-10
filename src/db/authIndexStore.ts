/**
 * Where the auth index lives.
 *
 * Desktop: a JSON file beside the database (Rust owns the path; the webview
 * never chooses one). Web: one localStorage key - the index is public data
 * (wrapped keys + salts), so it may sit beside the encrypted snapshot.
 */
import { isDesktop, loadAuthIndexText, saveAuthIndexText } from './persistence';
import { parseAuthIndex, serializeAuthIndex, type AuthIndex } from './atRest';

export const AUTH_INDEX_WEB_KEY = 'dsw_auth_index';

export async function loadAuthIndex(): Promise<AuthIndex | null> {
  if (isDesktop()) {
    const text = await loadAuthIndexText();
    return text ? parseAuthIndex(text) : null;
  }
  try {
    const text = localStorage.getItem(AUTH_INDEX_WEB_KEY);
    return text ? parseAuthIndex(text) : null;
  } catch {
    return null; // private mode / storage disabled: same as "no index yet"
  }
}

export async function saveAuthIndex(index: AuthIndex): Promise<void> {
  const text = serializeAuthIndex(index);
  if (isDesktop()) {
    await saveAuthIndexText(text);
    return;
  }
  localStorage.setItem(AUTH_INDEX_WEB_KEY, text);
}
