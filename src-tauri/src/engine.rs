//! Wykonywanie zapytań, przechowywanie wyników, historia - wspólne dla interfejsu i MCP.

use crate::cell::Cell;
use crate::config::{self, Connection};
use crate::masking::{is_number_or_date_type, ColumnMaskState, ColumnRef, MaskMode, MaskPlan, MaskRule};
use crate::sql_guard;
use futures_util::StreamExt;
use mysql_async::consts::{ColumnFlags, ColumnType};
use mysql_async::prelude::Queryable;
use mysql_async::{Column, OptsBuilder, Pool, Row, Value};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs::OpenOptions;
use std::io::Write;
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// Najwięcej wierszy przechowywanych w pamięci; dalsze są tylko liczone.
const MAX_STORED_ROWS: usize = 100_000;
const HISTORY_LIMIT: usize = 500;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    User,
    Claude,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnInfo {
    pub name: String,
    /// Oryginalna nazwa tabeli kolumny; pusta dla wyrażeń.
    pub table: String,
    /// Oryginalna nazwa kolumny w tabeli (alias w wyniku może być inny); pusta dla wyrażeń.
    pub original_name: String,
    pub type_name: String,
    pub numeric: bool,
}

impl ColumnInfo {
    fn reference(&self) -> ColumnRef {
        ColumnRef { name: self.name.clone(), table: self.table.clone(), number_or_date: is_number_or_date_type(&self.type_name) }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryOutcome {
    pub query_id: String,
    /// Identyfikator wyniku do stronicowania i kopiowania; `None`, gdy zapytanie nie zwraca wierszy.
    pub result_id: Option<String>,
    pub columns: Vec<ColumnInfo>,
    pub total_rows: u64,
    pub stored_rows: u64,
    pub truncated: bool,
    pub affected_rows: u64,
    pub execution_ms: u64,
    pub fetch_ms: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryStatus {
    pub query_id: String,
    pub connection_name: String,
    /// "running", "done", "error", "cancelled"
    pub state: String,
    pub elapsed_ms: u64,
    pub rows_fetched: u64,
    pub outcome: Option<QueryOutcome>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub time_ms: u64,
    pub source: Source,
    pub connection_name: String,
    pub sql: String,
    pub duration_ms: Option<u64>,
    pub rows: Option<u64>,
    /// "ok", "error", "rejected", "cancelled"
    pub status: String,
    pub message: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SortKey {
    pub column: usize,
    pub descending: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Page {
    pub rows: Vec<Vec<Cell>>,
    /// Indeksy wierszy w przechowywanym wyniku (do zaznaczania i kopiowania).
    pub row_indexes: Vec<usize>,
    pub page: usize,
    pub pages: usize,
    pub stored_rows: usize,
}

struct StoredResult {
    columns: Vec<ColumnInfo>,
    rows: Vec<Vec<Cell>>,
    order: Vec<usize>,
    sort: Vec<(usize, bool)>,
}

/// Tabela otwarta ze stronicowaniem po stronie serwera: w pamięci tylko bieżąca strona (do kopiowania i maskowania).
struct TableResult {
    connection_id: String,
    table: String,
    columns: Vec<ColumnInfo>,
    /// Kolumny klucza głównego (puste - brak): stała kolejność stron i stronicowanie od końca.
    primary_key: Vec<String>,
    /// Szacunek z `information_schema.TABLES.TABLE_ROWS`, potem - po `count_table_rows` - dokładna liczba.
    rows: Option<u64>,
    exact: bool,
    page_offset: usize,
    page_rows: Vec<Vec<Cell>>,
}

/// Odpowiedź na otwarcie tabeli: identyfikator wyniku, kolumny i liczba wierszy (szacowana albo dokładna).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TableOpened {
    pub result_id: String,
    pub connection_name: String,
    pub columns: Vec<ColumnInfo>,
    pub rows: Option<u64>,
    pub exact: bool,
    pub execution_ms: u64,
}

/// Identyfikator w odwrotnych apostrofach (`a``b` dla nazwy z apostrofem).
fn quote_identifier(name: &str) -> String {
    format!("`{}`", name.replace('`', "``"))
}

/// Kolejność stron tabeli: klucze sortowania (spoza kolumn pomijane), potem kolumny klucza głównego, których w nich nie
/// ma (stała kolejność przy remisach i bez sortowania); pary (kolumna, malejąco).
fn table_order(columns: &[ColumnInfo], sort: &[SortKey], primary_key: &[String]) -> Vec<(String, bool)> {
    let mut order: Vec<(String, bool)> = sort.iter().filter_map(|key| columns.get(key.column).map(|column| (column.name.clone(), key.descending))).collect();
    for name in primary_key {
        if !order.iter().any(|(column, _)| column == name) {
            order.push((name.clone(), false));
        }
    }
    order
}

/// `SELECT * FROM tabela [ORDER BY …] LIMIT … OFFSET …`; z `reversed` - każdy kierunek sortowania odwrócony
/// (strona liczona od końca tabeli).
fn table_page_sql(table: &str, order: &[(String, bool)], reversed: bool, limit: usize, offset: usize) -> String {
    let order_by = if order.is_empty() {
        String::new()
    } else {
        let keys: Vec<String> = order
            .iter()
            .map(|(column, descending)| format!("{}{}", quote_identifier(column), if *descending != reversed { " DESC" } else { "" }))
            .collect();
        format!(" ORDER BY {}", keys.join(", "))
    };
    format!("SELECT * FROM {}{order_by} LIMIT {limit} OFFSET {offset}", quote_identifier(table))
}

/// Jak pobrać stronę: od początku (`OFFSET` = przesunięcie strony) albo - w drugiej połowie tabeli o znanej dokładnie
/// liczbie wierszy i ustalonej kolejności - od końca, z odwróconym sortowaniem i małym `OFFSET`, bo duży `OFFSET`
/// wymaga przeczytania wszystkich wcześniejszych wierszy. Zwraca (od końca?, LIMIT, OFFSET).
fn table_page_plan(total: Option<usize>, ordered: bool, page_size: usize, offset: usize) -> (bool, usize, usize) {
    match total {
        Some(total) if ordered && offset * 2 > total => {
            let length = page_size.min(total.saturating_sub(offset));
            (true, length, total.saturating_sub(offset + length))
        }
        _ => (false, page_size, offset),
    }
}

struct RunningQuery {
    connection_name: String,
    connection_id: String,
    source: Source,
    mysql_connection_id: Option<u32>,
    started: Instant,
    rows_fetched: u64,
    state: String,
    outcome: Option<QueryOutcome>,
    error: Option<String>,
}

#[derive(Default)]
pub struct Engine {
    pools: Mutex<HashMap<String, Pool>>,
    results: Mutex<HashMap<String, StoredResult>>,
    tables: Mutex<HashMap<String, TableResult>>,
    running: Mutex<HashMap<String, RunningQuery>>,
    history: Mutex<Vec<HistoryEntry>>,
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|duration| duration.as_millis() as u64).unwrap_or(0)
}

fn type_name(column_type: ColumnType) -> &'static str {
    use ColumnType::*;
    match column_type {
        MYSQL_TYPE_TINY => "tinyint",
        MYSQL_TYPE_SHORT => "smallint",
        MYSQL_TYPE_INT24 => "mediumint",
        MYSQL_TYPE_LONG => "int",
        MYSQL_TYPE_LONGLONG => "bigint",
        MYSQL_TYPE_YEAR => "year",
        MYSQL_TYPE_FLOAT => "float",
        MYSQL_TYPE_DOUBLE => "double",
        MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL => "decimal",
        MYSQL_TYPE_DATE | MYSQL_TYPE_NEWDATE => "date",
        MYSQL_TYPE_DATETIME | MYSQL_TYPE_DATETIME2 => "datetime",
        MYSQL_TYPE_TIMESTAMP | MYSQL_TYPE_TIMESTAMP2 => "timestamp",
        MYSQL_TYPE_TIME | MYSQL_TYPE_TIME2 => "time",
        MYSQL_TYPE_JSON => "json",
        MYSQL_TYPE_BIT => "bit",
        MYSQL_TYPE_ENUM => "enum",
        MYSQL_TYPE_SET => "set",
        MYSQL_TYPE_TINY_BLOB | MYSQL_TYPE_MEDIUM_BLOB | MYSQL_TYPE_LONG_BLOB | MYSQL_TYPE_BLOB => "blob/text",
        MYSQL_TYPE_VAR_STRING | MYSQL_TYPE_VARCHAR => "varchar",
        MYSQL_TYPE_STRING => "char",
        _ => "other",
    }
}

fn is_binary(column: &Column) -> bool {
    column.character_set() == 63
        && matches!(
            column.column_type(),
            ColumnType::MYSQL_TYPE_TINY_BLOB
                | ColumnType::MYSQL_TYPE_MEDIUM_BLOB
                | ColumnType::MYSQL_TYPE_LONG_BLOB
                | ColumnType::MYSQL_TYPE_BLOB
                | ColumnType::MYSQL_TYPE_VAR_STRING
                | ColumnType::MYSQL_TYPE_STRING
                | ColumnType::MYSQL_TYPE_BIT
        )
}

fn column_info(column: &Column) -> ColumnInfo {
    use ColumnType::*;
    ColumnInfo {
        name: column.name_str().to_string(),
        table: column.org_table_str().to_string(),
        original_name: column.org_name_str().to_string(),
        type_name: type_name(column.column_type()).to_string(),
        numeric: matches!(
            column.column_type(),
            MYSQL_TYPE_TINY | MYSQL_TYPE_SHORT | MYSQL_TYPE_INT24 | MYSQL_TYPE_LONG | MYSQL_TYPE_LONGLONG | MYSQL_TYPE_YEAR
                | MYSQL_TYPE_FLOAT | MYSQL_TYPE_DOUBLE | MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL
        ),
    }
}

/// Zamiana wartości z protokołu tekstowego na komórkę według typu kolumny.
fn to_cell(value: Value, column: &Column) -> Cell {
    use ColumnType::*;
    match value {
        Value::NULL => Cell::Null,
        Value::Int(number) => Cell::Int(number),
        Value::UInt(number) => Cell::UInt(number),
        Value::Float(number) => Cell::Float(number as f64),
        Value::Double(number) => Cell::Float(number),
        Value::Date(year, month, day, hour, minute, second, micro) => Cell::Date(if column.column_type() == MYSQL_TYPE_DATE {
            format!("{year:04}-{month:02}-{day:02}")
        } else if micro > 0 {
            format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}:{second:02}.{micro:06}")
        } else {
            format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}:{second:02}")
        }),
        Value::Time(negative, days, hours, minutes, seconds, _) => Cell::Date(format!(
            "{}{:02}:{minutes:02}:{seconds:02}",
            if negative { "-" } else { "" },
            days * 24 + u32::from(hours)
        )),
        Value::Bytes(bytes) => {
            if is_binary(column) {
                return match String::from_utf8(bytes.clone()) {
                    Ok(text) if column.column_type() != MYSQL_TYPE_BIT && !text.contains('\0') => Cell::Text(text),
                    _ => Cell::Bytes(bytes.len()),
                };
            }
            let text = String::from_utf8_lossy(&bytes).to_string();
            let unsigned = column.flags().contains(ColumnFlags::UNSIGNED_FLAG);
            match column.column_type() {
                MYSQL_TYPE_TINY | MYSQL_TYPE_SHORT | MYSQL_TYPE_INT24 | MYSQL_TYPE_LONG | MYSQL_TYPE_LONGLONG
                | MYSQL_TYPE_YEAR => {
                    if unsigned {
                        text.parse().map(Cell::UInt).unwrap_or(Cell::Text(text))
                    } else {
                        text.parse().map(Cell::Int).unwrap_or(Cell::Text(text))
                    }
                }
                MYSQL_TYPE_FLOAT | MYSQL_TYPE_DOUBLE => text.parse().map(Cell::Float).unwrap_or(Cell::Text(text)),
                MYSQL_TYPE_DECIMAL | MYSQL_TYPE_NEWDECIMAL => Cell::Decimal(text),
                MYSQL_TYPE_DATE | MYSQL_TYPE_NEWDATE | MYSQL_TYPE_DATETIME | MYSQL_TYPE_DATETIME2 | MYSQL_TYPE_TIMESTAMP
                | MYSQL_TYPE_TIMESTAMP2 | MYSQL_TYPE_TIME | MYSQL_TYPE_TIME2 => Cell::Date(text),
                _ => Cell::Text(text),
            }
        }
    }
}

