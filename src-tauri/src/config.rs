//! Konfiguracja połączeń i ustawień w `%APPDATA%\sql-client`. Hasła są w Menedżerze poświadczeń Windows,
//! nigdy w plikach JSON ani w odpowiedziach dla interfejsu i MCP. Build debug (`tauri dev`, testy) ma osobny katalog
//! `.dev-data` w katalogu projektu (w `.gitignore`) i osobną usługę haseł - instancja testowa nie rusza danych wersji
//! produkcyjnej.

use crate::masking::{default_rules, MaskMode, MaskRule};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

/// Usługa haseł w Menedżerze poświadczeń; build debug - osobna, testowa.
const KEYRING_SERVICE: &str = if cfg!(debug_assertions) { "sql-client-dev" } else { "sql-client" };

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Connection {
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    pub database: String,
    pub read_only: bool,
    pub timeout_seconds: u32,
    pub mcp_enabled: bool,
    pub color: String,
}

/// Połączenie bez danych adresowych - dla MCP.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSummary {
    pub id: String,
    pub name: String,
    pub read_only: bool,
    pub mcp_enabled: bool,
}

/// Ustawienia zmieniane tylko w aplikacji (MCP ich nie zmienia). Reguły maskowania definiuje użytkownik; nowa
/// instalacja startuje z regułami domyślnymi (`masking::default_rules`), które może zmienić albo usunąć.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(default)]
    pub mask_mode: MaskMode,
    #[serde(default)]
    pub mask_rules: Vec<MaskRule>,
    /// Czy użytkownik odrzucił propozycję instalacji.
    #[serde(default)]
    pub install_prompt_dismissed: bool,
    /// Czy zapisywać w historii zapytania użytkownika (domyślnie nie); zapytania MCP są zapisywane zawsze.
    #[serde(default)]
    pub save_user_history: bool,
}

/// Katalog danych: `%APPDATA%\sql-client`; build debug - `.dev-data` w katalogu projektu (poza `src-tauri`, żeby zapis
/// historii nie przebudowywał programu w `tauri dev`).
pub fn app_dir() -> PathBuf {
    if cfg!(debug_assertions) {
        return Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join(".dev-data");
    }
    let base = std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    base.join("sql-client")
}

fn read_json<T: for<'de> Deserialize<'de> + Default>(path: &Path) -> Result<T, String> {
    match fs::read_to_string(path) {
        Ok(content) => serde_json::from_str(&content).map_err(|error| format!("Niepoprawny plik {}: {error}", path.display())),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(error) => Err(format!("Cannot read {}: {error}", path.display())),
    }
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let content = serde_json::to_string_pretty(value).map_err(|error| error.to_string())?;
    fs::write(path, content).map_err(|error| format!("Cannot write {}: {error}", path.display()))
}

pub fn load_connections() -> Result<Vec<Connection>, String> {
    read_json(&app_dir().join("connections.json"))
}

pub fn save_connections(connections: &[Connection]) -> Result<(), String> {
    write_json(&app_dir().join("connections.json"), &connections)
}

/// Globalny wyłącznik MCP (tray, okno MCP) - osobny plik, bo okno zapisuje `settings.json` w całości i nadpisałoby
/// zmianę z traya.
#[derive(Serialize, Deserialize)]
struct McpSwitch {
    enabled: bool,
}

impl Default for McpSwitch {
    fn default() -> Self {
        Self { enabled: true }
    }
}

pub fn load_mcp_enabled() -> bool {
    read_json::<McpSwitch>(&app_dir().join("mcp.json")).map(|switch| switch.enabled).unwrap_or(true)
}

pub fn save_mcp_enabled(enabled: bool) -> Result<(), String> {
    write_json(&app_dir().join("mcp.json"), &McpSwitch { enabled })
}

/// Stan aktualizacji (update.rs) - osobny plik, jak `mcp.json`: ostatnio sprawdzone wydanie, ukryta wersja, wersja
/// z ostatniego uruchomienia (do notatek wydania po aktualizacji) i wyłączenie automatycznego sprawdzania.
#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct UpdateState {
    pub latest: Option<serde_json::Value>,
    pub dismissed: Option<String>,
    pub last_version: Option<String>,
    /// `true` - bez automatycznego sprawdzania (domyślnie sprawdza).
    pub auto_check_off: bool,
}

pub fn load_update_state() -> UpdateState {
    read_json(&app_dir().join("update.json")).unwrap_or_default()
}

pub fn save_update_state(state: &UpdateState) -> Result<(), String> {
    write_json(&app_dir().join("update.json"), state)
}

/// Ustawienia; nowa instalacja (bez `settings.json`) dostaje reguły domyślne - zapisane przy pierwszym zapisie
/// ustawień, potem zmienia je już tylko użytkownik.
pub fn load_settings() -> Result<Settings, String> {
    let path = app_dir().join("settings.json");
    if !path.exists() {
        return Ok(Settings { mask_rules: default_rules(), ..Settings::default() });
    }
    read_json(&path)
}

pub fn save_settings(settings: &Settings) -> Result<(), String> {
    write_json(&app_dir().join("settings.json"), settings)
}

fn keyring_entry(connection_id: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, connection_id).map_err(|error| format!("Credential Manager: {error}"))
}

