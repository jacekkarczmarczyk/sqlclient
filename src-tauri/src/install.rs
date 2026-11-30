//! Instalator wbudowany w exe: pobrany plik uruchomiony bez argumentów spoza katalogu instalacji
//! pokazuje małe okno instalatora zamiast programu. Instalacja: kopia do `%LOCALAPPDATA%\Programs\sql-client`, skróty
//! w menu Start i na pulpicie, rejestracja dla plików `.sql` (do wyboru), wpis w „Aplikacje i funkcje” z
//! odinstalowaniem przez `--uninstall`.
//! Wszystko w profilu użytkownika (HKCU), bez uprawnień administratora. Konfiguracja w `%APPDATA%\sql-client` i hasła
//! w Menedżerze poświadczeń zostają po odinstalowaniu.

use serde::Deserialize;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;
use windows::core::{w, GUID, HSTRING};
use windows::Win32::System::Com::CoTaskMemFree;
use windows::Win32::System::Registry::{RegDeleteTreeW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_DWORD, REG_SZ};
use windows::Win32::UI::Shell::{FOLDERID_Desktop, FOLDERID_Programs, SHGetKnownFolderPath, KF_FLAG_DEFAULT};
use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, IDYES, MB_ICONQUESTION, MB_YESNO};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const SHORTCUT_NAME: &str = "SQL Client.lnk";
const UNINSTALL_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\sql-client";
/// Katalog danych WebView2 programu (identyfikator z tauri.conf.json); jego `lockfile` jest otwarty, dopóki program działa.
const WEBVIEW_DIR: &str = "com.jacekkarczmarczyk.sqlclient";

/// Wybory ze strony instalatora.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallChoices {
    pub start_menu: bool,
    pub desktop: bool,
    /// Rejestracja dla plików `.sql` (assoc.rs).
    pub associate: bool,
}

pub fn install_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    base.join("Programs").join("sql-client")
}

pub fn installed_exe() -> PathBuf {
    install_dir().join("sql-client.exe")
}

/// Czy działa zainstalowana kopia (a nie np. plik w Pobranych albo build debug).
pub fn is_installed_copy() -> bool {
    std::env::current_exe().ok().and_then(|exe| exe.parent().map(|parent| parent == install_dir())).unwrap_or(false)
}

/// Strona instalatora zamiast programu: na żądanie (`--install`, także w buildzie debug) albo gdy build produkcyjny
/// spoza katalogu instalacji jest uruchomiony bez argumentów.
pub fn installer_mode() -> bool {
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    arguments.iter().any(|argument| argument == "--install")
        || (arguments.is_empty() && !is_installed_copy() && !cfg!(debug_assertions))
}

fn webview_dir() -> Option<PathBuf> {
    std::env::var_os("LOCALAPPDATA").map(|local| PathBuf::from(local).join(WEBVIEW_DIR))
}