fn connection_options(connection: &Connection, password: String) -> OptsBuilder {
    OptsBuilder::default()
        .ip_or_hostname(connection.host.clone())
        .tcp_port(connection.port)
        .user(Some(connection.user.clone()))
        .pass(Some(password))
        .db_name(if connection.database.is_empty() { None } else { Some(connection.database.clone()) })
}

/// Limit czasu zapytania i tryb READ ONLY / READ WRITE sesji.
async fn prepare_session(conn: &mut mysql_async::Conn, connection: &Connection) -> Result<(), String> {
    let mariadb = conn.server_version().0 >= 10;
    let timeout = if mariadb {
        format!("SET SESSION max_statement_time = {}", connection.timeout_seconds)
    } else {
        format!("SET SESSION max_execution_time = {}", u64::from(connection.timeout_seconds) * 1000)
    };
    conn.query_drop(timeout).await.map_err(|error| error.to_string())?;
    let transaction_mode = if connection.read_only { "READ ONLY" } else { "READ WRITE" };
    conn.query_drop(format!("SET SESSION TRANSACTION {transaction_mode}")).await.map_err(|error| error.to_string())?;
    Ok(())
}

impl Engine {
    pub fn new() -> Engine {
        let engine = Engine::default();
        if let Ok(content) = std::fs::read_to_string(config::app_dir().join("history.jsonl")) {
            let mut entries: Vec<HistoryEntry> =
                content.lines().filter_map(|line| serde_json::from_str(line).ok()).collect();
            let skip = entries.len().saturating_sub(HISTORY_LIMIT);
            entries.drain(..skip);
            *engine.history.lock().unwrap() = entries;
        }
        engine
    }

