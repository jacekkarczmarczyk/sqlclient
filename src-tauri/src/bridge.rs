//! Lokalny most między działającą aplikacją a procesem MCP: TCP na 127.0.0.1, jedna linia JSON na żądanie
//! i odpowiedź, token z pliku `bridge.json` w katalogu aplikacji (dostępnym tylko dla użytkownika Windows).
//!
//! Most udostępnia wyłącznie narzędzia MCP - bez zmiany ustawień, reguł maskowania i połączeń.

use crate::config::{self, Connection, ConnectionSummary};
use crate::engine::{Engine, Source};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, UserAttentionType};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

/// Najwięcej wierszy zwracanych do MCP w jednej odpowiedzi.
const MCP_ROW_LIMIT: usize = 200;

#[derive(Serialize, Deserialize)]
pub struct BridgeInfo {
    pub port: u16,
    pub token: String,
}

#[derive(Deserialize)]
struct BridgeRequest {
    token: String,
    tool: String,
    #[serde(default)]
    arguments: Value,
}

pub fn bridge_file() -> std::path::PathBuf {
    config::app_dir().join("bridge.json")
}

pub async fn start(engine: Arc<Engine>, app: AppHandle) -> Result<u16, String> {
    let listener = TcpListener::bind("127.0.0.1:0").await.map_err(|error| error.to_string())?;
    let port = listener.local_addr().map_err(|error| error.to_string())?.port();
    let token = uuid::Uuid::new_v4().to_string();
    std::fs::create_dir_all(config::app_dir()).map_err(|error| error.to_string())?;
    let info = serde_json::to_string(&BridgeInfo { port, token: token.clone() }).map_err(|error| error.to_string())?;
    std::fs::write(bridge_file(), info).map_err(|error| error.to_string())?;

    tauri::async_runtime::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                continue;
            };
            let engine = Arc::clone(&engine);
            let app = app.clone();
            let token = token.clone();
            tauri::async_runtime::spawn(async move {
                let (reader, mut writer) = stream.into_split();
                let mut lines = BufReader::new(reader).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let response = match serde_json::from_str::<BridgeRequest>(&line) {
                        Ok(request) if request.token == token => {
                            match handle_tool(&engine, &app, &request.tool, &request.arguments).await {
                                Ok(result) => json!({"ok": true, "result": result}),
                                Err(error) => json!({"ok": false, "error": error}),
                            }
                        }
                        Ok(_) => json!({"ok": false, "error": "Invalid bridge token."}),
                        Err(error) => json!({"ok": false, "error": format!("Invalid request: {error}")}),
                    };
                    if writer.write_all(format!("{response}\n").as_bytes()).await.is_err() {
                        break;
                    }
                }
            });
        }
    });
    Ok(port)
}

fn find_connection(arguments: &Value) -> Result<Connection, String> {
    let wanted = arguments["connection"].as_str().ok_or("Missing argument: connection.")?;
    config::load_connections()?
        .into_iter()
        .find(|connection| connection.id == wanted || connection.name.eq_ignore_ascii_case(wanted))
        .ok_or_else(|| format!("No connection \"{wanted}\". Use list_connections."))
}

fn string_argument<'a>(arguments: &'a Value, name: &str) -> Result<&'a str, String> {
    arguments[name].as_str().filter(|value| !value.trim().is_empty()).ok_or_else(|| format!("Missing argument: {name}."))
}

