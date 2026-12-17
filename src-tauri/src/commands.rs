//! Komendy wywoływane przez interfejs aplikacji.

use crate::config::{self, Connection, Settings};
use crate::engine::{format_rows, Engine, HistoryEntry, Page, QueryStatus, SortKey, Source, TableOpened};
use crate::install;
use crate::update;
use crate::InstallerMode;
use std::sync::atomic::Ordering;
use tauri::Manager;
use crate::masking::{ColumnMaskState, ColumnRef, MaskPlan, MaskRule};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Arc;
use tauri::{AppHandle, State};

type EngineState<'a> = State<'a, Arc<Engine>>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionView {
    #[serde(flatten)]
    pub connection: Connection,
    pub has_password: bool,
}

#[tauri::command]
pub fn list_connections() -> Result<Vec<ConnectionView>, String> {
    Ok(config::load_connections()?
        .into_iter()
        .map(|connection| ConnectionView { has_password: config::has_password(&connection.id), connection })
        .collect())
}

/// Zapisuje połączenie; hasło (gdy podane) trafia do Menedżera poświadczeń. Zwraca id połączenia.
#[tauri::command]
pub async fn save_connection(engine: EngineState<'_>, mut connection: Connection, password: Option<String>) -> Result<String, String> {
    if connection.name.trim().is_empty() || connection.host.trim().is_empty() {
        return Err("Enter a name and a host.".to_string());
    }
    if connection.id.is_empty() {
        connection.id = uuid::Uuid::new_v4().to_string();
    }
    let mut connections = config::load_connections()?;
    match connections.iter_mut().find(|existing| existing.id == connection.id) {
        Some(existing) => *existing = connection.clone(),
        None => connections.push(connection.clone()),
    }
    config::save_connections(&connections)?;
    if let Some(password) = password.filter(|password| !password.is_empty()) {
        config::set_password(&connection.id, &password)?;
    }
    engine.reset_pool(&connection.id).await;
    Ok(connection.id)
}

#[tauri::command]
pub async fn delete_connection(engine: EngineState<'_>, id: String) -> Result<(), String> {
    let mut connections = config::load_connections()?;
    connections.retain(|connection| connection.id != id);
    config::save_connections(&connections)?;
    config::delete_password(&id)?;
    engine.reset_pool(&id).await;
    Ok(())
}

#[tauri::command]
/// Test z wartości formularza bez zapisu; puste hasło - zapisane hasło połączenia.
pub async fn test_connection(engine: EngineState<'_>, connection: Connection, password: Option<String>) -> Result<String, String> {
    engine.test_connection(&connection, password).await
}

/// Import połączeń z pliku opcji klienta mysql. Plik czyta program - treść nie wraca do interfejsu.
/// Połączenie o tej samej nazwie jest zastępowane. Zwraca nazwy zaimportowanych połączeń.
#[tauri::command]
pub async fn import_option_file(engine: EngineState<'_>, path: String) -> Result<Vec<String>, String> {
    let content = std::fs::read_to_string(path.trim().trim_matches('"')).map_err(|error| format!("Cannot read the file: {error}"))?;
    let (imported, passwords) = config::connections_from_option_file(&content);
    if imported.is_empty() {
        return Err("The file has no [client…] groups with a host and a user.".to_string());
    }
    let mut connections = config::load_connections()?;
    let mut names = Vec::new();
    for mut connection in imported {
        if let Some(existing) = connections.iter().find(|existing| existing.name == connection.name) {
            let old_id = existing.id.clone();
            if let Some(password) = passwords.get(&connection.id) {
                config::set_password(&old_id, password)?;
            }
            connection.id = old_id.clone();
            engine.reset_pool(&old_id).await;
            connections.retain(|existing| existing.id != old_id);
        } else if let Some(password) = passwords.get(&connection.id) {
            config::set_password(&connection.id, password)?;
        }
        names.push(connection.name.clone());
        connections.push(connection);
    }
    config::save_connections(&connections)?;
    Ok(names)
}