    pub fn connection(&self, connection_id: &str) -> Result<Connection, String> {
        config::load_connections()?
            .into_iter()
            .find(|connection| connection.id == connection_id)
            .ok_or_else(|| "No such connection.".to_string())
    }

    /// Usuwa pulę połączenia, np. po zmianie jego ustawień.
    pub async fn reset_pool(&self, connection_id: &str) {
        let pool = self.pools.lock().unwrap().remove(connection_id);
        if let Some(pool) = pool {
            let _ = pool.disconnect().await;
        }
    }

    fn pool(&self, connection: &Connection) -> Result<Pool, String> {
        if let Some(pool) = self.pools.lock().unwrap().get(&connection.id) {
            return Ok(pool.clone());
        }
        let pool = Pool::new(connection_options(connection, config::get_password(&connection.id)?));
        self.pools.lock().unwrap().insert(connection.id.clone(), pool.clone());
        Ok(pool)
    }

    async fn prepared_connection(&self, connection: &Connection) -> Result<mysql_async::Conn, String> {
        let pool = self.pool(connection)?;
        let mut conn = pool.get_conn().await.map_err(|error| format!("Database connection: {error}"))?;
        prepare_session(&mut conn, connection).await?;
        Ok(conn)
    }

    /// Test połączenia z wartości formularza (także niezapisanego): jednorazowe połączenie poza pulą, z tym samym
    /// przygotowaniem sesji co zapytania. Puste hasło - zapisane hasło połączenia (gdy ma id).
    pub async fn test_connection(&self, connection: &Connection, password: Option<String>) -> Result<String, String> {
        let password = match password.filter(|password| !password.is_empty()) {
            Some(password) => password,
            None if !connection.id.is_empty() => config::get_password(&connection.id)?,
            None => String::new(),
        };
        let started = Instant::now();
        let mut conn = mysql_async::Conn::new(connection_options(connection, password)).await.map_err(|error| format!("Database connection: {error}"))?;
        prepare_session(&mut conn, connection).await?;
        let version: Option<String> = conn.query_first("SELECT VERSION()").await.map_err(|error| error.to_string())?;
        let _ = conn.disconnect().await;
        Ok(format!("connected, {}, {} ms", version.unwrap_or_default(), started.elapsed().as_millis()))
    }

    /// Dopisuje wpis do historii (plik i lista w pamięci). Zapytania użytkownika tylko przy włączonym
    /// `save_user_history`; zapytania MCP zawsze.
    fn add_history(&self, entry: HistoryEntry) {
        if entry.source == Source::User && !config::load_settings().map(|settings| settings.save_user_history).unwrap_or(false) {
            return;
        }
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(config::app_dir().join("history.jsonl")) {
            if let Ok(line) = serde_json::to_string(&entry) {
                let _ = writeln!(file, "{line}");
            }
        }
        let mut history = self.history.lock().unwrap();
        history.push(entry);
        let skip = history.len().saturating_sub(HISTORY_LIMIT);
        history.drain(..skip);
    }

    pub fn history(&self) -> Vec<HistoryEntry> {
        self.history.lock().unwrap().iter().rev().cloned().collect()
    }

    /// Usuwa z historii (plik i lista w pamięci) wpisy wybranych źródeł; nieczytelne linie pliku zostają.
    pub fn clear_history(&self, user: bool, claude: bool) -> Result<(), String> {
        let removed = |source: Source| match source {
            Source::User => user,
            Source::Claude => claude,
        };
        let mut history = self.history.lock().unwrap();
        let path = config::app_dir().join("history.jsonl");
        match std::fs::read_to_string(&path) {
            Ok(content) => {
                let kept: String = content
                    .lines()
                    .filter(|line| serde_json::from_str::<HistoryEntry>(line).map_or(true, |entry| !removed(entry.source)))
                    .map(|line| format!("{line}\n"))
                    .collect();
                std::fs::write(&path, kept).map_err(|error| format!("Cannot write {}: {error}", path.display()))?;
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("Cannot read {}: {error}", path.display())),
        }
        history.retain(|entry| !removed(entry.source));
        Ok(())
    }