async fn wait_for(engine: &Engine, query_id: &str, wait: Duration) -> Result<crate::engine::QueryStatus, String> {
    let started = Instant::now();
    loop {
        let status = engine.status(query_id)?;
        if status.state != "running" || started.elapsed() >= wait {
            return Ok(status);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Odpowiedź o stanie zapytania; dla zakończonego - z wierszami zamaskowanymi w trybie MCP.
fn status_response(engine: &Engine, status: crate::engine::QueryStatus, raw: bool) -> Result<Value, String> {
    let mut response = json!({
        "queryId": status.query_id,
        "connection": status.connection_name,
        "state": status.state,
        "elapsedMs": status.elapsed_ms,
        "rowsFetched": status.rows_fetched,
    });
    if let Some(error) = status.error {
        response["error"] = json!(error);
    }
    let Some(outcome) = status.outcome else {
        return Ok(response);
    };
    response["executionMs"] = json!(outcome.execution_ms);
    response["fetchMs"] = json!(outcome.fetch_ms);
    response["totalRows"] = json!(outcome.total_rows);
    response["affectedRows"] = json!(outcome.affected_rows);
    response["columns"] = json!(outcome
        .columns
        .iter()
        .map(|column| json!({"name": column.name, "table": column.table, "type": column.type_name}))
        .collect::<Vec<_>>());
    if let Some(result_id) = &outcome.result_id {
        let rows: Vec<Vec<Option<String>>> = if raw {
            let (_, rows) = engine.rows_for(result_id, None, Some(MCP_ROW_LIMIT))?;
            rows.iter().map(|row| row.iter().map(|cell| cell.as_text()).collect()).collect()
        } else {
            engine.masked_rows_for_mcp(result_id, MCP_ROW_LIMIT)?.1
        };
        response["rowsReturned"] = json!(rows.len());
        response["rowsLimited"] = json!(outcome.total_rows > rows.len() as u64);
        response["rows"] = json!(rows);
        if !raw {
            response["masking"] = json!("Sensitive values and free text are masked by the application's rules.");
        }
    }
    Ok(response)
}

/// Przywraca okno z minimalizacji i próbuje dać mu fokus; gdy Windows nie pozwala przejąć pierwszego planu,
/// miga ikona na pasku zadań.
pub(crate) fn bring_to_front(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    if !window.is_focused().unwrap_or(false) {
        let _ = window.request_user_attention(Some(UserAttentionType::Informational));
    }
}

const MCP_DISABLED: &str = "MCP access to this connection is disabled in the application.";
const NO_SUCH_QUERY: &str = "No such query.";
const MCP_OFF: &str = "MCP is turned off in the SQL Client application (tray menu or the MCP window).";

fn connection_argument<'a>(arguments: &Value, connections: &'a [Connection]) -> Result<&'a Connection, String> {
    let wanted = arguments["connection"].as_str().ok_or("Missing argument: connection.")?;
    connections
        .iter()
        .find(|connection| connection.id == wanted || connection.name.eq_ignore_ascii_case(wanted))
        .ok_or_else(|| format!("No connection \"{wanted}\". Use list_connections."))
}

/// Jedna bramka dostępu MCP przed każdym narzędziem: połączenie wywołania (z argumentu `connection` albo z zapytania
/// po `queryId`) musi mieć włączony dostęp MCP, a `queryId` musi należeć do zapytania uruchomionego przez MCP
/// (inaczej „No such query.” - bez zdradzania, że zapytanie użytkownika istnieje). Narzędzie spoza listy jest
/// odrzucane, więc nowe trzeba tu świadomie dopisać. Sprawdzenie w `Engine::start_query` zostaje jako druga linia.
pub(crate) fn check_access(
    tool: &str,
    arguments: &Value,
    connections: &[Connection],
    query_owner: impl Fn(&str) -> Option<(String, Source)>,
) -> Result<(), String> {
    let allowed = |connection: &Connection| if connection.mcp_enabled { Ok(()) } else { Err(MCP_DISABLED.to_string()) };
    match tool {
        "list_connections" => Ok(()),
        "run_query" | "explain" | "describe_schema" | "show_create_table" => allowed(connection_argument(arguments, connections)?),
        "put_in_editor" | "open_file" if arguments["connection"].is_null() => Ok(()),
        "put_in_editor" | "open_file" => allowed(connection_argument(arguments, connections)?),
        "query_status" | "cancel_query" => {
            let query_id = string_argument(arguments, "queryId")?;
            let Some((connection_id, Source::Claude)) = query_owner(query_id) else {
                return Err(NO_SUCH_QUERY.to_string());
            };
            let connection = connections.iter().find(|connection| connection.id == connection_id).ok_or(NO_SUCH_QUERY)?;
            allowed(connection)
        }
        other => Err(format!("Unknown tool: {other}")),
    }
}

pub async fn handle_tool(engine: &Arc<Engine>, app: &AppHandle, tool: &str, arguments: &Value) -> Result<Value, String> {
    if !app.state::<crate::tray::McpState>().enabled() {
        return Err(MCP_OFF.to_string());
    }
    check_access(tool, arguments, &config::load_connections()?, |query_id| engine.query_owner(query_id))?;
    match tool {
        "list_connections" => {
            let connections: Vec<ConnectionSummary> = config::load_connections()?
                .into_iter()
                .map(|connection| ConnectionSummary {
                    id: connection.id,
                    name: connection.name,
                    read_only: connection.read_only,
                    mcp_enabled: connection.mcp_enabled,
                })
                .collect();
            Ok(json!(connections))
        }
        "run_query" | "explain" => {
            let connection = find_connection(arguments)?;
            let sql = string_argument(arguments, "sql")?;
            let sql = if tool == "explain" { format!("EXPLAIN {}", sql.trim().trim_end_matches(';')) } else { sql.to_string() };
            let wait = Duration::from_secs(arguments["waitSeconds"].as_u64().unwrap_or(60).min(300));
            let query_id = engine.start_query(&connection.id, &sql, Source::Claude)?;
            let _ = app.emit("history-changed", ());
            let status = wait_for(engine, &query_id, wait).await?;
            let _ = app.emit("history-changed", ());
            status_response(engine, status, tool == "explain")
        }
        "query_status" => {
            let query_id = string_argument(arguments, "queryId")?;
            let wait = Duration::from_secs(arguments["waitSeconds"].as_u64().unwrap_or(0).min(300));
            let status = wait_for(engine, query_id, wait).await?;
            status_response(engine, status, false)
        }
        "cancel_query" => {
            let query_id = string_argument(arguments, "queryId")?;
            engine.cancel(query_id).await?;
            Ok(json!({"cancelled": true}))
        }
        "describe_schema" => {
            let connection = find_connection(arguments)?;
            engine.describe_schema(&connection.id, arguments["table"].as_str()).await
        }
        // DDL bez maskowania (decyzja użytkownika: wartości DEFAULT, komentarze i wyrażenia kolumn generowanych jawnie).
        "show_create_table" => {
            let connection = find_connection(arguments)?;
            let table = string_argument(arguments, "table")?;
            let create_table = engine.show_create_table(&connection.id, table).await?;
            Ok(json!({"table": table, "createTable": create_table}))
        }
        "put_in_editor" => {
            let sql = string_argument(arguments, "sql")?;
            let connection_id = match arguments["connection"].as_str() {
                Some(_) => Some(find_connection(arguments)?.id),
                None => None,
            };
            let title = arguments["title"].as_str().map(str::trim).filter(|title| !title.is_empty()).map(|title| title.chars().take(60).collect::<String>());
            app.emit("put-in-editor", json!({"sql": sql, "connectionId": connection_id, "title": title})).map_err(|error| error.to_string())?;
            bring_to_front(app);
            Ok(json!({"inserted": true}))
        }
        // Jak dwuklik na pliku (files.rs): nowa zakładka tylko do odczytu; treść nie wraca do agenta.
        "open_file" => {
            let path = std::path::PathBuf::from(string_argument(arguments, "path")?);
            if !path.is_absolute() {
                return Err("The path must be absolute.".to_string());
            }
            let mut opened = crate::files::from_arguments([path.display().to_string()], std::path::Path::new(""));
            let Some(file) = opened.first_mut() else { return Err("Missing argument: path.".to_string()) };
            if let Some(error) = &file.error {
                return Err(format!("Cannot open {}: {error}", file.path));
            }
            if arguments["connection"].as_str().is_some() {
                file.connection_id = Some(find_connection(arguments)?.id);
            }
            let name = file.name.clone();
            app.emit_to("main", "open-files", opened).map_err(|error| error.to_string())?;
            bring_to_front(app);
            Ok(json!({"opened": true, "tab": name}))
        }
        other => Err(format!("Unknown tool: {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connection(id: &str, name: &str, mcp_enabled: bool) -> Connection {
        Connection {
            id: id.into(),
            name: name.into(),
            host: "127.0.0.1".into(),
            port: 3306,
            user: "u".into(),
            database: String::new(),
            read_only: true,
            timeout_seconds: 30,
            mcp_enabled,
            color: String::new(),
        }
    }

    fn connections() -> Vec<Connection> {
        vec![connection("open-id", "dev", true), connection("closed-id", "prod", false)]
    }

    /// Zapytania: `mcp-dev` - MCP na dev, `user-dev` - użytkownika na dev, `mcp-prod` - MCP na prod (dostęp wyłączony później).
    fn owner(query_id: &str) -> Option<(String, Source)> {
        match query_id {
            "mcp-dev" => Some(("open-id".into(), Source::Claude)),
            "user-dev" => Some(("open-id".into(), Source::User)),
            "mcp-prod" => Some(("closed-id".into(), Source::Claude)),
            _ => None,
        }
    }

    fn check(tool: &str, arguments: Value) -> Result<(), String> {
        check_access(tool, &arguments, &connections(), owner)
    }

    #[test]
    fn allows_tools_on_a_connection_with_mcp_access() {
        assert!(check("list_connections", json!({})).is_ok());
        assert!(check("run_query", json!({"connection": "dev", "sql": "SELECT 1"})).is_ok());
        assert!(check("explain", json!({"connection": "open-id", "sql": "SELECT 1"})).is_ok());
        assert!(check("describe_schema", json!({"connection": "DEV"})).is_ok());
        assert!(check("show_create_table", json!({"connection": "dev", "table": "users"})).is_ok());
        assert!(check("put_in_editor", json!({"sql": "SELECT 1", "connection": "dev"})).is_ok());
        assert!(check("put_in_editor", json!({"sql": "SELECT 1"})).is_ok(), "Without a connection the tab gets the current one");
        assert!(check("open_file", json!({"path": "C:\\a.sql"})).is_ok());
        assert!(check("open_file", json!({"path": "C:\\a.sql", "connection": "dev"})).is_ok());
        assert!(check("open_file", json!({"path": "C:\\a.sql", "connection": "prod"})).is_err(), "Connection without MCP access");
        assert!(check("query_status", json!({"queryId": "mcp-dev"})).is_ok());
        assert!(check("cancel_query", json!({"queryId": "mcp-dev"})).is_ok());
    }

    #[test]
    fn rejects_every_tool_on_a_connection_without_mcp_access() {
        for (tool, arguments) in [
            ("run_query", json!({"connection": "prod", "sql": "SELECT 1"})),
            ("explain", json!({"connection": "prod", "sql": "SELECT 1"})),
            ("describe_schema", json!({"connection": "closed-id"})),
            ("show_create_table", json!({"connection": "prod", "table": "users"})),
            ("put_in_editor", json!({"sql": "UPDATE t SET a = 1", "connection": "prod"})),
            ("query_status", json!({"queryId": "mcp-prod"})),
            ("cancel_query", json!({"queryId": "mcp-prod"})),
        ] {
            assert_eq!(check(tool, arguments), Err(MCP_DISABLED.to_string()), "{tool} must be rejected");
        }
    }

    #[test]
    fn hides_queries_not_started_by_mcp() {
        assert_eq!(check("query_status", json!({"queryId": "user-dev"})), Err(NO_SUCH_QUERY.to_string()));
        assert_eq!(check("cancel_query", json!({"queryId": "user-dev"})), Err(NO_SUCH_QUERY.to_string()));
        assert_eq!(check("query_status", json!({"queryId": "unknown"})), Err(NO_SUCH_QUERY.to_string()));
    }

    #[test]
    fn rejects_unknown_tools_and_missing_arguments() {
        assert!(check("save_settings", json!({})).is_err(), "A tool must be added to the gate on purpose");
        assert!(check("run_query", json!({"sql": "SELECT 1"})).is_err());
        assert!(check("run_query", json!({"connection": "nope", "sql": "SELECT 1"})).is_err());
    }
}
