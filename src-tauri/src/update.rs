//! Aktualizacje z wydań GitHub (jak w mdread). Zainstalowana kopia sprawdza najnowsze wydanie najwyżej raz na dobę
//! (wynik w `update.json`); nowsza wersja - pasek na dole okna. „Install and restart” pobiera `sql-client.exe` z
//! wydania, sprawdza SHA-256 z `digest` podanego przez GitHub, uruchamia pobrany plik z `--update --after <pid>` i
//! zamyka program; pobrany plik czeka na zamknięcie starego procesu i jego WebView2, podmienia zainstalowaną kopię i ją
//! uruchamia z `--updated` - pierwsze uruchomienie nowej wersji pokazuje notatki wydania.
//!
//! Tylko HTTPS do stałych adresów (API tego repozytorium i pobrania jego wydań), limity rozmiaru i czasu; nic nie jest
//! pobierane ani uruchamiane bez kliknięcia.

use crate::{config, install};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use windows::core::{w, HSTRING, PCWSTR};
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::Networking::WinHttp::{
    WinHttpCloseHandle, WinHttpConnect, WinHttpOpen, WinHttpOpenRequest, WinHttpQueryDataAvailable, WinHttpQueryHeaders,
    WinHttpReadData, WinHttpReceiveResponse, WinHttpSendRequest, WinHttpSetTimeouts, INTERNET_DEFAULT_HTTPS_PORT,
    WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, WINHTTP_FLAG_SECURE, WINHTTP_QUERY_FLAG_NUMBER, WINHTTP_QUERY_STATUS_CODE,
};
use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

const API: &str = "https://api.github.com/repos/jacekkarczmarczyk/sqlclient/releases/latest";
const API_TAG: &str = "https://api.github.com/repos/jacekkarczmarczyk/sqlclient/releases/tags/v";
const PAGES: &str = "https://github.com/jacekkarczmarczyk/sqlclient/releases/";
const DOWNLOADS: &str = "https://github.com/jacekkarczmarczyk/sqlclient/releases/download/";
const ASSET: &str = "sql-client.exe";
const CHECK_INTERVAL_SECS: u64 = 24 * 60 * 60;
const MAX_API_RESPONSE: usize = 1024 * 1024;
const MAX_DOWNLOAD: usize = 64 * 1024 * 1024;
/// Katalog danych WebView2 programu (identyfikator z tauri.conf.json) - jego `lockfile` jest otwarty, dopóki działa.
const WEBVIEW_DIR: &str = "com.jacekkarczmarczyk.sqlclient";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheck {
    pub current: String,
    pub latest: Option<String>,
    /// Nowsza wersja, nieukryta (sprawdzenie ręczne pokazuje też ukrytą).
    pub available: bool,
    pub page: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReleaseNotes {
    pub version: String,
    pub notes: String,
    pub page: Option<String>,
}

/// Wersja programu; build debug może udawać starszą (`SQL_CLIENT_PRETEND_VERSION`), żeby przetestować aktualizację.
pub fn current_version() -> String {
    #[cfg(debug_assertions)]
    if let Ok(version) = std::env::var("SQL_CLIENT_PRETEND_VERSION") {
        return version;
    }
    env!("CARGO_PKG_VERSION").to_owned()
}

fn parse_version(text: &str) -> Option<(u32, u32, u32)> {
    let mut parts = text.strip_prefix('v').unwrap_or(text).split('.').map(|part| part.parse().ok());
    let version = (parts.next()??, parts.next()??, parts.next()??);
    parts.next().is_none().then_some(version)
}

fn is_newer(candidate: &str, current: &str) -> bool {
    matches!((parse_version(candidate), parse_version(current)), (Some(new), Some(old)) if new > old)
}

/// Aktualizacje dotyczą zainstalowanej kopii (build debug może je testować).
fn may_update() -> bool {
    cfg!(debug_assertions) || install::is_installed_copy()
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_secs())
}