    /// Rozpoczyna zapytanie w tle i zwraca jego identyfikator. Zapytanie odrzucone przez tryb tylko do odczytu
    /// albo wyłączony dostęp MCP kończy się błędem od razu i trafia do historii.
    pub fn start_query(self: &Arc<Self>, connection_id: &str, sql: &str, source: Source) -> Result<String, String> {
        let connection = self.connection(connection_id)?;
        let rejection = if source == Source::Claude && !connection.mcp_enabled {
            Some("MCP access to this connection is disabled in the application.".to_string())
        } else if connection.read_only {
            sql_guard::check_read_only(sql).err()
        } else {
            None
        };
        if let Some(message) = rejection {
            self.add_history(HistoryEntry {
                time_ms: now_ms(),
                source,
                connection_name: connection.name.clone(),
                sql: sql.to_string(),
                duration_ms: None,
                rows: None,
                status: "rejected".to_string(),
                message: Some(message.clone()),
            });
            return Err(message);
        }

        let query_id = uuid::Uuid::new_v4().to_string();
        self.running.lock().unwrap().insert(
            query_id.clone(),
            RunningQuery {
                connection_name: connection.name.clone(),
                connection_id: connection.id.clone(),
                source,
                mysql_connection_id: None,
                started: Instant::now(),
                rows_fetched: 0,
                state: "running".to_string(),
                outcome: None,
                error: None,
            },
        );
        let engine = Arc::clone(self);
        let sql = sql.to_string();
        let id = query_id.clone();
        tauri::async_runtime::spawn(async move {
            let started = Instant::now();
            let result = engine.execute(&id, &connection, &sql).await;
            let duration_ms = started.elapsed().as_millis() as u64;
            let cancelled = engine.running.lock().unwrap().get(&id).is_some_and(|running| running.state == "cancelled");
            let (status, rows, message) = match &result {
                Ok(outcome) => ("ok", Some(outcome.total_rows.max(outcome.affected_rows)), None),
                Err(_) if cancelled => ("cancelled", None, Some("Cancelled.".to_string())),
                Err(error) => ("error", None, Some(error.clone())),
            };
            engine.add_history(HistoryEntry {
                time_ms: now_ms(),
                source,
                connection_name: connection.name.clone(),
                sql: sql.clone(),
                duration_ms: Some(duration_ms),
                rows,
                status: status.to_string(),
                message,
            });
            if let Some(running) = engine.running.lock().unwrap().get_mut(&id) {
                match result {
                    Ok(outcome) => {
                        running.state = "done".to_string();
                        running.outcome = Some(outcome);
                    }
                    Err(error) => {
                        if running.state != "cancelled" {
                            running.state = "error".to_string();
                        }
                        running.error = Some(error);
                    }
                }
            }
        });
        Ok(query_id)
    }

    async fn execute(&self, query_id: &str, connection: &Connection, sql: &str) -> Result<QueryOutcome, String> {
        let mut conn = self.prepared_connection(connection).await?;
        if let Some(running) = self.running.lock().unwrap().get_mut(query_id) {
            running.mysql_connection_id = Some(conn.id());
        }
        let started = Instant::now();
        let mut result = conn.query_iter(sql).await.map_err(|error| error.to_string())?;
        let execution_ms = started.elapsed().as_millis() as u64;
        let fetch_started = Instant::now();
        let mysql_columns: Vec<Column> = result.columns().map(|columns| columns.to_vec()).unwrap_or_default();
        let affected_rows = result.affected_rows();
        let mut rows: Vec<Vec<Cell>> = Vec::new();
        let mut total_rows: u64 = 0;
        if !mysql_columns.is_empty() {
            let stream = result.stream::<Row>().await.map_err(|error| error.to_string())?;
            if let Some(mut stream) = stream {
                while let Some(row) = stream.next().await {
                    let row = row.map_err(|error| error.to_string())?;
                    total_rows += 1;
                    if rows.len() < MAX_STORED_ROWS {
                        let values = row.unwrap();
                        rows.push(values.into_iter().zip(mysql_columns.iter()).map(|(value, column)| to_cell(value, column)).collect());
                    }
                    if total_rows % 500 == 0 {
                        if let Some(running) = self.running.lock().unwrap().get_mut(query_id) {
                            running.rows_fetched = total_rows;
                        }
                    }
                }
            }
        }
        result.drop_result().await.map_err(|error| error.to_string())?;
        let fetch_ms = fetch_started.elapsed().as_millis() as u64;

        let columns: Vec<ColumnInfo> = mysql_columns.iter().map(column_info).collect();
        let result_id = if columns.is_empty() {
            None
        } else {
            let id = uuid::Uuid::new_v4().to_string();
            let order = (0..rows.len()).collect();
            self.results.lock().unwrap().insert(id.clone(), StoredResult { columns: columns.clone(), rows, order, sort: Vec::new() });
            Some(id)
        };
        let stored_rows = total_rows.min(MAX_STORED_ROWS as u64);
        Ok(QueryOutcome {
            query_id: query_id.to_string(),
            result_id,
            columns,
            total_rows,
            stored_rows,
            truncated: total_rows > stored_rows,
            affected_rows,
            execution_ms,
            fetch_ms,
        })
    }

    /// Połączenie i źródło zapytania - dla bramki dostępu MCP [bridge.rs:check_access].
    pub fn query_owner(&self, query_id: &str) -> Option<(String, Source)> {
        self.running.lock().unwrap().get(query_id).map(|query| (query.connection_id.clone(), query.source))
    }

    pub fn status(&self, query_id: &str) -> Result<QueryStatus, String> {
        let running = self.running.lock().unwrap();
        let query = running.get(query_id).ok_or_else(|| "No such query.".to_string())?;
        Ok(QueryStatus {
            query_id: query_id.to_string(),
            connection_name: query.connection_name.clone(),
            state: query.state.clone(),
            elapsed_ms: query.outcome.as_ref().map_or(query.started.elapsed().as_millis() as u64, |outcome| {
                outcome.execution_ms + outcome.fetch_ms
            }),
            rows_fetched: query.outcome.as_ref().map_or(query.rows_fetched, |outcome| outcome.total_rows),
            outcome: query.outcome.clone(),
            error: query.error.clone(),
        })
    }

    pub async fn cancel(&self, query_id: &str) -> Result<(), String> {
        let (connection_id, mysql_connection_id) = {
            let mut running = self.running.lock().unwrap();
            let query = running.get_mut(query_id).ok_or_else(|| "No such query.".to_string())?;
            if query.state != "running" {
                return Ok(());
            }
            query.state = "cancelled".to_string();
            (query.connection_id.clone(), query.mysql_connection_id)
        };
        let Some(mysql_connection_id) = mysql_connection_id else {
            return Ok(());
        };
        let connection = self.connection(&connection_id)?;
        let pool = self.pool(&connection)?;
        let mut conn = pool.get_conn().await.map_err(|error| error.to_string())?;
        conn.query_drop(format!("KILL QUERY {mysql_connection_id}")).await.map_err(|error| error.to_string())
    }

