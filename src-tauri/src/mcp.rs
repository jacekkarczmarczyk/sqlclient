//! Serwer MCP na stdio (program uruchomiony z argumentem `--mcp`). Przekazuje wywołania narzędzi do działającej
//! aplikacji przez most (`bridge.rs`); bez uruchomionej aplikacji zwraca czytelny błąd.

use crate::bridge::{bridge_file, BridgeInfo};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpStream;
use std::time::Duration;

const DEFAULT_PROTOCOL_VERSION: &str = "2025-06-18";

fn tools() -> Value {
    let connection = json!({"type": "string", "description": "Connection name or id from list_connections"});
    json!([
        {
            "name": "list_connections",
            "description": "Connections configured in the SQL Client application (name, read-only mode, MCP access) - without hosts and passwords.",
            "inputSchema": {"type": "object", "properties": {}}
        },
        {
            "name": "run_query",
            "description": "Runs an SQL query in the SQL Client application (visible in its history). Read-only connections allow only SELECT, SHOW, DESCRIBE and EXPLAIN. Returns execution and fetch time, the row count and up to 200 rows masked by the application's rules (sensitive data and free text). When the query takes longer than waitSeconds, returns queryId for query_status.",
            "inputSchema": {"type": "object", "properties": {
                "connection": connection,
                "sql": {"type": "string"},
                "waitSeconds": {"type": "integer", "description": "How many seconds to wait for the result (default 60, at most 300)"}
            }, "required": ["connection", "sql"]}
        },
        {
            "name": "explain",
            "description": "Query execution plan (EXPLAIN) with timing.",
            "inputSchema": {"type": "object", "properties": {"connection": connection, "sql": {"type": "string"}}, "required": ["connection", "sql"]}
        },
        {
            "name": "query_status",
            "description": "State and progress of a query (time, rows fetched); when finished, the result as in run_query.",
            "inputSchema": {"type": "object", "properties": {
                "queryId": {"type": "string"},
                "waitSeconds": {"type": "integer", "description": "How many seconds to wait for completion (default 0)"}
            }, "required": ["queryId"]}
        },
        {
            "name": "cancel_query",
            "description": "Stops a running query (KILL QUERY).",
            "inputSchema": {"type": "object", "properties": {"queryId": {"type": "string"}}, "required": ["queryId"]}
        },
        {
            "name": "describe_schema",
            "description": "Without table: list of tables with estimated row counts. With table: columns and types, indexes, foreign keys.",
            "inputSchema": {"type": "object", "properties": {"connection": connection, "table": {"type": "string"}}, "required": ["connection"]}
        },
        {
            "name": "show_create_table",
            "description": "CREATE TABLE statement of a table (for a view: CREATE VIEW), not masked - column definitions with defaults, comments and generated column expressions, indexes, foreign keys, engine and charset. Use it instead of SHOW CREATE TABLE in run_query, whose result is masked as free text.",
            "inputSchema": {"type": "object", "properties": {"connection": connection, "table": {"type": "string"}}, "required": ["connection", "table"]}
        },
        {
            "name": "put_in_editor",
            "description": "Puts a query into a new editor tab in the SQL Client application and brings its window to the front - the user runs it and sees the full results.",
            "inputSchema": {"type": "object", "properties": {
                "sql": {"type": "string"},
                "connection": connection,
                "title": {"type": "string", "description": "Short tab title describing the query (default: \"from MCP N\")"}
            }, "required": ["sql"]}
        },
        {
            "name": "open_file",
            "description": "Opens an SQL file in a new editor tab in the SQL Client application (read-only - the application does not save files) and brings its window to the front, as if the user double-clicked the file. The file content is not returned.",
            "inputSchema": {"type": "object", "properties": {
                "path": {"type": "string", "description": "Absolute path of the file, e.g. C:\\\\project\\\\migrations\\\\001.sql"},
                "connection": connection
            }, "required": ["path"]}
        }
    ])
}

