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
fn bring_to_front(app: &AppHandle) {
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

pub async fn handle_tool(engine: &Arc<Engine>, app: &AppHandle, tool: &str, arguments: &Value) -> Result<Value, String> {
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
            if !connection.mcp_enabled {
                return Err("MCP access to this connection is disabled in the application.".to_string());
            }
            engine.describe_schema(&connection.id, arguments["table"].as_str()).await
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
        other => Err(format!("Unknown tool: {other}")),
    }
}