    pub fn page(&self, result_id: &str, page: usize, page_size: usize, sort: &[SortKey]) -> Result<Page, String> {
        let mut results = self.results.lock().unwrap();
        let stored = results.get_mut(result_id).ok_or_else(|| "The result is no longer available.".to_string())?;
        let wanted: Vec<(usize, bool)> = sort.iter().map(|key| (key.column, key.descending)).collect();
        if wanted != stored.sort {
            let rows = &stored.rows;
            let mut order: Vec<usize> = (0..rows.len()).collect();
            if !wanted.is_empty() {
                order.sort_by(|left, right| {
                    for (column, descending) in &wanted {
                        let ordering = rows[*left][*column].compare(&rows[*right][*column]);
                        if ordering != std::cmp::Ordering::Equal {
                            return if *descending { ordering.reverse() } else { ordering };
                        }
                    }
                    std::cmp::Ordering::Equal
                });
            }
            stored.order = order;
            stored.sort = wanted;
        }
        let page_size = page_size.max(1);
        let pages = stored.rows.len().div_ceil(page_size).max(1);
        let page = page.min(pages - 1);
        let row_indexes: Vec<usize> = stored.order.iter().skip(page * page_size).take(page_size).copied().collect();
        Ok(Page {
            rows: row_indexes.iter().map(|index| stored.rows[*index].clone()).collect(),
            row_indexes,
            page,
            pages,
            stored_rows: stored.rows.len(),
        })
    }

    pub fn release(&self, result_id: &str) {
        self.results.lock().unwrap().remove(result_id);
        self.tables.lock().unwrap().remove(result_id);
    }

    pub fn is_table_result(&self, result_id: &str) -> bool {
        self.tables.lock().unwrap().contains_key(result_id)
    }

    /// Otwiera tabelę ze stronicowaniem po stronie serwera: kolumny (`LIMIT 0`) i szacowana liczba wierszy, bez
    /// pobierania danych; strony daje `table_page`. Zapytanie trafia do historii jak zwykłe zapytanie użytkownika.
    pub async fn open_table(&self, connection_id: &str, table: &str) -> Result<TableOpened, String> {
        let connection = self.connection(connection_id)?;
        let sql = format!("SELECT * FROM {}", quote_identifier(table));
        if connection.read_only {
            sql_guard::check_read_only(&sql)?;
        }
        let started = Instant::now();
        let result: Result<(Vec<ColumnInfo>, Option<u64>, Vec<String>), String> = async {
            let mut conn = self.prepared_connection(&connection).await?;
            let probe = conn.query_iter(format!("{sql} LIMIT 0")).await.map_err(|error| error.to_string())?;
            let columns: Vec<ColumnInfo> = probe.columns().map(|columns| columns.iter().map(column_info).collect()).unwrap_or_default();
            probe.drop_result().await.map_err(|error| error.to_string())?;
            let estimate: Option<Option<u64>> = conn
                .exec_first("SELECT TABLE_ROWS FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?", (table,))
                .await
                .map_err(|error| error.to_string())?;
            let primary_key: Vec<String> = conn
                .exec(
                    "SELECT COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY ORDINAL_POSITION",
                    (table,),
                )
                .await
                .map_err(|error| error.to_string())?;
            Ok((columns, estimate.flatten(), primary_key))
        }
        .await;
        let execution_ms = started.elapsed().as_millis() as u64;
        self.add_history(HistoryEntry {
            time_ms: now_ms(),
            source: Source::User,
            connection_name: connection.name.clone(),
            sql: sql.clone(),
            duration_ms: Some(execution_ms),
            rows: result.as_ref().ok().and_then(|(_, rows, _)| *rows),
            status: if result.is_ok() { "ok" } else { "error" }.to_string(),
            message: result.as_ref().err().cloned(),
        });
        let (columns, rows, primary_key) = result?;
        let result_id = uuid::Uuid::new_v4().to_string();
        self.tables.lock().unwrap().insert(
            result_id.clone(),
            TableResult {
                connection_id: connection.id.clone(),
                table: table.to_string(),
                columns: columns.clone(),
                primary_key,
                rows,
                exact: false,
                page_offset: 0,
                page_rows: Vec::new(),
            },
        );
        Ok(TableOpened { result_id, connection_name: connection.name, columns, rows, exact: false, execution_ms })
    }

    /// Strona tabeli otwartej przez `open_table`: `LIMIT/OFFSET` (i `ORDER BY` sortowania z kluczem głównym na końcu)
    /// w bazie; w drugiej połowie tabeli o dokładnej liczbie wierszy - od końca (`table_page_plan`). W pamięci zostaje
    /// tylko ta strona. Liczba stron z liczby wierszy (szacowanej albo dokładnej); pełna strona przy końcu szacunku
    /// dodaje następną, bo szacunek bywa za mały.
    pub async fn table_page(&self, result_id: &str, page: usize, page_size: usize, sort: &[SortKey]) -> Result<Page, String> {
        let page_size = page_size.max(1);
        let offset = page * page_size;
        let (connection_id, sql, rows, reversed) = {
            let tables = self.tables.lock().unwrap();
            let stored = tables.get(result_id).ok_or_else(|| "The result is no longer available.".to_string())?;
            let order = table_order(&stored.columns, sort, &stored.primary_key);
            let exact_total = stored.exact.then_some(stored.rows.unwrap_or(0) as usize);
            let (reversed, limit, query_offset) = table_page_plan(exact_total, !order.is_empty(), page_size, offset);
            (stored.connection_id.clone(), table_page_sql(&stored.table, &order, reversed, limit, query_offset), stored.rows, reversed)
        };
        let connection = self.connection(&connection_id)?;
        let mut conn = self.prepared_connection(&connection).await?;
        let mut result = conn.query_iter(sql).await.map_err(|error| error.to_string())?;
        let mysql_columns: Vec<Column> = result.columns().map(|columns| columns.to_vec()).unwrap_or_default();
        let fetched: Vec<Row> = result.collect().await.map_err(|error| error.to_string())?;
        let mut page_rows: Vec<Vec<Cell>> = fetched
            .into_iter()
            .map(|row| row.unwrap().into_iter().zip(mysql_columns.iter()).map(|(value, column)| to_cell(value, column)).collect())
            .collect();
        if reversed {
            page_rows.reverse();
        }
        let known = rows.unwrap_or(0) as usize;
        let mut pages = known.div_ceil(page_size).max(1);
        if page_rows.len() < page_size {
            // Niepełna strona to koniec tabeli - także gdy szacunek mówił o większej liczbie wierszy.
            pages = page + 1;
        } else if page + 1 >= pages {
            pages = page + 2;
        }
        let row_indexes: Vec<usize> = (offset..offset + page_rows.len()).collect();
        if let Some(stored) = self.tables.lock().unwrap().get_mut(result_id) {
            stored.page_offset = offset;
            stored.page_rows = page_rows.clone();
        }
        Ok(Page { rows: page_rows, row_indexes, page, pages, stored_rows: known })
    }