fn call_bridge(tool: &str, arguments: &Value) -> Result<Value, String> {
    let content = std::fs::read_to_string(bridge_file())
        .map_err(|_| "The SQL Client application is not running - start it and try again.".to_string())?;
    let info: BridgeInfo = serde_json::from_str(&content).map_err(|error| error.to_string())?;
    let stream = TcpStream::connect(("127.0.0.1", info.port))
        .map_err(|_| "The SQL Client application is not running - start it and try again.".to_string())?;
    stream.set_read_timeout(Some(Duration::from_secs(330))).map_err(|error| error.to_string())?;
    let mut writer = stream.try_clone().map_err(|error| error.to_string())?;
    let request = json!({"token": info.token, "tool": tool, "arguments": arguments});
    writer.write_all(format!("{request}\n").as_bytes()).map_err(|error| error.to_string())?;
    let mut line = String::new();
    BufReader::new(stream).read_line(&mut line).map_err(|error| error.to_string())?;
    let response: Value = serde_json::from_str(&line).map_err(|error| format!("Invalid response from the application: {error}"))?;
    if response["ok"].as_bool() == Some(true) {
        Ok(response["result"].clone())
    } else {
        Err(response["error"].as_str().unwrap_or("Unknown error").to_string())
    }
}

/// Odpowiedź na jedną wiadomość JSON-RPC; `None` dla powiadomień.
pub fn handle_message(message: &Value) -> Option<Value> {
    let id = message.get("id")?.clone();
    let method = message["method"].as_str().unwrap_or_default();
    let result = match method {
        "initialize" => json!({
            "protocolVersion": message["params"]["protocolVersion"].as_str().unwrap_or(DEFAULT_PROTOCOL_VERSION),
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "sql-client", "version": env!("CARGO_PKG_VERSION")}
        }),
        "ping" => json!({}),
        "tools/list" => json!({"tools": tools()}),
        "tools/call" => {
            let name = message["params"]["name"].as_str().unwrap_or_default();
            let arguments = message["params"].get("arguments").cloned().unwrap_or(json!({}));
            match call_bridge(name, &arguments) {
                Ok(value) => json!({"content": [{"type": "text", "text": serde_json::to_string_pretty(&value).unwrap_or_default()}]}),
                Err(error) => json!({"content": [{"type": "text", "text": error}], "isError": true}),
            }
        }
        _ => {
            return Some(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": format!("Method not found: {method}")}}));
        }
    };
    Some(json!({"jsonrpc": "2.0", "id": id, "result": result}))
}

pub fn run() {
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let Ok(line) = line else {
            break;
        };
        if line.trim().is_empty() {
            continue;
        }
        let response = match serde_json::from_str::<Value>(&line) {
            Ok(message) => handle_message(&message),
            Err(error) => Some(json!({"jsonrpc": "2.0", "id": null, "error": {"code": -32700, "message": error.to_string()}})),
        };
        if let Some(response) = response {
            if writeln!(stdout, "{response}").and_then(|_| stdout.flush()).is_err() {
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initializes_with_requested_protocol_version() {
        let response = handle_message(&json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}})).unwrap();
        assert_eq!(response["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(response["result"]["serverInfo"]["name"], "sql-client");
    }

    #[test]
    fn lists_tools_without_masking_options() {
        let response = handle_message(&json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})).unwrap();
        let tools = response["result"]["tools"].as_array().unwrap();
        assert_eq!(tools.len(), 9);
        assert!(tools.iter().any(|tool| tool["name"] == "show_create_table"));
        assert!(tools.iter().any(|tool| tool["name"] == "open_file"));
        let schema = serde_json::to_string(&response).unwrap().to_lowercase();
        assert!(!schema.contains("maskmode") && !schema.contains("unmask"), "MCP must not expose masking settings");
    }

    #[test]
    fn ignores_notifications_and_rejects_unknown_methods() {
        assert!(handle_message(&json!({"jsonrpc": "2.0", "method": "notifications/initialized"})).is_none());
        let response = handle_message(&json!({"jsonrpc": "2.0", "id": 3, "method": "resources/list"})).unwrap();
        assert_eq!(response["error"]["code"], -32601);
    }
}
