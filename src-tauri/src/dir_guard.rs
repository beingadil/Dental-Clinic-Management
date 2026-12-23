//! Private permissions on the app's own data directory.
//!
//! The database, the DPAPI-sealed provider keys and the staged updater receipt
//! all live in `app_data_dir()`. Windows gives a new directory the ACL it
//! inherits from its parent, so today the data is only as private as
//! `%APPDATA%` happens to be - and a copied profile, a permissive parent, or a
//! folder created by another account can leave it readable to a second local
//! user. This module replaces the inherited ACL with an explicit one: full
//! control for the CURRENT USER (inherited by everything created inside), and
//! for SYSTEM and Administrators, who can already read any file on the machine.
//!
//! It is a defense-in-depth boundary, not the only one: the database is
//! separate from the install directory, exports cannot be written into these
//! trees (`is_inside_app_dirs`), and provider keys are sealed with DPAPI under
//! the user's own credentials. The ACL closes the "read the raw file" gap.
//!
//! The desktop shell is Windows-only; on Unix the same helpers set the
//! conventional owner-only modes (0700 directory, 0600 file) so a future
//! non-Windows build does not ship the database and keys world-readable.

use std::path::Path;

/// Creates `dir` when missing, then restricts it to the current user.
pub(crate) fn prepare_private_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir)
        .map_err(|e| format!("cannot create private directory {}: {e}", dir.display()))?;
    harden_private_dir(dir)
}

/// Opens `path` for writing, creating it when missing, and makes sure the
/// resulting file is owner-only (0600 on Unix; on Windows it inherits the
/// restricted ACL of its hardened parent directory).
pub(crate) fn create_private_file(path: &Path) -> std::io::Result<std::fs::File> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        // mode() only applies at creation: tighten a file that already existed.
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        Ok(file)
    }
    #[cfg(not(unix))]
    {
        std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(path)
    }
}

/// Restrict `dir` to the current user (plus SYSTEM and Administrators).
///
/// Idempotent: re-applying the same ACL is a successful no-op. The directory
/// must already exist.
#[cfg(windows)]
pub(crate) fn harden_private_dir(dir: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PWSTR;
    use windows::Win32::Foundation::{LocalFree, HLOCAL, ERROR_SUCCESS, HANDLE};
    use windows::Win32::Security::Authorization::{
        SetEntriesInAclW, SetNamedSecurityInfoW, EXPLICIT_ACCESS_W, GRANT_ACCESS, SE_FILE_OBJECT,
        TRUSTEE_IS_SID, TRUSTEE_IS_USER, TRUSTEE_IS_WELL_KNOWN_GROUP, TRUSTEE_W,
    };
    use windows::Win32::Security::{
        CreateWellKnownSid, GetTokenInformation, TokenUser, DACL_SECURITY_INFORMATION, PSID,
        PROTECTED_DACL_SECURITY_INFORMATION, SUB_CONTAINERS_AND_OBJECTS_INHERIT, TOKEN_QUERY,
        TOKEN_USER, WinBuiltinAdministratorsSid, WinLocalSystemSid,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    /// FILE_ALL_ACCESS: read, write, execute, delete and change permissions.
    const FILE_ALL_ACCESS: u32 = 0x001F_01FF;
    /// SECURITY_MAX_SID_SIZE, the documented buffer bound for any SID.
    const MAX_SID_SIZE: usize = 68;

    let mut token = HANDLE::default();
    let mut system_sid = [0u8; MAX_SID_SIZE];
    let mut admins_sid = [0u8; MAX_SID_SIZE];

    unsafe {
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)
            .map_err(|e| format!("cannot open the process token: {e}"))?;
        /* The token handle stays open: this runs once per process, and the
           handle dies with it. Closing it early (before reading the SID)
           made the query fail with an empty buffer. */

        // The SID of the account running the app.
        let mut len = 0u32;
        let _ = GetTokenInformation(token, TokenUser, None, 0, &mut len);
        if len == 0 {
            return Err("cannot measure the current user token".into());
        }
        let mut buf = vec![0u8; len as usize];
        GetTokenInformation(
            token,
            TokenUser,
            Some(buf.as_mut_ptr().cast()),
            len,
            &mut len,
        )
        .map_err(|e| format!("cannot read the current user SID: {e}"))?;
        let user_sid: PSID = (*(buf.as_ptr() as *const TOKEN_USER)).User.Sid;

        // SYSTEM and Administrators, so backups, the installer and an
        // administrator's own tools keep working. They can read any file on
        // the machine already; the DACL only names them explicitly.
        for (kind, sid_buf) in [
            (WinLocalSystemSid, &mut system_sid[..]),
            (WinBuiltinAdministratorsSid, &mut admins_sid[..]),
        ] {
            let mut size = sid_buf.len() as u32;
            CreateWellKnownSid(kind, None, Some(PSID(sid_buf.as_mut_ptr().cast())), &mut size)
                .map_err(|e| format!("cannot build a well-known SID: {e}"))?;
        }

        let trustee = |sid: PSID, kind: windows::Win32::Security::Authorization::TRUSTEE_TYPE| TRUSTEE_W {
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: kind,
            ptstrName: PWSTR(sid.0 as *mut u16),
            ..Default::default()
        };
        let entries = [
            EXPLICIT_ACCESS_W {
                grfAccessPermissions: FILE_ALL_ACCESS,
                grfAccessMode: GRANT_ACCESS,
                grfInheritance: SUB_CONTAINERS_AND_OBJECTS_INHERIT,
                Trustee: trustee(user_sid, TRUSTEE_IS_USER),
            },
            EXPLICIT_ACCESS_W {
                grfAccessPermissions: FILE_ALL_ACCESS,
                grfAccessMode: GRANT_ACCESS,
                grfInheritance: SUB_CONTAINERS_AND_OBJECTS_INHERIT,
                Trustee: trustee(
                    PSID(system_sid.as_mut_ptr().cast()),
                    TRUSTEE_IS_WELL_KNOWN_GROUP,
                ),
            },
            EXPLICIT_ACCESS_W {
                grfAccessPermissions: FILE_ALL_ACCESS,
                grfAccessMode: GRANT_ACCESS,
                grfInheritance: SUB_CONTAINERS_AND_OBJECTS_INHERIT,
                Trustee: trustee(
                    PSID(admins_sid.as_mut_ptr().cast()),
                    TRUSTEE_IS_WELL_KNOWN_GROUP,
                ),
            },
        ];

        // A fresh DACL from our entries alone: `oldacl: None` means nothing
        // inherited is carried over, which is the point.
        let mut acl: *mut windows::Win32::Security::ACL = std::ptr::null_mut();
        let code = SetEntriesInAclW(Some(&entries), None, &mut acl);
        if code != ERROR_SUCCESS {
            return Err(format!("cannot build the directory ACL (code {})", code.0));
        }

        let wide: Vec<u16> = dir
            .as_os_str()
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let code = SetNamedSecurityInfoW(
            PWSTR(wide.as_ptr() as *mut u16),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(acl),
            None,
        );
        let _ = LocalFree(Some(HLOCAL(acl as *mut core::ffi::c_void)));
        if code != ERROR_SUCCESS {
            return Err(format!(
                "cannot restrict the app data directory (code {}): {}",
                code.0,
                dir.display()
            ));
        }
    }
    Ok(())
}

