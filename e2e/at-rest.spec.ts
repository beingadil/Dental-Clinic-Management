import { test, expect } from '@playwright/test';

/**
 * E2E: encryption at rest, end to end.
 *
 * The browser build stores the sealed snapshot in IndexedDB and the auth index
 * in localStorage, so the whole real flow runs here: first-run admin, a
 * clinic, a reload (the data key dies with the page), a refused wrong password,
 * and the clinic still there after the right one.
 */
test.describe('Encryption at rest', () => {
  test.setTimeout(180_000);

  test('a reload locks the database; only the right password reopens it', async ({ page }) => {
    /* Sealing is opt-in (Settings → Database & Backup → Database security,
       default off), so this spec turns it on for the whole flow. */
    await page.addInitScript(() => {
      try { localStorage.setItem('ds.atRest.enabled', 'true'); } catch { /* storage unavailable */ }
    });
    await page.goto('/');

    /* Sealing is opt-in now (at-restPolicy). This spec is the sealed-mode
       contract, so pin it the same way the unit suites do before any save. */
    await page.evaluate(() => localStorage.setItem('ds.atRest.enabled', 'true'));
    await page.reload();

    // First run: create the administrator.
    await expect(page.getByText('Create the administrator')).toBeVisible({ timeout: 20_000 });
    await page.fill('#setup-name', 'Test Admin');
    await page.fill('#setup-username', 'admin');
    await page.fill('#setup-password', 'password123');
    await expect(page.locator('button:has-text("Create administrator")')).toBeEnabled({ timeout: 5_000 });
    await page.click('button:has-text("Create administrator")');

    // Sign in. This is the sign-in that seals the still-plaintext database.
    await page.waitForSelector('#login-user', { state: 'visible', timeout: 20_000 });
    await page.fill('#login-user', 'admin');
    await page.fill('#login-password', 'password123');
    await page.click('button:has-text("Sign in")');
    await expect(page.locator('[data-purpose="dashboard-greeting"]')).toBeVisible({ timeout: 30_000 });

    // A clinic to find again after the reload.
    const clinicName = `E2E At-Rest Clinic ${Date.now()}`;
    await page.getByRole('button', { name: 'Dental Clinics' }).click();
    await expect(page.getByRole('heading', { name: 'Dental Clinics & Practices' })).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Register New Clinic' }).click();
    await expect(page.getByRole('heading', { name: 'Register New Dental Clinic' })).toBeVisible({ timeout: 15_000 });
    await page.getByPlaceholder('e.g. Malik Dental Care & Clinic').fill(clinicName);
    await page.getByPlaceholder('Dr. Faisal Mahmood').fill('Dr. Locked');
    await page.getByRole('button', { name: 'Register Clinic', exact: true }).click();
    await expect(page.locator('h2', { hasText: clinicName })).toBeVisible({ timeout: 15_000 });
    await page.locator('button[title="Close"]').click();
    await expect(page.locator('h3', { hasText: clinicName })).toBeVisible({ timeout: 10_000 });

    // Give the debounced sealed save time to land before tearing the page down.
    await page.waitForTimeout(2_000);

    // Reload: the key was memory-only, so the app must ask - no silent restore
    // and no empty dashboard.
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Database locked' })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator('[data-purpose="dashboard-greeting"]')).not.toBeVisible();

    // Wrong password: refused, still locked.
    await page.fill('#locked-user', 'admin');
    await page.fill('#locked-password', 'not-the-password');
    await page.click('button:has-text("Unlock")');
    await expect(page.locator('[data-purpose="locked-error"]')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole('heading', { name: 'Database locked' })).toBeVisible();

    // The right password opens the engine and continues the normal sign-in.
    await page.fill('#locked-password', 'password123');
    await page.click('button:has-text("Unlock")');
    await expect(page.locator('[data-purpose="dashboard-greeting"]')).toBeVisible({ timeout: 60_000 });

    // Nothing was lost: the clinic created before the reload is still listed.
    await page.getByRole('button', { name: 'Dental Clinics' }).click();
    await expect(page.locator('h3', { hasText: clinicName })).toBeVisible({ timeout: 30_000 });
  });
});