    /// Dokładna liczba wierszy tabeli otwartej przez `open_table` (`COUNT(*)`); zastępuje szacunek.
    pub async fn count_table_rows(&self, result_id: &str) -> Result<u64, String> {
        let (connection_id, table) = {
            let tables = self.tables.lock().unwrap();
            let stored = tables.get(result_id).ok_or_else(|| "The result is no longer available.".to_string())?;
            (stored.connection_id.clone(), stored.table.clone())
        };
        let connection = self.connection(&connection_id)?;
        let mut conn = self.prepared_connection(&connection).await?;
        let count: Option<u64> = conn.query_first(format!("SELECT COUNT(*) FROM {}", quote_identifier(&table))).await.map_err(|error| error.to_string())?;
        let count = count.unwrap_or(0);
        if let Some(stored) = self.tables.lock().unwrap().get_mut(result_id) {
            stored.rows = Some(count);
            stored.exact = true;
        }
        Ok(count)
    }

    /// Kolumny i wiersze wyniku w bieżącej kolejności sortowania, ograniczone do podanych indeksów (albo wszystkie).
    /// Dla tabeli ze stronicowaniem po stronie serwera - tylko z bieżącej strony.
    pub fn rows_for(&self, result_id: &str, row_indexes: Option<&[usize]>, limit: Option<usize>) -> Result<(Vec<ColumnInfo>, Vec<Vec<Cell>>), String> {
        if let Some(table) = self.tables.lock().unwrap().get(result_id) {
            let rows: Vec<Vec<Cell>> = match row_indexes {
                Some(indexes) => indexes
                    .iter()
                    .filter_map(|index| index.checked_sub(table.page_offset).and_then(|position| table.page_rows.get(position)).cloned())
                    .collect(),
                None => table.page_rows.clone(),
            };
            return Ok((table.columns.clone(), rows.into_iter().take(limit.unwrap_or(usize::MAX)).collect()));
        }
        let results = self.results.lock().unwrap();
        let stored = results.get(result_id).ok_or_else(|| "The result is no longer available.".to_string())?;
        let indexes: Vec<usize> = match row_indexes {
            Some(indexes) => indexes.iter().copied().filter(|index| *index < stored.rows.len()).collect(),
            None => stored.order.clone(),
        };
        let rows = indexes.iter().take(limit.unwrap_or(usize::MAX)).map(|index| stored.rows[*index].clone()).collect();
        Ok((stored.columns.clone(), rows))
    }

    /// Wynik zamaskowany w trybie MCP (tekst wolny maskowany zawsze, kolumny wrażliwe w całości).
    pub fn masked_rows_for_mcp(&self, result_id: &str, limit: usize) -> Result<(Vec<String>, Vec<Vec<Option<String>>>), String> {
        let settings = config::load_settings()?;
        let (columns, rows) = self.rows_for(result_id, None, Some(limit))?;
        let references: Vec<ColumnRef> = columns.iter().map(ColumnInfo::reference).collect();
        let plan = MaskPlan::new(&references, &rows, &settings.mask_rules);
        let masked = rows
            .iter()
            .map(|row| (0..row.len()).map(|column| plan.cell_text(row, column, settings.mask_mode, true)).collect())
            .collect();
        Ok((columns.into_iter().map(|column| column.name).collect(), masked))
    }

    /// Stan maskowania kolumn wyniku według bieżących reguł - do nagłówków tabeli i okna kopiowania.
    /// `tab_rules` - reguły tylko tej zakładki wyników (interfejs), sprawdzane przed regułami użytkownika.
    pub fn column_states(&self, result_id: &str, tab_rules: &[MaskRule]) -> Result<Vec<ColumnMaskState>, String> {
        let settings = config::load_settings()?;
        let (columns, rows) = self.rows_for(result_id, None, Some(500))?;
        let references: Vec<ColumnRef> = columns.iter().map(ColumnInfo::reference).collect();
        let rules: Vec<MaskRule> = tab_rules.iter().chain(settings.mask_rules.iter()).cloned().collect();
        let plan = MaskPlan::new(&references, &rows, &rules);
        Ok((0..columns.len()).map(|column| plan.column_state(column)).collect())
    }

    /// Mapa tabel i kolumn bieżącej bazy - do podpowiedzi w edytorze.
    pub async fn schema_completion(&self, connection_id: &str) -> Result<HashMap<String, Vec<String>>, String> {
        let connection = self.connection(connection_id)?;
        let mut conn = self.prepared_connection(&connection).await?;
        let sql = "SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION";
        let rows: Vec<(String, String)> = conn.query(sql).await.map_err(|error| error.to_string())?;
        let mut schema: HashMap<String, Vec<String>> = HashMap::new();
        for (table, column) in rows {
            schema.entry(table).or_default().push(column);
        }
        Ok(schema)
    }

    /// Treść SHOW CREATE TABLE (dla widoku - CREATE VIEW): druga kolumna wyniku.
    pub async fn show_create_table(&self, connection_id: &str, table: &str) -> Result<String, String> {
        let connection = self.connection(connection_id)?;
        let mut conn = self.prepared_connection(&connection).await?;
        let row: Option<Row> = conn.query_first(format!("SHOW CREATE TABLE {}", quote_identifier(table))).await.map_err(|error| error.to_string())?;
        row.and_then(|row| row.get::<String, _>(1)).ok_or_else(|| format!("No table {table}."))
    }