#[tauri::command]
pub fn start_query(engine: EngineState<'_>, connection_id: String, sql: String) -> Result<String, String> {
    engine.start_query(&connection_id, &sql, Source::User)
}

#[tauri::command]
pub fn query_status(engine: EngineState<'_>, query_id: String) -> Result<QueryStatus, String> {
    engine.status(&query_id)
}

#[tauri::command]
pub async fn cancel_query(engine: EngineState<'_>, query_id: String) -> Result<(), String> {
    engine.cancel(&query_id).await
}

/// Strona wyniku: z pamięci, a dla tabeli otwartej przez `open_table` - z bazy (stronicowanie po stronie serwera).
#[tauri::command]
pub async fn get_page(engine: EngineState<'_>, result_id: String, page: usize, page_size: usize, sort: Vec<SortKey>) -> Result<Page, String> {
    if engine.is_table_result(&result_id) {
        engine.table_page(&result_id, page, page_size, &sort).await
    } else {
        engine.page(&result_id, page, page_size, &sort)
    }
}

/// Otwiera tabelę ze stronicowaniem po stronie serwera (panel schematu): kolumny i szacowana liczba wierszy.
#[tauri::command]
pub async fn open_table(engine: EngineState<'_>, connection_id: String, table: String) -> Result<TableOpened, String> {
    engine.open_table(&connection_id, &table).await
}

/// Dokładna liczba wierszy tabeli otwartej przez `open_table` (`COUNT(*)`).
#[tauri::command]
pub async fn count_table_rows(engine: EngineState<'_>, result_id: String) -> Result<u64, String> {
    engine.count_table_rows(&result_id).await
}

#[tauri::command]
pub fn release_result(engine: EngineState<'_>, result_id: String) {
    engine.release(&result_id);
}

#[tauri::command]
/// `tab_rules` - reguły tylko tej zakładki wyników (Configure → „Apply to this tab”), przed regułami użytkownika.
pub fn column_states(engine: EngineState<'_>, result_id: String, tab_rules: Option<Vec<MaskRule>>) -> Result<Vec<ColumnMaskState>, String> {
    engine.column_states(&result_id, &tab_rules.unwrap_or_default())
}

#[derive(Deserialize)]
pub struct SchemaColumnRef {
    pub table: String,
    pub name: String,
    /// Typ kolumny ze schematu (np. `int(10) unsigned`) - reguły pomijające liczby i daty go sprawdzają.
    #[serde(rename = "type", default)]
    pub column_type: String,
}

/// Stan maskowania kolumny z samych reguł i wszystkie pasujące reguły (w kolejności sprawdzania).
#[derive(Serialize)]
pub struct SchemaColumnMask {
    #[serde(flatten)]
    pub state: ColumnMaskState,
    pub rules: Vec<String>,
}

