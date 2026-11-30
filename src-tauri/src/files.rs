//! Pliki `.sql` przekazane programowi (dwuklik po skojarzeniu, „Otwórz za pomocą”): przy starcie z argumentów
//! wiersza poleceń, a przy działającym programie - z argumentów drugiego uruchomienia (jedna instancja, lib.rs).
//! Strona otwiera każdy w nowej zakładce, tylko do odczytu.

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
