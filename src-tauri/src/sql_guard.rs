//! Sprawdzenie, czy zapytanie wolno wykonać na połączeniu tylko do odczytu.
//!
//! Dozwolone jest jedno zapytanie zaczynające się od SELECT, WITH, SHOW, DESCRIBE, DESC, EXPLAIN albo nawiasu
//! (zapytanie w nawiasach). W zapytaniach innych niż SHOW / DESCRIBE żadne słowo poza literałami, komentarzami
//! i identyfikatorami w odwrotnych apostrofach nie może być słowem zmieniającym dane lub blokującym wiersze.

const ALLOWED_FIRST_WORDS: [&str; 6] = ["SELECT", "WITH", "SHOW", "DESCRIBE", "DESC", "EXPLAIN"];
const NO_SCAN_FIRST_WORDS: [&str; 3] = ["SHOW", "DESCRIBE", "DESC"];
const FORBIDDEN_WORDS: [&str; 24] = [
    "INSERT", "UPDATE", "DELETE", "REPLACE", "CREATE", "DROP", "ALTER", "TRUNCATE", "RENAME", "GRANT", "REVOKE",
    "LOCK", "UNLOCK", "CALL", "LOAD", "HANDLER", "DO", "SET", "KILL", "INTO", "ANALYZE", "OPTIMIZE", "PREPARE",
    "EXECUTE",
];

/// Wynik podziału tekstu na słowa i separatory zapytań, z pominięciem literałów i komentarzy.
struct Scan {
    /// Słowa (wielkimi literami) kolejnych zapytań rozdzielonych średnikiem; puste zapytania pominięte.
    statements: Vec<Vec<String>>,
    /// Czy pierwsze zapytanie zaczyna się od nawiasu.
    starts_with_parenthesis: bool,
}

fn scan(sql: &str) -> Scan {
    let chars: Vec<char> = sql.chars().collect();
    let mut statements: Vec<Vec<String>> = vec![Vec::new()];
    let mut starts_with_parenthesis = false;
    let mut seen_token = false;
    let mut index = 0;
    while index < chars.len() {
        let current = chars[index];
        let next = chars.get(index + 1).copied();
        if current == '-' && next == Some('-') || current == '#' {
            while index < chars.len() && chars[index] != '\n' {
                index += 1;
            }
            continue;
        }
        if current == '/' && next == Some('*') {
            index += 2;
            while index + 1 < chars.len() && !(chars[index] == '*' && chars[index + 1] == '/') {
                index += 1;
            }
            index += 2;
            continue;
        }
        if current == '\'' || current == '"' || current == '`' {
            seen_token = true;
            index += 1;
            while index < chars.len() {
                if chars[index] == '\\' && current != '`' {
                    index += 2;
                    continue;
                }
                if chars[index] == current {
                    if chars.get(index + 1) == Some(&current) {
                        index += 2;
                        continue;
                    }
                    break;
                }
                index += 1;
            }
            index += 1;
            continue;
        }
        if current == ';' {
            statements.push(Vec::new());
            seen_token = false;
            index += 1;
            continue;
        }
        if current.is_alphanumeric() || current == '_' || current == '$' {
            let start = index;
            while index < chars.len() && (chars[index].is_alphanumeric() || chars[index] == '_' || chars[index] == '$') {
                index += 1;
            }
            let word: String = chars[start..index].iter().collect::<String>().to_uppercase();
            seen_token = true;
            if let Some(statement) = statements.last_mut() {
                statement.push(word);
            }
            continue;
        }
        if current == '(' && !seen_token && statements.len() == 1 {
            starts_with_parenthesis = true;
        }
        if !current.is_whitespace() {
            seen_token = true;
        }
        index += 1;
    }
    statements.retain(|statement| !statement.is_empty());

    Scan { statements, starts_with_parenthesis }
}

/// Sprawdza zapytanie dla połączenia tylko do odczytu; błąd zawiera komunikat dla użytkownika.
pub fn check_read_only(sql: &str) -> Result<(), String> {
    let scanned = scan(sql);
    if scanned.statements.is_empty() {
        return Err("Empty query.".to_string());
    }
    if scanned.statements.len() > 1 {
        return Err("A read-only connection runs one query at a time.".to_string());
    }
    let mut words: &[String] = &scanned.statements[0];
    // `ANALYZE [FORMAT=JSON] <zapytanie>` (MariaDB) wykonuje zapytanie i zwraca plan z rzeczywistymi wartościami -
    // dozwolone, gdy samo zapytanie (SELECT albo WITH) przechodzi to sprawdzenie; `ANALYZE TABLE` zmienia statystyki.
    let analyze = words[0] == "ANALYZE";
    if analyze {
        words = &words[1..];
        if words.first().is_some_and(|word| word == "FORMAT") {
            words = &words[words.len().min(2)..];
        }
        if !words.first().is_some_and(|word| word == "SELECT" || word == "WITH") {
            return Err("The connection is read-only - ANALYZE is allowed only before SELECT or WITH.".to_string());
        }
    }
    let first = words[0].as_str();
    if !scanned.starts_with_parenthesis && !ALLOWED_FIRST_WORDS.contains(&first) {
        return Err(format!(
            "The connection is read-only - only SELECT, SHOW, DESCRIBE and EXPLAIN are allowed. Detected: {first}."
        ));
    }
    if NO_SCAN_FIRST_WORDS.contains(&first) {
        return Ok(());
    }
    if let Some(word) = words.iter().find(|word| FORBIDDEN_WORDS.contains(&word.as_str())) {
        return Err(format!(
            "The connection is read-only - the query contains {word}, which can change data or lock rows."
        ));
    }

    Ok(())
}

