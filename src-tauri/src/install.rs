//! Instalacja programu jako jednego pliku: kopia do `%LOCALAPPDATA%\Programs\sql-client` i skrót w menu Start
//! (bez uprawnień administratora); odinstalowanie usuwa skrót i katalog po zamknięciu programu.

use serde::Serialize;
use std::os::windows::process::CommandExt;
use std::path::PathBuf;
use std::process::Command;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const SHORTCUT_NAME: &str = "SQL Client.lnk";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallStatus {
    pub installed: bool,
    pub running_installed_copy: bool,
    pub exe_path: String,
    pub install_dir: String,
}

fn install_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    base.join("Programs").join("sql-client")
}

pub fn installed_exe() -> PathBuf {
    install_dir().join("sql-client.exe")
}

fn shortcut_path() -> Option<PathBuf> {
    std::env::var_os("APPDATA")
        .map(PathBuf::from)
        .map(|base| base.join("Microsoft").join("Windows").join("Start Menu").join("Programs").join(SHORTCUT_NAME))
}

pub fn status() -> Result<InstallStatus, String> {
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    Ok(InstallStatus {
        installed: installed_exe().exists(),
        running_installed_copy: is_installed_copy(),
        exe_path: exe.display().to_string(),
        install_dir: install_dir().display().to_string(),
    })
}

fn powershell_quote(path: &std::path::Path) -> String {
    format!("'{}'", path.display().to_string().replace('\'', "''"))
}

/// Zainstalowany plik bywa w użyciu (proces `--mcp` uruchomiony przez Claude Code, działająca kopia programu) - Windows
/// nie pozwala go nadpisać, ale pozwala zmienić nazwę. Stary plik dostaje nazwę `sql-client.<czas>.old`; takie pliki
/// z poprzednich aktualizacji są usuwane, o ile nic ich już nie używa.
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

/// Czy działa zainstalowana kopia (a nie np. plik w Pobranych albo build debug).
pub fn is_installed_copy() -> bool {
    std::env::current_exe().ok().and_then(|exe| exe.parent().map(|parent| parent == install_dir())).unwrap_or(false)
}

/// Kopiuje `source` w miejsce zainstalowanego programu (poprzedni plik odsuwany na bok, bo bywa w użyciu).
pub fn replace_installed_exe(source: &std::path::Path) -> Result<(), String> {
    std::fs::create_dir_all(install_dir()).map_err(|error| error.to_string())?;
    move_aside_installed_exe()?;
    std::fs::copy(source, installed_exe()).map(|_| ()).map_err(|error| format!("Copying the program: {error}"))
}

/// Kopiuje bieżący plik programu do katalogu instalacji, tworzy skrót i uruchamia zainstalowaną kopię.
pub fn install() -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    replace_installed_exe(&exe)?;
    if let Some(shortcut) = shortcut_path() {
        let script = format!(
            "$s = (New-Object -ComObject WScript.Shell).CreateShortcut({}); $s.TargetPath = {}; $s.WorkingDirectory = {}; $s.Save()",
            powershell_quote(&shortcut),
            powershell_quote(&installed_exe()),
            powershell_quote(&install_dir()),
        );
        let status = Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .creation_flags(CREATE_NO_WINDOW)
            .status()
            .map_err(|error| format!("Creating the shortcut: {error}"))?;
        if !status.success() {
            return Err("Cannot create the Start menu shortcut.".to_string());
        }
    }
    Command::new(installed_exe()).spawn().map_err(|error| format!("Starting the installed copy: {error}"))?;
    Ok(())
}

/// Usuwa skrót i - po zamknięciu programu - katalog instalacji. Konfiguracja w `%APPDATA%\sql-client` zostaje.
pub fn uninstall() -> Result<(), String> {
    if let Some(shortcut) = shortcut_path() {
        let _ = std::fs::remove_file(shortcut);
    }
    let directory = install_dir();
    let command = format!("timeout /t 2 /nobreak >nul & rmdir /s /q \"{}\"", directory.display());
    Command::new("cmd")
        .args(["/c", &command])
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|error| format!("Removing the program folder: {error}"))?;
    Ok(())
}
