//! Wykonywanie zapytań, przechowywanie wyników, historia - wspólne dla interfejsu i MCP.

use crate::cell::Cell;
use crate::config::{self, Connection};
use crate::masking::{ColumnMaskState, ColumnRef, MaskMode, MaskPlan, MaskRule};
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
    pub type_name: String,
    pub numeric: bool,
}

impl ColumnInfo {
    fn reference(&self) -> ColumnRef {
        ColumnRef { name: self.name.clone(), table: self.table.clone() }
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
        let password = config::get_password(&connection.id)?;
        let options = OptsBuilder::default()
            .ip_or_hostname(connection.host.clone())
            .tcp_port(connection.port)
            .user(Some(connection.user.clone()))
            .pass(Some(password))
            .db_name(if connection.database.is_empty() { None } else { Some(connection.database.clone()) });
        let pool = Pool::new(options);
        self.pools.lock().unwrap().insert(connection.id.clone(), pool.clone());
        Ok(pool)
    }

    async fn prepared_connection(&self, connection: &Connection) -> Result<mysql_async::Conn, String> {
        let pool = self.pool(connection)?;
        let mut conn = pool.get_conn().await.map_err(|error| format!("Database connection: {error}"))?;
        let mariadb = conn.server_version().0 >= 10;
        let timeout = if mariadb {
            format!("SET SESSION max_statement_time = {}", connection.timeout_seconds)
        } else {
            format!("SET SESSION max_execution_time = {}", u64::from(connection.timeout_seconds) * 1000)
        };
        conn.query_drop(timeout).await.map_err(|error| error.to_string())?;
        let transaction_mode = if connection.read_only { "READ ONLY" } else { "READ WRITE" };
        conn.query_drop(format!("SET SESSION TRANSACTION {transaction_mode}")).await.map_err(|error| error.to_string())?;
        Ok(conn)
    }

    pub async fn test_connection(&self, connection_id: &str) -> Result<String, String> {
        let connection = self.connection(connection_id)?;
        self.reset_pool(connection_id).await;
        let started = Instant::now();
        let mut conn = self.prepared_connection(&connection).await?;
        let version: Option<String> = conn.query_first("SELECT VERSION()").await.map_err(|error| error.to_string())?;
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
    }

    /// Kolumny i wiersze wyniku w bieżącej kolejności sortowania, ograniczone do podanych indeksów (albo wszystkie).
    pub fn rows_for(&self, result_id: &str, row_indexes: Option<&[usize]>, limit: Option<usize>) -> Result<(Vec<ColumnInfo>, Vec<Vec<Cell>>), String> {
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
    pub fn column_states(&self, result_id: &str) -> Result<Vec<ColumnMaskState>, String> {
        let settings = config::load_settings()?;
        let (columns, rows) = self.rows_for(result_id, None, Some(500))?;
        let references: Vec<ColumnRef> = columns.iter().map(ColumnInfo::reference).collect();
        let plan = MaskPlan::new(&references, &rows, &settings.mask_rules);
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

    /// Opis schematu dla MCP: lista tabel albo kolumny, indeksy i klucze obce jednej tabeli.
    pub async fn describe_schema(&self, connection_id: &str, table: Option<&str>) -> Result<serde_json::Value, String> {
        let connection = self.connection(connection_id)?;
        let mut conn = self.prepared_connection(&connection).await?;
        let Some(table) = table else {
            let sql = "SELECT TABLE_NAME, TABLE_ROWS FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME";
            let rows: Vec<(String, Option<u64>)> = conn.query(sql).await.map_err(|error| error.to_string())?;
            return Ok(serde_json::json!({
                "tables": rows.into_iter().map(|(name, estimated_rows)| serde_json::json!({"name": name, "estimatedRows": estimated_rows})).collect::<Vec<_>>()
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
        let foreign_keys_sql = "SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL";
        let foreign_keys: Vec<(String, String, String, String)> =
            conn.exec(foreign_keys_sql, (table,)).await.map_err(|error| error.to_string())?;
        // Klucze obce innych tabel tej bazy wskazujące na tę tabelę.
        let referenced_by_sql = "SELECT CONSTRAINT_NAME, TABLE_NAME, COLUMN_NAME, REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_SCHEMA = DATABASE() AND TABLE_SCHEMA = DATABASE() AND REFERENCED_TABLE_NAME = ? ORDER BY TABLE_NAME, COLUMN_NAME";
        let referenced_by: Vec<(String, String, String, String)> =
            conn.exec(referenced_by_sql, (table,)).await.map_err(|error| error.to_string())?;
        Ok(serde_json::json!({
            "table": table,
            "columns": columns.into_iter().map(|(name, column_type, nullable, key, extra)| serde_json::json!({
                "name": name, "type": column_type, "nullable": nullable == "YES", "key": key, "extra": extra
            })).collect::<Vec<_>>(),
            "indexes": indexes.into_iter().map(|(name, non_unique, columns)| serde_json::json!({
                "name": name, "unique": non_unique == 0, "columns": columns
            })).collect::<Vec<_>>(),
            "foreignKeys": foreign_keys.into_iter().map(|(name, column, referenced_table, referenced_column)| serde_json::json!({
                "name": name, "column": column, "references": format!("{referenced_table}.{referenced_column}")
            })).collect::<Vec<_>>(),
            "referencedBy": referenced_by.into_iter().map(|(name, referencing_table, referencing_column, column)| serde_json::json!({
                "name": name, "column": column, "from": format!("{referencing_table}.{referencing_column}")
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
            .map(|name| ColumnInfo { name: name.to_string(), table: "users".into(), type_name: "varchar".into(), numeric: false })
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
    fn formats_markdown_with_detected_column_masked() {
        let text = format_rows(&columns(), &rows(), "markdown", Some(&[]), MaskMode::Prefix3);
        assert_eq!(
            text,
            "| uuid | email | amount |\n|---|---|---|\n| 11111111-aaaa-11f1-8000-000000000001 | ann***@exa*** | 123000 |\n"
        );
    }

    #[test]
    fn formats_tsv_without_masking() {
        let text = format_rows(&columns(), &rows(), "tsv", None, MaskMode::Prefix3);
        assert!(text.contains("anna.przyklad@example.pl"), "Plain copy should not mask");
    }

    #[test]
    fn formats_csv_with_quoting() {
        let rows = vec![vec![Cell::Text("a,b".into()), Cell::Null, Cell::Int(1)]];
        let text = format_rows(&columns(), &rows, "csv", None, MaskMode::Prefix3);
        assert_eq!(text, "uuid,email,amount\n\"a,b\",,1\n");
    }
}
