//! Rejestracja dla plików `.sql` w rejestrze bieżącego użytkownika (HKCU, bez uprawnień administratora).
//! Windows nie pozwala programowi ustawić się jako domyślny: SQL Client pojawia się w „Otwórz za pomocą” i w
//! Ustawienia → Aplikacje domyślne, gdzie użytkownik wybiera go sam (instalator otwiera tę stronę).

use std::path::Path;
use windows::core::{w, HSTRING, PCWSTR};
use windows::Win32::System::Registry::{
    RegCloseKey, RegDeleteKeyValueW, RegDeleteKeyW, RegDeleteTreeW, RegOpenKeyExW, RegQueryInfoKeyW, RegSetKeyValueW,
    HKEY, HKEY_CURRENT_USER, KEY_READ, REG_SZ,
};
use windows::Win32::UI::Shell::{SHChangeNotify, ShellExecuteW, SHCNE_ASSOCCHANGED, SHCNF_IDLIST};
use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

const EXTENSION: &str = ".sql";
const PROG_ID: &str = "sql-client.sql";
const PROG_ID_KEY: &str = r"Software\Classes\sql-client.sql";
const APPLICATION_KEY: &str = r"Software\Classes\Applications\sql-client.exe";
const APP_KEY: &str = r"Software\sql-client";
const CAPABILITIES_KEY: &str = r"Software\sql-client\Capabilities";
const REGISTERED_APPLICATIONS_KEY: &str = r"Software\RegisteredApplications";
const REGISTERED_NAME: &str = "sql-client";

/// Rejestruje `exe` (zainstalowaną kopię) dla plików `.sql`.
pub fn register(exe: &Path) -> windows::core::Result<()> {
    let command = format!("\"{}\" \"%1\"", exe.display());
    let icon = format!("\"{}\",0", exe.display());
    set(PROG_ID_KEY, None, "SQL file")?;
    set(&format!(r"{PROG_ID_KEY}\DefaultIcon"), None, &icon)?;
    set(&format!(r"{PROG_ID_KEY}\shell\open\command"), None, &command)?;
    set(APPLICATION_KEY, Some("FriendlyAppName"), "SQL Client")?;
    set(&format!(r"{APPLICATION_KEY}\shell\open\command"), None, &command)?;
    set(&format!(r"{APPLICATION_KEY}\SupportedTypes"), Some(EXTENSION), "")?;
    set(CAPABILITIES_KEY, Some("ApplicationName"), "SQL Client")?;
    set(CAPABILITIES_KEY, Some("ApplicationDescription"), "SQL client with sensitive data masking and an MCP server")?;
    set(&format!(r"{CAPABILITIES_KEY}\FileAssociations"), Some(EXTENSION), PROG_ID)?;
    set(&format!(r"Software\Classes\{EXTENSION}\OpenWithProgids"), Some(PROG_ID), "")?;
    set(REGISTERED_APPLICATIONS_KEY, Some(REGISTERED_NAME), CAPABILITIES_KEY)?;
    notify_shell();
    Ok(())
}

/// Usuwa wszystko, co dodało [`register`]. Brakujące wpisy nie są błędem.
pub fn unregister() {
    unsafe {
        for key in [PROG_ID_KEY, APPLICATION_KEY, APP_KEY] {
            let _ = RegDeleteTreeW(HKEY_CURRENT_USER, &HSTRING::from(key));
        }
        let open_with = format!(r"Software\Classes\{EXTENSION}\OpenWithProgids");
        let _ = RegDeleteKeyValueW(HKEY_CURRENT_USER, &HSTRING::from(&open_with), &HSTRING::from(PROG_ID));
        // Klucze utworzone przy rejestracji są usuwane, chyba że zostało w nich coś innego.
        delete_if_empty(&open_with);
        delete_if_empty(&format!(r"Software\Classes\{EXTENSION}"));
        let _ = RegDeleteKeyValueW(
            HKEY_CURRENT_USER,
            &HSTRING::from(REGISTERED_APPLICATIONS_KEY),
            &HSTRING::from(REGISTERED_NAME),
        );
    }
    notify_shell();
}

/// Ustawienia → Aplikacje domyślne na stronie SQL Client - tam użytkownik wybiera go dla `.sql`.
pub fn open_default_apps() {
    unsafe {
        ShellExecuteW(None, w!("open"), w!("ms-settings:defaultapps?registeredAppUser=sql-client"), None, None, SW_SHOWNORMAL);
    }
}

/// Wartość tekstowa (REG_SZ) w HKCU; `None` jako nazwa - wartość domyślna klucza.
fn set(key: &str, name: Option<&str>, value: &str) -> windows::core::Result<()> {
    let data: Vec<u16> = value.encode_utf16().chain([0]).collect();
    let name = name.map(HSTRING::from);
    unsafe {
        RegSetKeyValueW(
            HKEY_CURRENT_USER,
            &HSTRING::from(key),
            name.as_ref().map_or(PCWSTR::null(), |name| PCWSTR(name.as_ptr())),
            REG_SZ.0,
            Some(data.as_ptr() as _),
            (data.len() * 2) as u32,
        )
        .ok()
    }
}

fn delete_if_empty(key: &str) {
    let key = HSTRING::from(key);
    unsafe {
        let mut handle = HKEY::default();
        if RegOpenKeyExW(HKEY_CURRENT_USER, &key, None, KEY_READ, &mut handle).is_err() {
            return;
        }
        let (mut subkeys, mut values) = (0u32, 0u32);
        let info = RegQueryInfoKeyW(handle, None, None, None, Some(&mut subkeys), None, None, Some(&mut values), None, None, None, None);
        let _ = RegCloseKey(handle);
        if info.is_ok() && subkeys == 0 && values == 0 {
            let _ = RegDeleteKeyW(HKEY_CURRENT_USER, &key);
        }
    }
}

fn notify_shell() {
    unsafe { SHChangeNotify(SHCNE_ASSOCCHANGED, SHCNF_IDLIST, None, None) };
}