    /// Wyrażenie kolumny generowanej (GENERATION_EXPRESSION).
    pub async fn generation_expression(&self, connection_id: &str, table: &str, column: &str) -> Result<String, String> {
        let connection = self.connection(connection_id)?;
        let mut conn = self.prepared_connection(&connection).await?;
        let sql = "SELECT GENERATION_EXPRESSION FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?";
        let expression: Option<Option<String>> = conn.exec_first(sql, (table, column)).await.map_err(|error| error.to_string())?;
        expression.flatten().filter(|text| !text.is_empty()).ok_or_else(|| format!("{table}.{column} is not a generated column."))
    }

    /// Kolumny wszystkich tabel bieżącej bazy z typem, NULL i kluczem - do szukania kolumn w panelu schematu.
    pub async fn schema_columns(&self, connection_id: &str) -> Result<serde_json::Value, String> {
        let connection = self.connection(connection_id)?;
        let mut conn = self.prepared_connection(&connection).await?;
        let sql = "SELECT TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME, ORDINAL_POSITION";
        let rows: Vec<(String, String, String, String, String, String)> = conn.query(sql).await.map_err(|error| error.to_string())?;
        Ok(serde_json::Value::Array(
            rows.into_iter()
                .map(|(table, name, column_type, nullable, key, extra)| serde_json::json!({
                    "table": table, "name": name, "type": column_type, "nullable": nullable == "YES", "key": key, "extra": extra
                }))
                .collect(),
        ))
    }

    /// Opis schematu dla MCP: lista tabel albo kolumny, indeksy i klucze obce jednej tabeli.
    pub async fn describe_schema(&self, connection_id: &str, table: Option<&str>) -> Result<serde_json::Value, String> {
        let connection = self.connection(connection_id)?;
        let mut conn = self.prepared_connection(&connection).await?;
        let Some(table) = table else {
            // Rozmiar: dane + indeksy ze statystyk tabeli (dla InnoDB szacunek, jak TABLE_ROWS); dla widoku NULL.
            let sql = "SELECT TABLE_NAME, TABLE_ROWS, DATA_LENGTH + INDEX_LENGTH FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME";
            let rows: Vec<(String, Option<u64>, Option<u64>)> = conn.query(sql).await.map_err(|error| error.to_string())?;
            return Ok(serde_json::json!({
                "tables": rows.into_iter().map(|(name, estimated_rows, size_bytes)| serde_json::json!({"name": name, "estimatedRows": estimated_rows, "sizeBytes": size_bytes})).collect::<Vec<_>>()
            }));
        };
        let columns_sql = "SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION";
        let columns: Vec<(String, String, String, String, String)> =
            conn.exec(columns_sql, (table,)).await.map_err(|error| error.to_string())?;
        if columns.is_empty() {
            return Err(format!("No table {table}."));
        }
        let indexes_sql = "SELECT INDEX_NAME, NON_UNIQUE, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? GROUP BY INDEX_NAME, NON_UNIQUE";
        let indexes: Vec<(String, i64, String)> = conn.exec(indexes_sql, (table,)).await.map_err(|error| error.to_string())?;
        // ON UPDATE / ON DELETE z REFERENTIAL_CONSTRAINTS (nazwa ograniczenia w obrębie tabeli). LEFT JOIN - przy
        // niektórych uprawnieniach (np. MariaDB) REFERENTIAL_CONSTRAINTS jest puste, a KEY_COLUMN_USAGE nie; reguły wtedy null.
        let foreign_keys_sql = "SELECT k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME, r.UPDATE_RULE, r.DELETE_RULE FROM information_schema.KEY_COLUMN_USAGE k LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.TABLE_NAME = k.TABLE_NAME AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL";
        let foreign_keys: Vec<(String, String, String, String, Option<String>, Option<String>)> =
            conn.exec(foreign_keys_sql, (table,)).await.map_err(|error| error.to_string())?;
        // Klucze obce innych tabel tej bazy wskazujące na tę tabelę.
        let referenced_by_sql = "SELECT k.CONSTRAINT_NAME, k.TABLE_NAME, k.COLUMN_NAME, k.REFERENCED_COLUMN_NAME, r.UPDATE_RULE, r.DELETE_RULE FROM information_schema.KEY_COLUMN_USAGE k LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.TABLE_NAME = k.TABLE_NAME AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME WHERE k.REFERENCED_TABLE_SCHEMA = DATABASE() AND k.TABLE_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_NAME = ? ORDER BY k.TABLE_NAME, k.COLUMN_NAME";
        let referenced_by: Vec<(String, String, String, String, Option<String>, Option<String>)> =
            conn.exec(referenced_by_sql, (table,)).await.map_err(|error| error.to_string())?;
        Ok(serde_json::json!({
            "table": table,
            "columns": columns.into_iter().map(|(name, column_type, nullable, key, extra)| serde_json::json!({
                "name": name, "type": column_type, "nullable": nullable == "YES", "key": key, "extra": extra
            })).collect::<Vec<_>>(),
            "indexes": indexes.into_iter().map(|(name, non_unique, columns)| serde_json::json!({
                "name": name, "unique": non_unique == 0, "columns": columns
            })).collect::<Vec<_>>(),
            "foreignKeys": foreign_keys.into_iter().map(|(name, column, referenced_table, referenced_column, on_update, on_delete)| serde_json::json!({
                "name": name, "column": column, "references": format!("{referenced_table}.{referenced_column}"), "onUpdate": on_update, "onDelete": on_delete
            })).collect::<Vec<_>>(),
            "referencedBy": referenced_by.into_iter().map(|(name, referencing_table, referencing_column, column, on_update, on_delete)| serde_json::json!({
                "name": name, "column": column, "from": format!("{referencing_table}.{referencing_column}"), "onUpdate": on_update, "onDelete": on_delete
            })).collect::<Vec<_>>(),
        }))
    }
}