/// Sprawdzenie: z zapisanego wyniku, jeśli ma mniej niż dobę, inaczej z GitHuba. `manual` (Check for updates w trayu) -
/// zawsze z GitHuba i z wersją ukrytą przez Hide.
pub fn check(manual: bool) -> Result<UpdateCheck, String> {
    let current = current_version();
    if !may_update() {
        if manual {
            return Err("Updates work only in the installed program.".to_owned());
        }
        return Ok(UpdateCheck { current, latest: None, available: false, page: None });
    }
    let mut state = config::load_update_state();
    if !manual && state.auto_check_off {
        return Ok(UpdateCheck { current, latest: None, available: false, page: None });
    }
    let cached = state
        .latest
        .clone()
        .filter(|latest| !manual && now().saturating_sub(latest["checkedAt"].as_u64().unwrap_or(0)) < CHECK_INTERVAL_SECS);
    let latest = match cached {
        Some(latest) => latest,
        None => {
            let latest = fetch_latest()?;
            state.latest = Some(latest.clone());
            config::save_update_state(&state)?;
            latest
        }
    };
    let version = latest["version"].as_str().unwrap_or_default().to_owned();
    let dismissed = !manual && state.dismissed.as_deref() == Some(version.as_str());
    Ok(UpdateCheck {
        available: is_newer(&version, &current) && !dismissed,
        page: latest["page"].as_str().map(str::to_owned),
        latest: Some(version),
        current,
    })
}

/// Hide na pasku: ta wersja nie pokazuje się już przy automatycznym sprawdzaniu.
pub fn dismiss(version: &str) -> Result<(), String> {
    let mut state = config::load_update_state();
    state.dismissed = Some(version.to_owned());
    config::save_update_state(&state)
}

/// Automatyczne sprawdzanie (menu Configuration); ręczne działa zawsze.
pub fn auto_check() -> bool {
    !config::load_update_state().auto_check_off
}

pub fn set_auto_check(enabled: bool) -> Result<(), String> {
    let mut state = config::load_update_state();
    state.auto_check_off = !enabled;
    config::save_update_state(&state)
}

/// Najnowsze wydanie: wersja, strona, adres pobrania i SHA-256 `sql-client.exe` (adresy sprawdzone).
fn fetch_latest() -> Result<Value, String> {
    let body = get(API, "application/vnd.github+json", MAX_API_RESPONSE)?;
    let release: Value = serde_json::from_slice(&body).map_err(|error| error.to_string())?;
    let version = release["tag_name"].as_str().filter(|tag| parse_version(tag).is_some()).ok_or("tag_name")?;
    let page = release["html_url"].as_str().filter(|url| url.starts_with(PAGES)).ok_or("html_url")?;
    let asset = release["assets"]
        .as_array()
        .and_then(|assets| assets.iter().find(|asset| asset["name"] == ASSET))
        .ok_or(ASSET)?;
    let url = asset["browser_download_url"].as_str().filter(|url| url.starts_with(DOWNLOADS)).ok_or("download")?;
    let sha256 = asset["digest"]
        .as_str()
        .and_then(|digest| digest.strip_prefix("sha256:"))
        .filter(|hex| hex.len() == 64)
        .ok_or("digest")?;
    Ok(json!({
        "version": version.trim_start_matches('v'),
        "page": page,
        "asset": url,
        "sha256": sha256.to_ascii_lowercase(),
        "checkedAt": now(),
    }))
}

/// Pierwsze uruchomienie nowszej wersji (po aktualizacji z paska, `--updated`, albo zainstalowanej ręcznie): notatki
/// jej wydania; pierwsze uruchomienie w ogóle tylko zapisuje wersję. Bez sieci - nic.
pub fn notes_after_update() -> Option<ReleaseNotes> {
    let current = current_version();
    let mut state = config::load_update_state();
    let last = state.last_version.clone();
    if last.as_deref() == Some(current.as_str()) {
        return None;
    }
    state.last_version = Some(current.clone());
    let _ = config::save_update_state(&state);
    let updated = std::env::args().any(|argument| argument == "--updated");
    if !(updated || last.is_some_and(|last| is_newer(&current, &last))) || !may_update() {
        return None;
    }
    let body = get(&format!("{API_TAG}{current}"), "application/vnd.github+json", MAX_API_RESPONSE).ok()?;
    let release: Value = serde_json::from_slice(&body).ok()?;
    Some(ReleaseNotes {
        version: current,
        notes: release["body"].as_str()?.trim().to_owned(),
        page: release["html_url"].as_str().filter(|url| url.starts_with(PAGES)).map(str::to_owned),
    })
}