/// Stan maskowania kolumn tabel według samych reguł użytkownika (bez wartości) - znacznik w panelu schematu.
#[tauri::command]
pub fn rule_mask_states(columns: Vec<SchemaColumnRef>) -> Result<Vec<SchemaColumnMask>, String> {
    let settings = config::load_settings()?;
    let references: Vec<ColumnRef> = columns
        .into_iter()
        .map(|column| ColumnRef { number_or_date: crate::masking::is_number_or_date_type(&column.column_type), name: column.name, table: column.table })
        .collect();
    let plan = MaskPlan::new(&references, &[], &settings.mask_rules);
    Ok((0..references.len()).map(|column| SchemaColumnMask { state: plan.column_state(column), rules: plan.matching_rules(column) }).collect())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyRequest {
    pub result_id: String,
    /// "markdown", "tsv", "csv"
    pub format: String,
    /// Indeksy wierszy (strona albo zaznaczenie); brak - cały wynik.
    pub row_indexes: Option<Vec<usize>>,
    pub masked: bool,
    /// Reguły tylko tej zakładki wyników, sprawdzane przed regułami użytkownika.
    #[serde(default)]
    pub tab_rules: Vec<MaskRule>,
}

#[tauri::command]
pub fn copy_text(engine: EngineState<'_>, request: CopyRequest) -> Result<String, String> {
    let settings = config::load_settings()?;
    let (columns, rows) = engine.rows_for(&request.result_id, request.row_indexes.as_deref(), None)?;
    let rules: Vec<MaskRule> = request.tab_rules.iter().chain(settings.mask_rules.iter()).cloned().collect();
    Ok(format_rows(&columns, &rows, &request.format, request.masked.then_some(rules.as_slice()), settings.mask_mode))
}

/// Reguły domyślne do okna „Add default rules” (użytkownik wybiera, które dodać).
#[tauri::command]
pub fn default_mask_rules() -> Vec<crate::masking::MaskRule> {
    crate::masking::default_rules()
}

#[tauri::command]
pub fn get_settings() -> Result<Settings, String> {
    config::load_settings()
}

#[tauri::command]
pub fn save_settings(settings: Settings) -> Result<(), String> {
    config::save_settings(&settings)
}

/// Globalny wyłącznik MCP (ten sam co w menu traya).
#[tauri::command]
pub fn get_mcp_enabled(state: State<'_, crate::tray::McpState>) -> bool {
    state.enabled()
}

#[tauri::command]
pub fn set_mcp_enabled(app: AppHandle, enabled: bool) -> Result<(), String> {
    crate::tray::set_mcp_enabled(&app, enabled)
}

/// Zamknięcie programu (po potwierdzeniu w oknie) - kończy też most MCP.
#[tauri::command]
pub fn quit_app(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
pub fn history(engine: EngineState<'_>) -> Vec<HistoryEntry> {
    engine.history()
}

/// Schemat bazy połączenia dla panelu: bez `table` - lista tabel z szacowaną liczbą wierszy; z `table` - kolumny,
/// indeksy, klucze obce i odwołania z innych tabel (ta sama logika co narzędzie MCP `describe_schema`).
#[tauri::command]
pub async fn describe_schema(engine: EngineState<'_>, connection_id: String, table: Option<String>) -> Result<serde_json::Value, String> {
    engine.describe_schema(&connection_id, table.as_deref()).await
}

#[tauri::command]
pub async fn generation_expression(engine: EngineState<'_>, connection_id: String, table: String, column: String) -> Result<String, String> {
    engine.generation_expression(&connection_id, &table, &column).await
}

#[tauri::command]
pub async fn show_create_table(engine: EngineState<'_>, connection_id: String, table: String) -> Result<String, String> {
    engine.show_create_table(&connection_id, &table).await
}

#[tauri::command]
pub async fn schema_columns(engine: EngineState<'_>, connection_id: String) -> Result<serde_json::Value, String> {
    engine.schema_columns(&connection_id).await
}

#[tauri::command]
pub fn clear_history(engine: EngineState<'_>, user: bool, claude: bool) -> Result<(), String> {
    engine.clear_history(user, claude)
}

#[tauri::command]
pub async fn schema_completion(engine: EngineState<'_>, connection_id: String) -> Result<HashMap<String, Vec<String>>, String> {
    engine.schema_completion(&connection_id).await
}

/// Szerokość okna instalatora (piksele logiczne); wysokość dopasowuje strona.
pub const INSTALLER_WIDTH: f64 = 560.0;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallerInfo {
    pub directory: String,
}

/// Dane strony instalatora, gdy okno ją pokazuje (install.rs:installer_mode), inaczej null.
#[tauri::command]
pub fn installer_info(mode: State<'_, InstallerMode>) -> Option<InstallerInfo> {
    mode.active().then(|| InstallerInfo { directory: install::install_dir().display().to_string() })
}

/// Wysokość okna instalatora dopasowana do strony (piksele logiczne), okno na środku ekranu.
#[tauri::command]
pub fn installer_fit(app: AppHandle, height: f64) -> Result<(), String> {
    let window = app.get_webview_window("main").ok_or("No window")?;
    window.set_size(tauri::LogicalSize::new(INSTALLER_WIDTH, height)).map_err(|error| error.to_string())?;
    window.center().map_err(|error| error.to_string())
}

/// „Run without installing”: okno instalatora staje się zwykłym oknem programu, startują tray i MCP.
#[tauri::command]
pub fn installer_skip(app: AppHandle, mode: State<'_, InstallerMode>) -> Result<(), String> {
    mode.0.store(false, Ordering::Relaxed);
    let window = app.get_webview_window("main").ok_or("No window")?;
    let configure = || -> tauri::Result<()> {
        window.set_title(crate::APP_TITLE)?;
        window.set_resizable(true)?;
        window.set_maximizable(true)?;
        window.maximize()
    };
    configure().map_err(|error| error.to_string())?;
    crate::start_services(&app).map_err(|error| error.to_string())
}

/// „Install”: instaluje, uruchamia zainstalowaną kopię i kończy instalator. Kopiowanie i czekanie na zamknięcie
/// działającego programu - poza wątkiem okna.
#[tauri::command]
pub async fn install_app(app: AppHandle, choices: install::InstallChoices) -> Result<(), String> {
    let associate = choices.associate;
    blocking(move || install::install(&choices)).await??;
    install::launch_installed()?;
    // Windows nie pozwala programowi ustawić się jako domyślny dla .sql - wybiera użytkownik w Ustawieniach.
    if associate {
        crate::assoc::open_default_apps();
    }
    app.exit(0);
    Ok(())
}

/// Pliki `.sql` z argumentów uruchomienia - oddawane raz (strona otwiera je po starcie).
#[tauri::command]
pub fn take_open_files(pending: State<'_, crate::PendingFiles>) -> Vec<crate::files::OpenedFile> {
    std::mem::take(&mut *pending.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner()))
}

/// Ctrl+O: systemowe okno „Otwórz” nad głównym oknem, `folder` - folder startowy; wybrane pliki .sql (anulowane -
/// pusta lista). Okno czeka na wybór - poza wątkiem okna.
#[tauri::command]
pub async fn open_file_dialog(window: tauri::WebviewWindow, folder: Option<String>) -> Result<Vec<crate::files::OpenedFile>, String> {
    let owner = window.hwnd().map_err(|error| error.to_string())?.0 as isize;
    blocking(move || crate::files::pick(owner, folder)).await?
}

/// Systemowy dźwięk błędu Windows (np. Ctrl+S w zakładce z plikiem tylko do odczytu).
#[tauri::command]
pub fn error_beep() {
    unsafe {
        let _ = windows::Win32::System::Diagnostics::Debug::MessageBeep(windows::Win32::UI::WindowsAndMessaging::MB_ICONERROR);
    }
}

/// Zapytania do GitHuba blokują wątek - poza wątkiem okna.
async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn update_check(manual: bool) -> Result<update::UpdateCheck, String> {
    blocking(move || update::check(manual)).await?
}

#[tauri::command]
pub fn update_dismiss(version: String) -> Result<(), String> {
    update::dismiss(&version)
}

/// Wersja programu (w buildzie debug - także udawana, jak przy sprawdzaniu aktualizacji).
#[tauri::command]
pub fn app_version() -> String {
    update::current_version()
}

#[tauri::command]
pub fn update_get_auto_check() -> bool {
    update::auto_check()
}

#[tauri::command]
pub fn update_set_auto_check(enabled: bool) -> Result<(), String> {
    update::set_auto_check(enabled)
}

/// „Install and restart”: pobiera i uruchamia nową wersję, a ten program kończy (nowa czeka na jego zamknięcie).
#[tauri::command]
pub async fn update_install(app: AppHandle) -> Result<(), String> {
    blocking(update::download_and_launch).await??;
    app.exit(0);
    Ok(())
}

#[tauri::command]
pub async fn update_notes() -> Result<Option<update::ReleaseNotes>, String> {
    blocking(update::notes_after_update).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpInfo {
    pub exe_path: String,
    pub claude_command: String,
}

#[tauri::command]
pub fn mcp_info() -> Result<McpInfo, String> {
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let exe = if install::installed_exe().exists() { install::installed_exe() } else { exe };
    Ok(McpInfo {
        exe_path: exe.display().to_string(),
        claude_command: format!("claude mcp add --scope user sql-client -- \"{}\" --mcp", exe.display()),
    })
}
