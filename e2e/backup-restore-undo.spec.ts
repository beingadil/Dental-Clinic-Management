import { test, expect, type Page } from '@playwright/test';

/**
 * E2E: backup → restore → undo.
 *
 * The restore pipeline promises three things the panel states in words: a
 * backup restores the exact state it was taken from, a full copy of the
 * outgoing data is kept before anything is replaced, and that copy can bring
 * the previous data back. Each promise is exercised here against the real UI
 * and the real IndexedDB-backed engine, not a mock:
 *
 *   1. sign in, create clinic A, export a .dentalbackup;
 *   2. create clinic B (so the live data differs from the backup);
 *   3. restore the backup -> B is gone, A is back, the app reloads signed out;
 *   4. undo ("Recover previous data") -> B is back.
 */

async function ensureLoggedIn(page: Page) {
  await page.goto('/');
  await page
    .locator('text=Create the administrator')
    .or(page.locator('text=Welcome back'))
    .waitFor({ timeout: 15000 })
    .catch(() => {});
  await page.waitForTimeout(1000);

  const setupVisible = await page.getByText('Create the administrator').isVisible().catch(() => false);
  if (setupVisible) {
    await page.fill('#setup-name', 'Test Admin');
    await page.fill('#setup-username', 'admin');
    await page.fill('#setup-password', 'password123');
    await expect(page.locator('button:has-text("Create administrator")')).toBeEnabled({ timeout: 5000 });
    await page.click('button:has-text("Create administrator")');
    await expect(page.getByText('Welcome back')).toBeVisible({ timeout: 15000 });
  }

  await page.waitForSelector('#login-user', { state: 'visible', timeout: 15000 });
  await page.waitForTimeout(1000);
  await page.fill('#login-user', 'admin');
  await page.fill('#login-password', 'password123');
  await page.click('button:has-text("Sign in")');
  await expect(page.locator('[data-purpose="dashboard-greeting"]')).toBeVisible({ timeout: 15000 });
}

/**
 * A restore reload starts LOCKED (the data key is memory-only), so unlock
 * first, then sign in if the login form follows - the unlock hands the same
 * credentials to the ordinary sign-in.
 */
async function signInIfAsked(page: Page) {
  await page
    .locator('#locked-user')
    .or(page.locator('#login-user'))
    .or(page.locator('[data-purpose="dashboard-greeting"]'))
    .first()
    .waitFor({ timeout: 30000 })
    .catch(() => {});
  if (await page.locator('#locked-user').isVisible().catch(() => false)) {
    await page.fill('#locked-user', 'admin');
    await page.fill('#locked-password', 'password123');
    await page.getByRole('button', { name: /unlock/i }).click();
  }
  if (await page.locator('#login-user').isVisible().catch(() => false)) {
    await page.fill('#login-user', 'admin');
    await page.fill('#login-password', 'password123');
    await page.click('button:has-text("Sign in")');
  }
  /* The app restores the last view the session had open; a restore started
     from Settings reloads on Settings. Go to the dashboard before asserting
     its greeting. */
  const greeting = page.locator('[data-purpose="dashboard-greeting"]');
  if (!(await greeting.isVisible().catch(() => false))) {
    await page.getByRole('button', { name: 'Dashboard' }).click().catch(() => {});
  }
  await expect(greeting).toBeVisible({ timeout: 30000 });
}

async function createClinic(page: Page, name: string) {
  await page.getByRole('button', { name: 'Dental Clinics' }).click();
  await expect(page.getByRole('heading', { name: 'Dental Clinics & Practices' })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Register New Clinic' }).click();
  await expect(page.getByRole('heading', { name: 'Register New Dental Clinic' })).toBeVisible({ timeout: 15_000 });
  await page.getByPlaceholder('e.g. Malik Dental Care & Clinic').fill(name);
  await page.getByPlaceholder('Dr. Faisal Mahmood').fill('Dr. E2E');
  await page.getByRole('button', { name: 'Register Clinic', exact: true }).click();
  // Creating a clinic auto-opens the detail modal; close it to get back.
  await expect(page.locator('h2', { hasText: name })).toBeVisible({ timeout: 15_000 });
  await page.locator('button[title="Close"]').click();
  await expect(page.locator('h3', { hasText: name })).toBeVisible({ timeout: 10_000 });
}

async function openDatabaseTab(page: Page) {
  await page.getByRole('button', { name: 'System Settings' }).click();
  await page.getByRole('button', { name: 'Database & Backup' }).click();
  await expect(page.getByRole('heading', { name: 'Database & Backup' })).toBeVisible({ timeout: 15_000 });
}

test.describe('Backup, restore and undo', () => {
  test.setTimeout(240_000);

  test('a restored backup can be undone back to the outgoing data', async ({ page }, testInfo) => {
    /* Force the plain-download branch of the save helper: a native save
       picker cannot be driven by Playwright, and the browser fallback is a
       real user path (Firefox/Safari have no picker at all). */
    await page.addInitScript(() => {
      Object.defineProperty(window, 'showSaveFilePicker', { value: undefined, configurable: true });
    });

    const stamp = Date.now();
    const clinicA = `Restore Source ${stamp}`;
    const clinicB = `Post Backup ${stamp}`;
    const backupPath = testInfo.outputPath('backup.dentalbackup');

    await ensureLoggedIn(page);
    await createClinic(page, clinicA);

    await openDatabaseTab(page);
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Export .dentalbackup' }).click();
    const download = await downloadPromise;
    await download.saveAs(backupPath);
    // The outcome banner is echoed by the shell and by the tab; either is fine.
    await expect(page.getByText(/Backup verified/).first()).toBeVisible({ timeout: 20_000 });

    // The live data now differs from the backup on purpose.
    await createClinic(page, clinicB);

    // ── restore ────────────────────────────────────────────────────────────
    await openDatabaseTab(page);
    await page.locator('input[type=file][accept*=".dentalbackup"]').setInputFiles(backupPath);
    await expect(page.getByText('Backup valid', { exact: false })).toBeVisible({ timeout: 30_000 });
    /* The backup is encrypted: it opens with a user's password, and Restore
       stays disabled until one is entered. */
    await page
      .getByRole('textbox', { name: /password for the selected user/i })
      .fill('password123');
    await page.getByRole('button', { name: /Restore & Reload/ }).click();
    // The app reloads itself ~1.2 s after the swap and starts signed out.
    await page.waitForEvent('load', { timeout: 30_000 }).catch(() => {});
    await signInIfAsked(page);

    await page.getByRole('button', { name: 'Dental Clinics' }).click();
    await expect(page.locator('h3', { hasText: clinicA })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('h3', { hasText: clinicB })).toHaveCount(0);

    // ── undo ──────────────────────────────────────────────────────────────
    await openDatabaseTab(page);
    await expect(page.getByText('A pre-restore copy is available')).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: /Recover previous data/ }).click();
    await page.waitForEvent('load', { timeout: 30_000 }).catch(() => {});
    await signInIfAsked(page);

    await page.getByRole('button', { name: 'Dental Clinics' }).click();
    // The pre-restore copy is the data as it was just before the restore.
    await expect(page.locator('h3', { hasText: clinicB })).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('h3', { hasText: clinicA })).toBeVisible({ timeout: 15_000 });
  });
});