/// Czeka (najwyżej 10 s), aż WebView2 programu zwolni katalog danych - czyli aż działający program się zamknie.
pub fn wait_until_closed() {
    use std::os::windows::fs::OpenOptionsExt;
    let Some(lock) = webview_dir().map(|dir| dir.join("EBWebView").join("lockfile")) else { return };
    for _ in 0..100 {
        let locked = lock.exists() && std::fs::OpenOptions::new().read(true).write(true).share_mode(0).open(&lock).is_err();
        if !locked {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Zamyka działający SQL Client (każdą wersję z `--quit`): uruchamia ten plik z `--quit` - jedna instancja przekazuje
/// to działającemu programowi, który kończy pracę - i czeka, aż się zamknie.
pub fn quit_running() {
    if let Ok(exe) = std::env::current_exe() {
        if let Ok(mut child) = Command::new(exe).arg("--quit").spawn() {
            let _ = child.wait();
        }
    }
    wait_until_closed();
}

/// Zainstalowany plik bywa w użyciu (proces `--mcp` uruchomiony przez agenta AI) - Windows nie pozwala go nadpisać, ale
/// pozwala zmienić nazwę. Stary plik dostaje nazwę `sql-client.<czas>.old`; takie pliki z poprzednich aktualizacji są
/// usuwane, o ile nic ich już nie używa.
fn move_aside_installed_exe() -> Result<(), String> {
    let directory = install_dir();
    if let Ok(entries) = std::fs::read_dir(&directory) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().is_some_and(|extension| extension == "old") {
                let _ = std::fs::remove_file(path);
            }
        }
    }
    let installed = installed_exe();
    if !installed.exists() {
        return Ok(());
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    std::fs::rename(&installed, directory.join(format!("sql-client.{stamp}.old")))
        .map_err(|error| format!("Moving the previous version aside: {error}"))
}

/// Kopiuje `source` w miejsce zainstalowanego programu (poprzedni plik odsuwany na bok, bo bywa w użyciu).
pub fn replace_installed_exe(source: &Path) -> Result<(), String> {
    std::fs::create_dir_all(install_dir()).map_err(|error| error.to_string())?;
    move_aside_installed_exe()?;
    std::fs::copy(source, installed_exe()).map(|_| ()).map_err(|error| format!("Copying the program: {error}"))
}

/// Instalacja z wyborami ze strony instalatora; zainstalowaną kopię uruchamia wywołujący.
pub fn install(choices: &InstallChoices) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    quit_running();
    replace_installed_exe(&exe)?;
    for (folder, wanted) in [(&FOLDERID_Programs, choices.start_menu), (&FOLDERID_Desktop, choices.desktop)] {
        let Some(shortcut) = known_folder(folder).map(|dir| dir.join(SHORTCUT_NAME)) else { continue };
        if wanted {
            create_shortcut(&shortcut)?;
        } else {
            let _ = std::fs::remove_file(shortcut);
        }
    }
    if choices.associate {
        crate::assoc::register(&installed_exe()).map_err(|error| format!("Registering for .sql files: {error}"))?;
    }
    register_uninstall().map_err(|error| format!("Registering the program: {error}"))
}

/// Uruchamia zainstalowaną kopię (po instalacji).
pub fn launch_installed() -> Result<(), String> {
    Command::new(installed_exe()).spawn().map(|_| ()).map_err(|error| format!("Starting the installed program: {error}"))
}

fn create_shortcut(shortcut: &Path) -> Result<(), String> {
    let quote = |path: &Path| format!("'{}'", path.display().to_string().replace('\'', "''"));
    let script = format!(
        "$s = (New-Object -ComObject WScript.Shell).CreateShortcut({}); $s.TargetPath = {}; $s.WorkingDirectory = {}; $s.Description = 'SQL client with sensitive data masking and an MCP server'; $s.Save()",
        quote(shortcut),
        quote(&installed_exe()),
        quote(&install_dir()),
    );
    let status = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .creation_flags(CREATE_NO_WINDOW)
        .status()
        .map_err(|error| format!("Creating the shortcut: {error}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("Cannot create the shortcut {}.", shortcut.display()))
    }
}

fn register_uninstall() -> windows::core::Result<()> {
    let exe = installed_exe().display().to_string();
    set_string(UNINSTALL_KEY, "DisplayName", "SQL Client")?;
    set_string(UNINSTALL_KEY, "DisplayIcon", &format!("\"{exe}\",0"))?;
    set_string(UNINSTALL_KEY, "DisplayVersion", env!("CARGO_PKG_VERSION"))?;
    set_string(UNINSTALL_KEY, "Publisher", "SQL Client")?;
    set_string(UNINSTALL_KEY, "InstallLocation", &install_dir().display().to_string())?;
    set_string(UNINSTALL_KEY, "UninstallString", &format!("\"{exe}\" --uninstall"))?;
    set_dword(UNINSTALL_KEY, "NoModify", 1)?;
    set_dword(UNINSTALL_KEY, "NoRepair", 1)?;
    let size_kb = std::fs::metadata(installed_exe()).map(|metadata| metadata.len() / 1024).unwrap_or(0);
    set_dword(UNINSTALL_KEY, "EstimatedSize", size_kb as u32)
}

/// `sql-client.exe --uninstall` (z „Aplikacje i funkcje”): po potwierdzeniu zamyka działający program, usuwa skróty,
/// wpis odinstalowania, dane WebView2 i katalog programu. Połączenia, ustawienia i hasła zostają.
pub fn uninstall() {
    let question = HSTRING::from(
        "Uninstall SQL Client?\n\nThe program and its shortcuts will be removed. Connections, settings and saved passwords are kept.",
    );
    if unsafe { MessageBoxW(None, &question, w!("SQL Client"), MB_YESNO | MB_ICONQUESTION) } != IDYES {
        return;
    }
    quit_running();
    crate::assoc::unregister();
    for folder in [&FOLDERID_Programs, &FOLDERID_Desktop] {
        if let Some(dir) = known_folder(folder) {
            let _ = std::fs::remove_file(dir.join(SHORTCUT_NAME));
        }
    }
    unsafe {
        let _ = RegDeleteTreeW(HKEY_CURRENT_USER, &HSTRING::from(UNINSTALL_KEY));
    }
    // Działający exe nie usunie sam siebie: cmd robi to chwilę po zakończeniu tego procesu. Tylko dokładnie te katalogi.
    let mut script = format!("ping -n 3 127.0.0.1 >nul & rmdir /s /q \"{}\"", install_dir().display());
    if let Some(webview) = webview_dir() {
        script.push_str(&format!(" & rmdir /s /q \"{}\"", webview.display()));
    }
    let _ = Command::new("cmd.exe").raw_arg("/c").raw_arg(script).creation_flags(CREATE_NO_WINDOW).spawn();
}

fn known_folder(id: &GUID) -> Option<PathBuf> {
    unsafe {
        let path = SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, None).ok()?;
        let text = path.to_string().ok();
        CoTaskMemFree(Some(path.0 as _));
        text.map(PathBuf::from)
    }
}

/// Wartość tekstowa (REG_SZ) w HKCU.
fn set_string(key: &str, name: &str, value: &str) -> windows::core::Result<()> {
    let data: Vec<u16> = value.encode_utf16().chain([0]).collect();
    unsafe {
        RegSetKeyValueW(
            HKEY_CURRENT_USER,
            &HSTRING::from(key),
            &HSTRING::from(name),
            REG_SZ.0,
            Some(data.as_ptr() as _),
            (data.len() * 2) as u32,
        )
        .ok()
    }
}

/// Wartość liczbowa (REG_DWORD) w HKCU.
fn set_dword(key: &str, name: &str, value: u32) -> windows::core::Result<()> {
    unsafe {
        RegSetKeyValueW(HKEY_CURRENT_USER, &HSTRING::from(key), &HSTRING::from(name), REG_DWORD.0, Some(&value as *const u32 as _), 4)
            .ok()
    }
}