pub fn set_password(connection_id: &str, password: &str) -> Result<(), String> {
    keyring_entry(connection_id)?.set_password(password).map_err(|error| format!("Credential Manager: {error}"))
}

pub fn get_password(connection_id: &str) -> Result<String, String> {
    match keyring_entry(connection_id)?.get_password() {
        Ok(password) => Ok(password),
        Err(keyring::Error::NoEntry) => Ok(String::new()),
        Err(error) => Err(format!("Credential Manager: {error}")),
    }
}

pub fn has_password(connection_id: &str) -> bool {
    matches!(get_password(connection_id), Ok(password) if !password.is_empty())
}

pub fn delete_password(connection_id: &str) -> Result<(), String> {
    match keyring_entry(connection_id)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(format!("Credential Manager: {error}")),
    }
}

/// Grupa z pliku opcji klienta mysql (np. `[client]`).
#[derive(Clone, Debug, PartialEq)]
pub struct OptionGroup {
    pub group: String,
    pub values: HashMap<String, String>,
}

/// Odczyt pliku opcji klienta mysql (format INI). Wartości mogą być w cudzysłowach.
pub fn parse_option_file(content: &str) -> Vec<OptionGroup> {
    let mut groups: Vec<OptionGroup> = Vec::new();
    for raw_line in content.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            groups.push(OptionGroup { group: line[1..line.len() - 1].trim().to_string(), values: HashMap::new() });
            continue;
        }
        if let (Some(group), Some((key, value))) = (groups.last_mut(), line.split_once('=')) {
            let value = value.trim().trim_matches('"').trim_matches('\'').to_string();
            group.values.insert(key.trim().replace('-', "_").to_lowercase(), value);
        }
    }
    groups
}

/// Połączenia z grup pliku opcji zaczynających się od `client`, które mają host i użytkownika - po jednym na grupę,
/// nazwane jak grupa. Brakujące wartości grupy z sufiksem są brane z `[client]` (jak w kliencie mysql z
/// `--defaults-group-suffix`). Każde połączenie jest domyślnie tylko do odczytu - nazwę, tryb, limit i kolor
/// ustawia potem użytkownik. Zwraca połączenia i hasła indeksowane id połączenia.
pub fn connections_from_option_file(content: &str) -> (Vec<Connection>, HashMap<String, String>) {
    let groups = parse_option_file(content);
    let base = groups.iter().find(|group| group.group == "client").map(|group| group.values.clone()).unwrap_or_default();
    let mut connections = Vec::new();
    let mut passwords = HashMap::new();
    for group in groups.iter().filter(|group| group.group.starts_with("client")) {
        let value = |key: &str| group.values.get(key).or_else(|| base.get(key)).cloned();
        let (Some(host), Some(user)) = (value("host"), value("user")) else {
            continue;
        };
        let id = uuid::Uuid::new_v4().to_string();
        if let Some(password) = value("password") {
            passwords.insert(id.clone(), password);
        }
        connections.push(Connection {
            id,
            name: group.group.clone(),
            host,
            port: value("port").and_then(|port| port.parse().ok()).unwrap_or(3306),
            user,
            database: value("database").unwrap_or_default(),
            read_only: true,
            timeout_seconds: 30,
            mcp_enabled: true,
            color: "#2e436e".to_string(),
        });
    }
    (connections, passwords)
}

#[cfg(test)]
mod tests {
    use super::*;

    const OPTION_FILE: &str = "[client]\nhost=db.example.com\nuser=reader\npassword=\"secret\"\ndatabase=main_db\n\n\
        [clientalpha]\nhost=127.0.0.1\nport=3307\nuser=dev\npassword=devpass\ndatabase=alpha_db\n\n\
        [clientbeta]\ndatabase=beta_db\n\n[mysqldump]\nquick\n";

    #[test]
    fn parses_option_file_groups() {
        let groups = parse_option_file(OPTION_FILE);
        assert_eq!(groups.len(), 4);
        assert_eq!(groups[0].values.get("password"), Some(&"secret".to_string()), "Quotes should be removed");
    }

    #[test]
    fn builds_connections_with_inheritance_from_client_group() {
        let (connections, passwords) = connections_from_option_file(OPTION_FILE);
        let names: Vec<&str> = connections.iter().map(|connection| connection.name.as_str()).collect();
        assert_eq!(names, vec!["client", "clientalpha", "clientbeta"], "Connections should be named after their groups");

        let beta = &connections[2];
        assert_eq!(beta.host, "db.example.com", "Suffixed group should inherit host from [client]");
        assert_eq!(beta.database, "beta_db");
        assert_eq!(passwords.get(&beta.id), Some(&"secret".to_string()));

        let alpha = &connections[1];
        assert_eq!(alpha.port, 3307);
        assert!(connections.iter().all(|connection| connection.read_only), "Imported connections should be read-only until the user changes them");
    }

    #[test]
    fn connection_json_has_no_password() {
        let (connections, _) = connections_from_option_file(OPTION_FILE);
        let json = serde_json::to_string(&connections).unwrap();
        assert!(!json.contains("secret") && !json.contains("devpass"), "Passwords must not be serialized");
    }
}
