//! Pliki `.sql` przekazane programowi (dwuklik po skojarzeniu, „Otwórz za pomocą”): przy starcie z argumentów
//! wiersza poleceń, a przy działającym programie - z argumentów drugiego uruchomienia (jedna instancja, lib.rs).
//! Do tego systemowe okno „Otwórz” (Ctrl+O, `pick`). Strona otwiera każdy w nowej zakładce, tylko do odczytu.

use serde::Serialize;
use std::path::Path;

/// Większych plików nie wczytujemy do edytora.
const MAX_FILE_BYTES: u64 = 20 * 1024 * 1024;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct OpenedFile {
    pub path: String,
    pub name: String,
    /// Treść pliku albo null, gdy się nie dało (wtedy `error`).
    pub text: Option<String>,
    pub error: Option<String>,
    /// Połączenie zakładki (narzędzie MCP `open_file`); bez niego - połączenie aktywnej zakładki.
    pub connection_id: Option<String>,
}

/// Pliki z argumentów (bez przełączników `--…`); ścieżki względne liczone od `cwd`.
pub fn from_arguments(arguments: impl IntoIterator<Item = String>, cwd: &Path) -> Vec<OpenedFile> {
    arguments.into_iter().filter(|argument| !argument.starts_with("--")).map(|argument| read(&cwd.join(argument))).collect()
}

/// Systemowe okno „Otwórz” (Ctrl+O): pliki `.sql`, kilka naraz, modalne dla okna `owner` (HWND); `folder` - folder
/// startowy, bez niego wybiera Windows. Anulowane - pusta lista.
pub fn pick(owner: isize, folder: Option<String>) -> Result<Vec<OpenedFile>, String> {
    use windows::core::{w, HRESULT, HSTRING};
    use windows::Win32::Foundation::{ERROR_CANCELLED, HWND};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
        COINIT_DISABLE_OLE1DDE,
    };
    use windows::Win32::UI::Shell::Common::COMDLG_FILTERSPEC;
    use windows::Win32::UI::Shell::{
        FileOpenDialog, IFileOpenDialog, IShellItem, SHCreateItemFromParsingName, FOS_ALLOWMULTISELECT, FOS_FILEMUSTEXIST,
        SIGDN_FILESYSPATH,
    };
    unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE).ok().map_err(|error| error.to_string())?;
        let paths = (|| -> windows::core::Result<Vec<String>> {
            let dialog: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
            dialog.SetFileTypes(&[
                COMDLG_FILTERSPEC { pszName: w!("SQL files (*.sql)"), pszSpec: w!("*.sql") },
                COMDLG_FILTERSPEC { pszName: w!("All files (*.*)"), pszSpec: w!("*.*") },
            ])?;
            dialog.SetOptions(dialog.GetOptions()? | FOS_ALLOWMULTISELECT | FOS_FILEMUSTEXIST)?;
            // Folderu, którego już nie ma, nie da się ustawić - wtedy wybiera Windows.
            if let Some(folder) = folder {
                if let Ok(item) = SHCreateItemFromParsingName::<_, _, IShellItem>(&HSTRING::from(folder), None) {
                    dialog.SetFolder(&item)?;
                }
            }
            match dialog.Show(Some(HWND(owner as _))) {
                Err(error) if error.code() == HRESULT::from_win32(ERROR_CANCELLED.0) => return Ok(Vec::new()),
                result => result?,
            }
            let items = dialog.GetResults()?;
            let mut paths = Vec::new();
            for index in 0..items.GetCount()? {
                let name = items.GetItemAt(index)?.GetDisplayName(SIGDN_FILESYSPATH)?;
                let path = name.to_string();
                CoTaskMemFree(Some(name.0 as _));
                paths.push(path?);
            }
            Ok(paths)
        })();
        CoUninitialize();
        Ok(paths.map_err(|error| error.to_string())?.iter().map(|path| read(Path::new(path))).collect())
    }
}

fn read(path: &Path) -> OpenedFile {
    let name = path.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_else(|| path.display().to_string());
    let content = std::fs::metadata(path)
        .map_err(|error| error.to_string())
        .and_then(|metadata| {
            if metadata.len() > MAX_FILE_BYTES {
                Err(format!("The file is larger than {} MB.", MAX_FILE_BYTES / 1024 / 1024))
            } else {
                std::fs::read(path).map_err(|error| error.to_string())
            }
        })
        .map(|bytes| {
            let text = String::from_utf8_lossy(&bytes).into_owned();
            text.strip_prefix('\u{feff}').map(str::to_owned).unwrap_or(text)
        });
    let (text, error) = match content {
        Ok(text) => (Some(text), None),
        Err(error) => (None, Some(error)),
    };
    OpenedFile { path: path.display().to_string(), name, text, error, connection_id: None }
}