/// Pierwsze słowo pierwszego zapytania (wielkimi literami), z pominięciem komentarzy.
pub fn first_word(sql: &str) -> Option<String> {
    scan(sql).statements.first().and_then(|statement| statement.first().cloned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_plain_select() {
        assert!(check_read_only("SELECT uuid FROM customers WHERE id = 1").is_ok());
    }

    #[test]
    fn allows_select_with_trailing_semicolon_and_comments() {
        assert!(check_read_only("-- komentarz\n/* blok */ select 1; ").is_ok());
    }

    #[test]
    fn allows_show_create_table() {
        assert!(check_read_only("SHOW CREATE TABLE customers").is_ok());
    }

    #[test]
    fn allows_describe_and_explain_select() {
        assert!(check_read_only("DESCRIBE customers").is_ok());
        assert!(check_read_only("EXPLAIN SELECT * FROM customers").is_ok());
    }

    #[test]
    fn allows_forbidden_words_inside_strings_comments_and_backticks() {
        assert!(check_read_only("SELECT 'UPDATE x', `delete` FROM t -- DROP TABLE t").is_ok());
        assert!(check_read_only("SELECT \"it''s\" AS a, 'a\\'b DELETE' FROM t").is_ok());
    }

    #[test]
    fn allows_columns_containing_forbidden_words_as_part_of_name() {
        assert!(check_read_only("SELECT updated_on, created_by, deleted FROM t").is_ok());
    }

    #[test]
    fn allows_parenthesized_select() {
        assert!(check_read_only("(SELECT 1) UNION (SELECT 2)").is_ok());
    }

    #[test]
    fn rejects_update() {
        let error = check_read_only("UPDATE customers SET country = 'US'").unwrap_err();
        assert!(error.contains("UPDATE"), "Error should name the detected statement: {error}");
    }

    #[test]
    fn rejects_cte_with_delete() {
        assert!(check_read_only("WITH x AS (SELECT 1) DELETE FROM t").is_err());
    }

    #[test]
    fn rejects_select_for_update_and_into_outfile() {
        assert!(check_read_only("SELECT * FROM t FOR UPDATE").is_err());
        assert!(check_read_only("SELECT * FROM t INTO OUTFILE '/tmp/x'").is_err());
        assert!(check_read_only("SELECT * FROM t LOCK IN SHARE MODE").is_err());
    }

    #[test]
    fn rejects_multiple_statements() {
        assert!(check_read_only("SELECT 1; DELETE FROM t").is_err());
        assert!(check_read_only("SELECT 1; SELECT 2").is_err());
    }

    #[test]
    fn rejects_set_and_empty_query() {
        assert!(check_read_only("SET SESSION TRANSACTION READ WRITE").is_err());
        assert!(check_read_only("  -- tylko komentarz ").is_err());
    }

    #[test]
    fn allows_analyze_before_a_safe_select() {
        assert!(check_read_only("ANALYZE SELECT 1").is_ok());
        assert!(check_read_only("ANALYZE FORMAT=JSON SELECT * FROM customers WHERE id = 1").is_ok());
        assert!(check_read_only("analyze format = json with x as (select 1) select * from x").is_ok());
    }

    #[test]
    fn rejects_analyze_of_anything_else() {
        assert!(check_read_only("ANALYZE TABLE customers").is_err(), "ANALYZE TABLE changes statistics");
        assert!(check_read_only("ANALYZE FORMAT=JSON UPDATE t SET a = 1").is_err());
        assert!(check_read_only("ANALYZE SELECT * FROM t FOR UPDATE").is_err());
        assert!(check_read_only("ANALYZE FORMAT=JSON").is_err());
        assert!(check_read_only("EXPLAIN ANALYZE SELECT 1").is_err(), "MySQL EXPLAIN ANALYZE stays blocked");
    }

    #[test]
    fn returns_first_word() {
        assert_eq!(first_word("/* x */ select 1"), Some("SELECT".to_string()));
    }
}