#[cfg(all(not(windows), unix))]
pub(crate) fn harden_private_dir(dir: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
        .map_err(|e| format!("cannot restrict the app data directory: {e}"))
}

#[cfg(all(not(windows), not(unix)))]
pub(crate) fn harden_private_dir(_dir: &Path) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A real directory, restricted, then read back with `icacls`: no inherited
    /// entry may remain, and the current user keep full control.
    #[cfg(windows)]
    #[test]
    fn hardens_a_directory_to_the_current_user() {
        let dir = std::env::temp_dir().join(format!("dir-guard-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();

        harden_private_dir(&dir).unwrap();
        // Idempotent: re-applying the same ACL succeeds.
        harden_private_dir(&dir).unwrap();

        let out = std::process::Command::new("icacls")
            .arg(&dir)
            .output()
            .expect("icacls runs on Windows");
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(!text.contains("(I)"), "inherited entries remain:\n{text}");
        let user = std::env::var("USERNAME").unwrap_or_default();
        assert!(
            text.to_lowercase().contains(&user.to_lowercase()),
            "the current user is missing from the ACL:\n{text}"
        );
        assert!(text.contains("(F)"), "the current user has no full control:\n{text}");

        std::fs::remove_dir_all(&dir).ok();
    }

    /// The database and the sealed key store are files inside the hardened
    /// directory: they must inherit that ACL, never the permissive parent's.
    #[cfg(windows)]
    #[test]
    fn a_file_in_a_hardened_dir_has_no_foreign_aces() {
        use std::io::Write;
        let dir = std::env::temp_dir().join(format!("dir-guard-file-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        prepare_private_dir(&dir).unwrap();

        let file = dir.join("secret.json");
        create_private_file(&file)
            .unwrap()
            .write_all(b"sealed")
            .unwrap();

        let out = std::process::Command::new("icacls")
            .arg(&file)
            .output()
            .expect("icacls runs on Windows");
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(!text.contains("Everyone"), "Everyone can read the file:\n{text}");
        assert!(!text.contains(r"BUILTIN\Users"), "Users can read the file:\n{text}");
        let user = std::env::var("USERNAME").unwrap_or_default();
        assert!(
            text.to_lowercase().contains(&user.to_lowercase()),
            "the current user is missing from the file ACL:\n{text}"
        );

        std::fs::remove_dir_all(&dir).ok();
    }

    /// The Windows ACL is only half the contract: on Unix the same helpers must
    /// produce the conventional owner-only modes.
    #[cfg(unix)]
    #[test]
    fn unix_permissions_are_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("dir-guard-unix-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        prepare_private_dir(&dir).unwrap();
        assert_eq!(
            std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
            0o700,
            "the data directory must not be group/world accessible"
        );

        let file = dir.join("secret.json");
        create_private_file(&file).unwrap();
        assert_eq!(
            std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600,
            "the key/database file must be owner-only"
        );

        std::fs::remove_dir_all(&dir).ok();
    }
}