/// „Install and restart”: pobiera i sprawdza wydanie z ostatniego sprawdzenia, uruchamia je w trybie aktualizacji;
/// program zamyka wywołujący.
pub fn download_and_launch() -> Result<(), String> {
    let latest = config::load_update_state().latest.ok_or("No update was found.")?;
    let url = latest["asset"].as_str().filter(|url| url.starts_with(DOWNLOADS)).ok_or("download")?;
    let expected = latest["sha256"].as_str().ok_or("digest")?;
    let bytes = get(url, "application/octet-stream", MAX_DOWNLOAD)?;
    if format!("{:x}", Sha256::digest(&bytes)) != expected {
        return Err("The downloaded file does not match the release checksum. Try again later.".to_owned());
    }
    let dir = std::env::temp_dir().join("sql-client-update");
    std::fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let path = dir.join(format!("sql-client-{}.exe", latest["version"].as_str().unwrap_or("new")));
    std::fs::write(&path, &bytes).map_err(|error| error.to_string())?;
    std::process::Command::new(&path)
        .arg("--update")
        .arg("--after")
        .arg(std::process::id().to_string())
        .spawn()
        .map(|_| ())
        .map_err(|error| format!("Starting the update: {error}"))
}

/// `sql-client.exe --update --after <pid>` (pobrany plik): czeka na zamknięcie starego procesu i jego WebView2,
/// podmienia zainstalowaną kopię i ją uruchamia - nową, a gdy podmiana się nie uda, starą (z komunikatem).
pub fn apply() {
    let arguments: Vec<String> = std::env::args().collect();
    let after = arguments
        .iter()
        .position(|argument| argument == "--after")
        .and_then(|index| arguments.get(index + 1))
        .and_then(|pid| pid.parse::<u32>().ok());
    if let Some(pid) = after {
        wait_for_process(pid);
    }
    if let Some(local) = std::env::var_os("LOCALAPPDATA") {
        let lock = PathBuf::from(local).join(WEBVIEW_DIR).join("EBWebView").join("lockfile");
        for _ in 0..100 {
            if !is_locked(&lock) {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
    let copied = std::env::current_exe().map_err(|error| error.to_string()).and_then(|source| {
        let mut result = Err(String::new());
        for _ in 0..25 {
            result = install::replace_installed_exe(&source);
            if result.is_ok() {
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        result
    });
    if let Err(error) = copied {
        let text = HSTRING::from(format!("Cannot update SQL Client: {error}\n\nThe previous version will start."));
        unsafe {
            MessageBoxW(None, &text, w!("SQL Client"), MB_OK | MB_ICONERROR);
        }
    }
    let _ = std::process::Command::new(install::installed_exe()).arg("--updated").spawn();
}

/// Czeka (najwyżej 15 s) na zakończenie procesu o danym PID; gdy go już nie ma - od razu.
fn wait_for_process(pid: u32) {
    unsafe {
        if let Ok(handle) = OpenProcess(PROCESS_SYNCHRONIZE, false, pid) {
            WaitForSingleObject(handle, 15_000);
            let _ = CloseHandle(handle);
        }
    }
}

/// Czy WebView2 dalej używa katalogu danych (trzyma swój lockfile otwarty bez współdzielenia).
fn is_locked(lock: &Path) -> bool {
    use std::os::windows::fs::OpenOptionsExt;
    lock.exists() && std::fs::OpenOptions::new().read(true).write(true).share_mode(0).open(lock).is_err()
}

/// Uchwyt WinHTTP zamykany przy zwolnieniu.
struct Handle(*mut core::ffi::c_void);

impl Drop for Handle {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe {
                let _ = WinHttpCloseHandle(self.0);
            }
        }
    }
}

fn open(handle: *mut core::ffi::c_void) -> Result<Handle, String> {
    if handle.is_null() {
        Err(describe(windows::core::Error::from_thread()))
    } else {
        Ok(Handle(handle))
    }
}

/// Teksty błędów WinHTTP są w winhttp.dll, więc systemowy komunikat to sam kod - typowy przypadek nazwany wprost.
fn describe(error: windows::core::Error) -> String {
    let hresult = error.code().0 as u32;
    let code = hresult & 0xFFFF;
    if hresult >> 16 == 0x8007 && (12000..12200).contains(&code) {
        format!("No connection to GitHub (WinHTTP error {code}).")
    } else {
        error.to_string()
    }
}

/// HTTPS GET z przekierowaniami (WinHTTP nie przechodzi z HTTPS na HTTP), sprawdzeniem statusu, limitami czasu i rozmiaru.
fn get(url: &str, accept: &str, max: usize) -> Result<Vec<u8>, String> {
    let rest = url.strip_prefix("https://").ok_or("https")?;
    let (host, path) = rest.split_once('/').map_or((rest, "/".to_owned()), |(host, path)| (host, format!("/{path}")));
    let agent = HSTRING::from(format!("SQL-Client/{}", env!("CARGO_PKG_VERSION")));
    let error = describe;
    unsafe {
        let session = open(WinHttpOpen(&agent, WINHTTP_ACCESS_TYPE_AUTOMATIC_PROXY, PCWSTR::null(), PCWSTR::null(), 0))?;
        WinHttpSetTimeouts(session.0, 10_000, 10_000, 30_000, 60_000).map_err(error)?;
        let connection = open(WinHttpConnect(session.0, &HSTRING::from(host), INTERNET_DEFAULT_HTTPS_PORT, 0))?;
        let request = open(WinHttpOpenRequest(
            connection.0,
            w!("GET"),
            &HSTRING::from(path),
            PCWSTR::null(),
            PCWSTR::null(),
            std::ptr::null(),
            WINHTTP_FLAG_SECURE,
        ))?;
        let headers: Vec<u16> = format!("Accept: {accept}\r\n").encode_utf16().collect();
        WinHttpSendRequest(request.0, Some(&headers), None, 0, 0, 0).map_err(error)?;
        WinHttpReceiveResponse(request.0, std::ptr::null_mut()).map_err(error)?;
        let mut status = 0u32;
        let mut size = size_of::<u32>() as u32;
        WinHttpQueryHeaders(
            request.0,
            WINHTTP_QUERY_STATUS_CODE | WINHTTP_QUERY_FLAG_NUMBER,
            PCWSTR::null(),
            Some(&mut status as *mut u32 as _),
            &mut size,
            std::ptr::null_mut(),
        )
        .map_err(error)?;
        if status != 200 {
            return Err(format!("HTTP {status}"));
        }
        let mut body = Vec::new();
        loop {
            let mut available = 0u32;
            WinHttpQueryDataAvailable(request.0, &mut available).map_err(error)?;
            if available == 0 {
                return Ok(body);
            }
            if body.len() + available as usize > max {
                return Err("The response is too large.".to_owned());
            }
            let start = body.len();
            body.resize(start + available as usize, 0);
            let mut read = 0u32;
            WinHttpReadData(request.0, body[start..].as_mut_ptr() as _, available, &mut read).map_err(error)?;
            body.truncate(start + read as usize);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_versions() {
        assert!(is_newer("1.0.1", "1.0.0"));
        assert!(is_newer("v2.0.0", "1.9.9"));
        assert!(!is_newer("1.0.0", "1.0.0"));
        assert!(!is_newer("0.9.0", "1.0.0"));
        assert!(!is_newer("1.0", "0.9.0"));
        assert!(!is_newer("1.0.0-beta", "0.9.0"));
    }
}
