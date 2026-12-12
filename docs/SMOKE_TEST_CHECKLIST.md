# Smoke Test Checklist — Dental Solutions Desktop

Run this checklist on the clinic PC for **every new installer release**.
Tick each box; stop and report any failure before using the system for real
clinic data.

Installer under test: ____________________  Date: ______________
Tested by: ____________________  Windows version: ______________

---

## 1. Install

- [ ] Download `Dental.Solutions_x.y.z_x64-setup.exe` from the GitHub Releases page
- [ ] Verify checksum against `SHA256SUMS.txt`:
      `certutil -hashfile "Dental.Solutions_x.y.z_x64-setup.exe" SHA256`
- [ ] Run the installer; window shows the Dental Solutions icon and name
- [ ] Choose per-user or all-users install; complete the wizard
- [ ] Desktop / Start-menu shortcuts exist with the correct icon

## 2. First Launch & First-Run Account

There is **no bootstrap password** — the app ships zero accounts. On a fresh install the login
screen shows the first-run setup form instead of the sign-in form, so the operator chooses their
own credentials on this machine.

- [ ] App opens with the "Initializing local database…" splash, then the login screen reading
      "First-time setup" / "Create the administrator"
- [ ] Enter a full name, a username, and a password of at least 8 characters (the counter under the
      password field counts the remaining characters down; "Create administrator" stays disabled
      until all three are filled and the password is long enough)
- [ ] Click **Create administrator**; the toast reads "Administrator account created. Please sign
      in." and the screen flips to the normal sign-in form
- [ ] Sign in with the credentials just created
- [ ] The account carries the **Super Admin** role (shown by the role-scoped UI). Add further staff
      accounts afterwards in Settings → User Management

## 3. Core Module Walkthrough (all offline)

- [ ] Dashboard shows real zeros / empty states (no fake numbers)
- [ ] Add a clinic, a doctor, a patient
- [ ] Create a case via the job form (priority auto-sets the delivery date)
- [ ] Case appears in Dental Workstation / lab tracking
- [ ] Create an invoice for the case; add 2 partial payments with screenshots
- [ ] Balance, status, and Ledger entries reflect the payments correctly
- [ ] Notifications panel opens; Settings open; global search finds the patient

## 4. Restart Persistence

- [ ] Close the app completely and reopen it
- [ ] Login again; the case, invoice, and payments are still there
- [ ] Data file exists: `%APPDATA%\pk.dentalsolutions.app\dental_solutions.sqlite`

## 5. Offline Proof

- [ ] Disconnect Wi-Fi/Ethernet (or airplane-mode the adapter)
- [ ] Restart the app — login, dashboard, cases, billing all still work
- [ ] Take a `.dentalbackup` while offline; it succeeds

## 6. Backup / Restore

- [ ] Settings → Backup: save `test-backup.dentalbackup`
- [ ] Settings → Restore: pick the file; confirm the safety-snapshot prompt
- [ ] After reload, the case/invoice/payment data is intact
- [ ] Try a corrupted file (rename a `.txt` to `.dentalbackup`) — it must be
      rejected safely with a clear message

## 6b. Cloud Backup (Google Cloud Storage, optional)

One-time Google setup (repeat on each machine that uploads):

- [ ] In Google Cloud Console: create a project, enable **Cloud Storage**, and
      create a **private** bucket (no public objects)
- [ ] Create an OAuth client of type **TV and limited input device**
- [ ] Settings → Backup → Cloud backup: enter the bucket, the OAuth client id
      (and the client secret only if that client has one), then **Connect Google**
- [ ] Enter the code shown in the app at `google.com/device`; the card flips to
      **Connected** by itself

Upload / restore:

- [ ] **Upload now** succeeds and the object appears in the bucket under
      `dental-backups/<device>/`
- [ ] Close and reopen the app: the connection is still there (the token is
      sealed on disk, not in the page)
- [ ] On a second laptop signed into the same Google account: **Restore from
      cloud** lists the backup (device, date, size), choosing it asks for the
      backup password, and the restore completes
- [ ] Disconnect Google: the card returns to **Not connected** and a further
      upload fails with a readable message rather than a crash

## 7. Printing (if a printer is available)

- [ ] Invoice prints with correct clinic branding, patient, items, totals
- [ ] Payment receipt prints with the correct amount and reference
- [ ] Job slip / lab card prints with correct case data

## 8. In-App Update

The updater is the one path that touches BOTH the app files and the data, so it
gets its own pass on a copy of real data before a clinic relies on it.

- [ ] With a newer release published, the dashboard shows the update pill (or
      Settings → About reports the new version available)
- [ ] Install it from the app; the app closes, the installer runs, and it
      reopens on the new version (sidebar footer)
- [ ] Data is intact after the update: clinics, cases, invoices, payments
- [ ] A pre-update `.bak` exists in `%APPDATA%\pk.dentalsolutions.app`
- [ ] The installer is unsigned for now: SmartScreen shows "Windows protected
      your PC" → **More info → Run anyway** is expected, not a fault

## 9. Uninstall Check (optional, last)

- [ ] Uninstall leaves the data folder (`%APPDATA%\pk.dentalsolutions.app`)
      intact — reinstalling recovers the same data

---

**Result:** PASS / FAIL (circle one) — failures go to the project issues page.