/// Tekst wyniku do schowka: wiersze w formacie Markdown, TSV albo CSV. Z `rules` komórki są maskowane według
/// reguł i wykrywania danych wrażliwych; bez - kopiowane jawnie.
pub fn format_rows(
    columns: &[ColumnInfo],
    rows: &[Vec<Cell>],
    format: &str,
    rules: Option<&[MaskRule]>,
    mode: MaskMode,
) -> String {
    let names: Vec<String> = columns.iter().map(|column| column.name.clone()).collect();
    let references: Vec<ColumnRef> = columns.iter().map(ColumnInfo::reference).collect();
    let plan = rules.map(|rules| MaskPlan::new(&references, rows, rules));
    let cell = |row: &Vec<Cell>, column: usize| match &plan {
        Some(plan) => plan.cell_text(row, column, mode, false),
        None => row[column].as_text(),
    };
    let mut output = String::new();
    match format {
        "markdown" => {
            let escape = |text: &str| text.replace('|', "\\|").replace('\n', " ");
            output.push_str(&format!("| {} |\n", names.iter().map(|name| escape(name)).collect::<Vec<_>>().join(" | ")));
            output.push_str(&format!("|{}\n", "---|".repeat(names.len())));
            for row in rows {
                let values: Vec<String> =
                    (0..row.len()).map(|column| cell(row, column).map_or("NULL".to_string(), |text| escape(&text))).collect();
                output.push_str(&format!("| {} |\n", values.join(" | ")));
            }
        }
        "csv" => {
            let quote = |text: &str| {
                if text.contains([',', '"', '\n', '\r']) {
                    format!("\"{}\"", text.replace('"', "\"\""))
                } else {
                    text.to_string()
                }
            };
            output.push_str(&names.iter().map(|name| quote(name)).collect::<Vec<_>>().join(","));
            output.push('\n');
            for row in rows {
                let values: Vec<String> = (0..row.len()).map(|column| cell(row, column).map_or(String::new(), |text| quote(&text))).collect();
                output.push_str(&values.join(","));
                output.push('\n');
            }
        }
        _ => {
            let clean = |text: &str| text.replace(['\t', '\n', '\r'], " ");
            output.push_str(&names.join("\t"));
            output.push('\n');
            for row in rows {
                let values: Vec<String> =
                    (0..row.len()).map(|column| cell(row, column).map_or("NULL".to_string(), |text| clean(&text))).collect();
                output.push_str(&values.join("\t"));
                output.push('\n');
            }
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    fn columns() -> Vec<ColumnInfo> {
        ["uuid", "email", "amount"]
            .iter()
            .map(|name| ColumnInfo { name: name.to_string(), table: "users".into(), original_name: name.to_string(), type_name: "varchar".into(), numeric: false })
            .collect()
    }

    fn rows() -> Vec<Vec<Cell>> {
        vec![vec![
            Cell::Text("11111111-aaaa-11f1-8000-000000000001".into()),
            Cell::Text("anna.przyklad@example.pl".into()),
            Cell::Int(123000),
        ]]
    }

    #[test]
    fn formats_markdown_with_column_masked_by_rule() {
        let text = format_rows(&columns(), &rows(), "markdown", Some(&crate::masking::default_rules()), MaskMode::Prefix3);
        assert_eq!(
            text,
            "| uuid | email | amount |\n|---|---|---|\n| 11111111-aaaa-11f1-8000-000000000001 | ann***@exa*** | 123000 |\n"
        );
        let without_rules = format_rows(&columns(), &rows(), "markdown", Some(&[]), MaskMode::Prefix3);
        assert!(without_rules.contains("anna.przyklad@example.pl"), "Without a rule nothing is masked");
    }

    #[test]
    fn formats_tsv_without_masking() {
        let text = format_rows(&columns(), &rows(), "tsv", None, MaskMode::Prefix3);
        assert!(text.contains("anna.przyklad@example.pl"), "Plain copy should not mask");
    }

    #[test]
    fn orders_table_pages_by_sort_then_primary_key() {
        let columns = columns();
        let primary_key = vec!["uuid".to_string()];
        assert_eq!(table_order(&columns, &[], &primary_key), vec![("uuid".to_string(), false)], "Without sorting - primary key");
        let sort = [SortKey { column: 2, descending: true }, SortKey { column: 9, descending: false }];
        assert_eq!(
            table_order(&columns, &sort, &primary_key),
            vec![("amount".to_string(), true), ("uuid".to_string(), false)],
            "Unknown sort columns are skipped, primary key breaks ties"
        );
        assert!(table_order(&columns, &[], &[]).is_empty());
    }

    #[test]
    fn builds_table_page_sql_forward_and_reversed() {
        let order = vec![("amount".to_string(), true), ("uuid".to_string(), false)];
        assert_eq!(table_page_sql("users", &[], false, 50, 100), "SELECT * FROM `users` LIMIT 50 OFFSET 100");
        assert_eq!(table_page_sql("we`ird", &order, false, 10, 0), "SELECT * FROM `we``ird` ORDER BY `amount` DESC, `uuid` LIMIT 10 OFFSET 0");
        assert_eq!(table_page_sql("t", &order, true, 10, 5), "SELECT * FROM `t` ORDER BY `amount`, `uuid` DESC LIMIT 10 OFFSET 5");
    }

    #[test]
    fn reads_far_pages_from_the_end() {
        // 8 000 003 wierszy po 50: ostatnia strona (offset 8 000 000) - od końca, 3 wiersze bez przesunięcia.
        assert_eq!(table_page_plan(Some(8_000_003), true, 50, 8_000_000), (true, 3, 0));
        // Przedostatnia: 50 wierszy, pominięte 3 ostatnie.
        assert_eq!(table_page_plan(Some(8_000_003), true, 50, 7_999_950), (true, 50, 3));
        // Pierwsza połowa, szacunek albo brak kolejności - zwykły OFFSET.
        assert_eq!(table_page_plan(Some(8_000_003), true, 50, 100), (false, 50, 100));
        assert_eq!(table_page_plan(None, true, 50, 8_000_000), (false, 50, 8_000_000));
        assert_eq!(table_page_plan(Some(8_000_003), false, 50, 8_000_000), (false, 50, 8_000_000));
    }

    #[test]
    fn formats_csv_with_quoting() {
        let rows = vec![vec![Cell::Text("a,b".into()), Cell::Null, Cell::Int(1)]];
        let text = format_rows(&columns(), &rows, "csv", None, MaskMode::Prefix3);
        assert_eq!(text, "uuid,email,amount\n\"a,b\",,1\n");
    }
}
