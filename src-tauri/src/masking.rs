//! Wykrywanie i maskowanie danych wrażliwych w wynikach zapytań.
//!
//! O maskowaniu komórki decyduje wyłącznie pierwsza pasująca reguła użytkownika (tabela, kolumna - z `*` jako
//! dowolnym ciągiem, opcjonalny warunek „inna kolumna = wartość”, działanie maskuj / jawnie); reguły z warunkiem są
//! sprawdzane przed regułami bez warunku. W kodzie nie ma maskowania bez reguły: kolumna bez reguły, której wartości
//! wyglądają na dane wrażliwe, jest tylko kandydatem pokazywanym użytkownikowi. Reguły domyślne (`default_rules`)
//! trafiają do ustawień nowej instalacji i do okna „Add default rules”, skąd użytkownik je wybiera.
//!
//! Dwa poziomy:
//! - kopiowanie przez użytkownika: maskowane są komórki wskazane przez reguły, reszta jawnie;
//! - wyniki dla MCP: dodatkowo maskowany jest każdy tekst, który nie jest UUID-em, liczbą, datą ani wartością enuma,
//!   chyba że reguła użytkownika wprost każe pokazać kolumnę.

use crate::cell::Cell;
use regex::Regex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MaskMode {
    /// Pierwsze 3 znaki i `***`; w adresie e-mail osobno nazwa i domena.
    #[default]
    Prefix3,
    /// Stały tekst `<text>`.
    Placeholder,
    /// Krótki skrót SHA-256 - ta sama wartość daje ten sam skrót.
    Hash,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RuleAction {
    Mask,
    Show,
}

/// Reguła maskowania zdefiniowana przez użytkownika w aplikacji.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaskRule {
    /// Oryginalna nazwa tabeli albo wzorzec z `*` (dowolny ciąg); pusta albo `*` - dowolna tabela.
    pub table: String,
    /// Nazwa kolumny albo wzorzec z `*` (np. `*mail*`); `*` - każda kolumna tabeli.
    pub column: String,
    /// Kolumna warunku w tym samym wyniku; pusta - reguła bez warunku.
    #[serde(default)]
    pub when_column: String,
    /// Wartość kolumny warunku (porównanie bez rozróżniania wielkości liter).
    #[serde(default)]
    pub when_value: String,
    pub action: RuleAction,
    /// Reguła nie dotyczy kolumn liczbowych ani dat (np. `*mail*` pomija `mail_count` i `mail_sent_on`); brak pola w
    /// zapisanych ustawieniach - reguła dotyczy kolumn każdego typu.
    #[serde(default)]
    pub skip_numbers_and_dates: bool,
}

impl MaskRule {
    fn has_condition(&self) -> bool {
        !self.when_column.is_empty()
    }

    /// Czy reguła pasuje do nazwy tabeli i kolumny (bez sprawdzania typu kolumny).
    fn matches_column(&self, column: &ColumnRef) -> bool {
        let table_matches = self.table.is_empty() || glob_matches(&self.table, &column.table);
        table_matches && glob_matches(&self.column, &column.name)
    }

    /// Czy reguła pasuje do nazwy, ale nie dotyczy kolumny przez jej typ (liczba albo data).
    fn skipped_by_type(&self, column: &ColumnRef) -> bool {
        self.skip_numbers_and_dates && column.number_or_date
    }

    fn describe(&self) -> String {
        let table = if self.table.is_empty() || self.table == "*" { "*" } else { self.table.as_str() };
        let condition = if self.has_condition() { format!(" when {} = {}", self.when_column, self.when_value) } else { String::new() };
        format!("{table}.{}{condition}", self.column)
    }
}

/// Kolumna wyniku: nazwa (alias), oryginalna tabela i czy typ to liczba albo data.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ColumnRef {
    pub name: String,
    pub table: String,
    /// Typ liczbowy albo daty/czasu (`is_number_or_date_type`) - reguły z `skip_numbers_and_dates` go pomijają.
    pub number_or_date: bool,
}

/// Czy typ kolumny to liczba albo data/czas. Przyjmuje nazwę typu z wyniku (`int`, `timestamp`) i typ kolumny ze
/// schematu (`int(10) unsigned`, `decimal(10,2)`); tekst, JSON, ENUM, SET, BIT i dane binarne - nie.
pub fn is_number_or_date_type(sql_type: &str) -> bool {
    let base = sql_type.trim().split(|character: char| character == '(' || character.is_whitespace()).next().unwrap_or("").to_lowercase();
    matches!(
        base.as_str(),
        "tinyint" | "smallint" | "mediumint" | "int" | "integer" | "bigint" | "decimal" | "numeric" | "float" | "double"
            | "real" | "year" | "date" | "datetime" | "timestamp" | "time"
    )
}

/// Stan maskowania kolumny do pokazania użytkownikowi.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnMaskState {
    /// "masked", "conditional", "shown" (regułą albo bez reguły), "candidate" - bez reguły, a wartości wyglądają na
    /// dane wrażliwe (nie jest maskowana, dopóki użytkownik nie doda reguły).
    pub state: String,
    pub reason: String,
}

/// Wzorzec nazwy (`*` - dowolny ciąg, także pusty) bez rozróżniania wielkości liter; bez `*` - dokładna nazwa.
pub fn glob_matches(pattern: &str, text: &str) -> bool {
    let pattern = pattern.to_lowercase();
    let text = text.to_lowercase();
    let parts: Vec<&str> = pattern.split('*').collect();
    if parts.len() == 1 {
        return pattern == text;
    }
    let (first, last) = (parts[0], parts[parts.len() - 1]);
    if !text.starts_with(first) || !text[first.len()..].ends_with(last) || text.len() < first.len() + last.len() {
        return false;
    }
    let mut rest = &text[first.len()..text.len() - last.len()];
    for part in &parts[1..parts.len() - 1] {
        match rest.find(part) {
            Some(position) => rest = &rest[position + part.len()..],
            None => return false,
        }
    }
    true
}

/// Fragmenty nazw kolumn z danymi wrażliwymi - w regułach domyślnych jako `*fragment*`.
const DEFAULT_NAME_PARTS: [&str; 11] =
    ["mail", "password", "passwd", "secret", "token", "pesel", "phone", "telefon", "address", "fullname", "iban"];
/// Dokładne nazwy kolumn z danymi osobowymi - w regułach domyślnych.
const DEFAULT_NAMES: [&str; 13] = [
    "name", "short_name", "first_name", "last_name", "firstname", "lastname", "surname", "nip", "ip", "street", "city",
    "username", "login",
];

/// Fragmenty i nazwy z reguł domyślnych, pod którymi dane wrażliwe bywają zapisane jako liczba (telefon w `BIGINT`,
/// IP przez `INET_ATON`) - te reguły dotyczą kolumn każdego typu, pozostałe pomijają liczby i daty.
const DEFAULT_NUMERIC_SENSITIVE: [&str; 6] = ["*phone*", "*telefon*", "*pesel*", "*iban*", "nip", "ip"];

/// Reguły domyślne (maskowanie kolumn o typowych nazwach danych wrażliwych w każdej tabeli): wpisywane do ustawień
/// nowej instalacji i proponowane w oknie „Add default rules”; użytkownik może je zmienić albo usunąć.
pub fn default_rules() -> Vec<MaskRule> {
    let mask = |column: String| MaskRule {
        table: "*".to_string(),
        skip_numbers_and_dates: !DEFAULT_NUMERIC_SENSITIVE.contains(&column.as_str()),
        column,
        when_column: String::new(),
        when_value: String::new(),
        action: RuleAction::Mask,
    };
    DEFAULT_NAME_PARTS
        .iter()
        .map(|part| format!("*{part}*"))
        .chain(DEFAULT_NAMES.iter().map(|name| name.to_string()))
        .chain(["*setting*_json".to_string(), "*config*_json".to_string()])
        .map(mask)
        .collect()
}

static EMAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[^@\s]+@[^@\s]+\.[^@\s]+$").unwrap());
static IPV4: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d{1,3}(\.\d{1,3}){3}$").unwrap());
static PESEL_OR_NIP: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(\d{11}|\d{10}|\d{3}-\d{3}-\d{2}-\d{2}|\d{3}-\d{2}-\d{2}-\d{3})$").unwrap());
static UUID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$").unwrap());
static ENUM_VALUE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Z][A-Z0-9_]{0,63}$").unwrap());
static NUMBER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^-?\d{1,9}(\.\d+)?$").unwrap());
static DATE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\d{4}-\d{2}-\d{2}([ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?)?$").unwrap());

/// Rodzaj wrażliwej wartości wykrytej po jej postaci, np. "e-mail".
pub fn sensitive_value_kind(value: &str) -> Option<&'static str> {
    let trimmed = value.trim();
    if EMAIL.is_match(trimmed) {
        return Some("e-mail");
    }
    if IPV4.is_match(trimmed) {
        return Some("IP address");
    }
    if PESEL_OR_NIP.is_match(trimmed) {
        return Some("PESEL/NIP");
    }
    None
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Decision {
    Mask,
    /// Jawnie; `explicit` - wprost z reguły użytkownika (także w MCP bez dodatkowego maskowania tekstu).
    Show { explicit: bool },
}

/// Plan maskowania wyniku zapytania.
#[derive(Clone, Debug)]
pub struct MaskPlan {
    /// Reguły pasujące do kolumny (najpierw z warunkiem) z indeksem kolumny warunku.
    column_rules: Vec<Vec<(MaskRule, Option<usize>)>>,
    /// Kolumny bez reguły, których wartości wyglądają na dane wrażliwe (powód) - tylko do pokazania jako kandydat.
    candidates: Vec<Option<String>>,
    /// Pierwsza reguła pasująca do nazwy kolumny, pominięta przez typ kolumny (liczba albo data) - do opisu stanu.
    skipped_by_type: Vec<Option<MaskRule>>,
}

impl MaskPlan {
    pub fn new(columns: &[ColumnRef], rows: &[Vec<Cell>], rules: &[MaskRule]) -> MaskPlan {
        let skipped_by_type = columns
            .iter()
            .map(|column| rules.iter().find(|rule| rule.matches_column(column) && rule.skipped_by_type(column)).cloned())
            .collect();
        let column_rules = columns
            .iter()
            .map(|column| {
                let mut matching: Vec<(MaskRule, Option<usize>)> = rules
                    .iter()
                    .filter(|rule| rule.matches_column(column) && !rule.skipped_by_type(column))
                    .map(|rule| {
                        let condition_index = columns.iter().position(|other| {
                            other.name.eq_ignore_ascii_case(&rule.when_column)
                                && (other.table.eq_ignore_ascii_case(&column.table) || other.table.is_empty())
                        });
                        (rule.clone(), condition_index)
                    })
                    .collect();
                matching.sort_by_key(|(rule, _)| !rule.has_condition());
                matching
            })
            .collect();
        let candidates = (0..columns.len())
            .map(|index| {
                rows.iter()
                    .take(500)
                    .find_map(|row| match row.get(index) {
                        Some(Cell::Text(value)) => sensitive_value_kind(value),
                        _ => None,
                    })
                    .map(|kind| format!("values look like: {kind}"))
            })
            .collect();
        MaskPlan { column_rules, candidates, skipped_by_type }
    }

    fn decide(&self, row: &[Cell], column: usize) -> Decision {
        for (rule, condition_index) in &self.column_rules[column] {
            if rule.has_condition() {
                let condition_value = condition_index.and_then(|index| row.get(index)).and_then(Cell::as_text);
                match condition_value {
                    Some(value) if value.eq_ignore_ascii_case(&rule.when_value) => {}
                    Some(_) => continue,
                    // Warunku nie da się sprawdzić (brak kolumny w wyniku): maskowanie stosujemy, pokazanie nie.
                    None if rule.action == RuleAction::Mask && condition_index.is_none() => return Decision::Mask,
                    None => continue,
                }
            }
            return match rule.action {
                RuleAction::Mask => Decision::Mask,
                RuleAction::Show => Decision::Show { explicit: true },
            };
        }
        // Bez reguły kolumna jest jawna - także kandydat wykryty po wartościach (decyduje użytkownik, dodając regułę).
        Decision::Show { explicit: false }
    }

    /// Czy komórka wiersza w danej kolumnie ma być maskowana w całości.
    pub fn is_masked(&self, row: &[Cell], column: usize) -> bool {
        self.decide(row, column) == Decision::Mask
    }

    /// Tekst komórki po maskowaniu; `None` dla NULL. `strict` - tryb MCP.
    pub fn cell_text(&self, row: &[Cell], column: usize, mode: MaskMode, strict: bool) -> Option<String> {
        let cell = &row[column];
        let text = cell.as_text()?;
        match self.decide(row, column) {
            Decision::Mask => Some(mask_value(&text, mode)),
            Decision::Show { explicit: true } => Some(text),
            // MCP: kolumna-kandydat (wartości wyglądają na wrażliwe, brak reguły) w całości, inaczej tylko wolny tekst.
            Decision::Show { explicit: false } if strict && self.candidates[column].is_some() => Some(mask_value(&text, mode)),
            Decision::Show { explicit: false } => match cell {
                Cell::Text(value) if strict && !is_safe_for_mcp(value) => Some(mask_value(value, mode)),
                _ => Some(text),
            },
        }
    }

    /// Stan kolumny do pokazania w nagłówku i w oknie kopiowania.
    /// Wszystkie reguły pasujące do kolumny w kolejności sprawdzania (najpierw z warunkiem), z działaniem.
    pub fn matching_rules(&self, column: usize) -> Vec<String> {
        self.column_rules[column]
            .iter()
            .map(|(rule, _)| format!("{} ({})", rule.describe(), if rule.action == RuleAction::Mask { "mask" } else { "show" }))
            .collect()
    }

    pub fn column_state(&self, column: usize) -> ColumnMaskState {
        let rules = &self.column_rules[column];
        if let Some((rule, _)) = rules.iter().find(|(rule, _)| !rule.has_condition()) {
            let conditional = rules.iter().any(|(other, _)| other.has_condition());
            return ColumnMaskState {
                state: if conditional { "conditional" } else if rule.action == RuleAction::Mask { "masked" } else { "shown" }.to_string(),
                reason: format!("rule {}", rule.describe()),
            };
        }
        if let Some((rule, _)) = rules.first() {
            return ColumnMaskState { state: "conditional".to_string(), reason: format!("rule {}", rule.describe()) };
        }
        if let Some(rule) = &self.skipped_by_type[column] {
            return ColumnMaskState { state: "shown".to_string(), reason: format!("rule {} skips numbers and dates", rule.describe()) };
        }
        match &self.candidates[column] {
            Some(reason) => ColumnMaskState { state: "candidate".to_string(), reason: format!("no rule; {reason}") },
            None => ColumnMaskState { state: "shown".to_string(), reason: "no rule".to_string() },
        }
    }
}

/// Maskuje jedną wartość tekstową wybranym sposobem.
pub fn mask_value(value: &str, mode: MaskMode) -> String {
    match mode {
        MaskMode::Placeholder => "<text>".to_string(),
        MaskMode::Hash => {
            let digest = Sha256::digest(value.as_bytes());
            format!("#{:02x}{:02x}{:02x}", digest[0], digest[1], digest[2])
        }
        MaskMode::Prefix3 => match value.split_once('@') {
            Some((local, domain)) if EMAIL.is_match(value) => format!("{}@{}", prefix3(local), prefix3(domain)),
            _ => prefix3(value),
        },
    }
}

fn prefix3(value: &str) -> String {
    let characters: Vec<char> = value.chars().collect();
    if characters.len() <= 3 {
        return "***".to_string();
    }
    format!("{}***", characters[..3].iter().collect::<String>())
}

/// Czy tekst może zostać jawny w wyniku dla MCP: UUID, liczba, data albo wartość enuma.
pub fn is_safe_for_mcp(value: &str) -> bool {
    UUID.is_match(value)
        || DATE.is_match(value)
        || ENUM_VALUE.is_match(value)
        || (NUMBER.is_match(value) && sensitive_value_kind(value).is_none())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn column(table: &str, name: &str) -> ColumnRef {
        ColumnRef { name: name.to_string(), table: table.to_string(), number_or_date: false }
    }

    fn typed_column(table: &str, name: &str, sql_type: &str) -> ColumnRef {
        ColumnRef { name: name.to_string(), table: table.to_string(), number_or_date: is_number_or_date_type(sql_type) }
    }

    fn rule(table: &str, column: &str, when: Option<(&str, &str)>, action: RuleAction) -> MaskRule {
        MaskRule {
            table: table.to_string(),
            column: column.to_string(),
            when_column: when.map(|(name, _)| name.to_string()).unwrap_or_default(),
            when_value: when.map(|(_, value)| value.to_string()).unwrap_or_default(),
            action,
            skip_numbers_and_dates: false,
        }
    }

    #[test]
    fn recognizes_number_and_date_types() {
        for sql_type in ["int", "int(10) unsigned", "BIGINT", "decimal(10,2)", "tinyint(1)", "year", "date", "datetime(3)", "timestamp", "time", "double"] {
            assert!(is_number_or_date_type(sql_type), "{sql_type} should be a number or date type");
        }
        for sql_type in ["varchar(255)", "char", "blob/text", "longblob", "varbinary(16)", "json", "enum('A','B')", "set", "bit(1)", "other", ""] {
            assert!(!is_number_or_date_type(sql_type), "{sql_type} should not be a number or date type");
        }
    }

    #[test]
    fn rule_skipping_numbers_and_dates_masks_only_other_columns() {
        let columns = vec![
            typed_column("users", "email", "varchar"),
            typed_column("users", "mail_sent_on", "timestamp"),
            typed_column("users", "mail_count", "int"),
            typed_column("users", "mail_raw", "blob/text"),
        ];
        let rows = vec![vec![
            Cell::Text("x@example.pl".into()),
            Cell::Date("2026-11-28 10:00:00".into()),
            Cell::Int(3),
            Cell::Text("raw mail".into()),
        ]];
        let skipping = MaskRule { skip_numbers_and_dates: true, ..rule("*", "*mail*", None, RuleAction::Mask) };
        let plan = MaskPlan::new(&columns, &rows, &[skipping]);

        assert!(plan.is_masked(&rows[0], 0));
        assert!(!plan.is_masked(&rows[0], 1), "A timestamp column is skipped");
        assert!(!plan.is_masked(&rows[0], 2), "An int column is skipped");
        assert!(plan.is_masked(&rows[0], 3), "Text in a blob column is masked");
        assert_eq!(plan.column_state(1).state, "shown");
        assert!(plan.column_state(1).reason.contains("skips numbers and dates"));
        assert_eq!(plan.cell_text(&rows[0], 2, MaskMode::Prefix3, true), Some("3".into()), "MCP shows the skipped number");

        let every_type = MaskPlan::new(&columns, &rows, &[rule("*", "*mail*", None, RuleAction::Mask)]);
        assert!(every_type.is_masked(&rows[0], 1) && every_type.is_masked(&rows[0], 2), "Without the option the rule covers every type");
    }

    #[test]
    fn skipped_rule_lets_the_next_rule_decide() {
        let columns = vec![typed_column("users", "phone_mail", "bigint")];
        let rows = vec![vec![Cell::Int(48500100200)]];
        let rules = vec![
            MaskRule { skip_numbers_and_dates: true, ..rule("*", "*mail*", None, RuleAction::Show) },
            rule("*", "*phone*", None, RuleAction::Mask),
        ];
        assert!(MaskPlan::new(&columns, &rows, &rules).is_masked(&rows[0], 0));
    }

    #[test]
    fn default_rules_skip_numbers_and_dates_except_numeric_identifiers() {
        let rules = default_rules();
        let skips = |pattern: &str| rules.iter().find(|rule| rule.column == pattern).map(|rule| rule.skip_numbers_and_dates);
        assert_eq!(skips("*mail*"), Some(true));
        assert_eq!(skips("*token*"), Some(true));
        assert_eq!(skips("*phone*"), Some(false));
        assert_eq!(skips("*pesel*"), Some(false));
        assert_eq!(skips("nip"), Some(false));
        assert_eq!(skips("ip"), Some(false));
    }

    #[test]
    fn rules_saved_without_the_option_cover_every_type() {
        let saved: MaskRule = serde_json::from_str(r#"{"table":"*","column":"*mail*","action":"mask"}"#).unwrap();
        assert!(!saved.skip_numbers_and_dates);
    }

    #[test]
    fn matches_glob_patterns_case_insensitively() {
        assert!(glob_matches("*mail*", "User_Email"));
        assert!(glob_matches("*mail*", "mail"));
        assert!(glob_matches("*setting*_json", "ui_settings_json"));
        assert!(glob_matches("*", "anything"));
        assert!(glob_matches("login", "LOGIN"));
        assert!(!glob_matches("login", "login_count"), "Without * the name must match exactly");
        assert!(!glob_matches("*setting*_json", "settings"));
        assert!(!glob_matches("a*a", "a"));
    }

    #[test]
    fn default_rules_cover_former_name_detection() {
        let rules = default_rules();
        let masked = |name: &str| rules.iter().any(|rule| rule.action == RuleAction::Mask && rule.matches_column(&column("any", name)));
        for name in ["email", "user_email", "fullname", "first_name", "NIP", "pesel", "api_token", "ui_settings_json", "phone_number", "username", "login"] {
            assert!(masked(name), "Default rules should mask {name}");
        }
        for name in ["uuid", "customer_uuid", "total_amount", "order_date", "order_status", "status"] {
            assert!(!masked(name), "Default rules should not mask {name}");
        }
    }

    #[test]
    fn detects_sensitive_values() {
        assert_eq!(sensitive_value_kind("anna.kowalska@example.pl"), Some("e-mail"));
        assert_eq!(sensitive_value_kind("203.0.113.10"), Some("IP address"));
        assert_eq!(sensitive_value_kind("90010112345"), Some("PESEL/NIP"));
        assert_eq!(sensitive_value_kind("123-456-78-90"), Some("PESEL/NIP"));
        assert_eq!(sensitive_value_kind("ORDER_PAID"), None);
        assert_eq!(sensitive_value_kind("2026-11-28"), None);
    }

    #[test]
    fn masks_only_by_rules_and_marks_value_candidates() {
        let columns = vec![column("t", "uuid"), column("t", "contact"), column("t", "email")];
        let rows = vec![vec![
            Cell::Text("11111111-aaaa-11f1-8000-000000000001".into()),
            Cell::Text("jan@example.pl".into()),
            Cell::Text("x@example.pl".into()),
        ]];
        let plan = MaskPlan::new(&columns, &rows, &[]);

        assert!(!plan.is_masked(&rows[0], 1), "Without a rule nothing is masked, even e-mail values");
        assert!(!plan.is_masked(&rows[0], 2), "Without a rule a column named email is not masked");
        assert_eq!(plan.column_state(0).state, "shown");
        assert_eq!(plan.column_state(1).state, "candidate", "E-mail values make the column a candidate");
        assert!(plan.column_state(1).reason.contains("e-mail"));
    }

    #[test]
    fn mcp_masks_whole_candidate_columns_until_a_show_rule() {
        let columns = vec![column("t", "contact"), column("t", "note")];
        let rows = vec![
            vec![Cell::Text("jan@example.pl".into()), Cell::Text("ORDER_PAID".into())],
            vec![Cell::Text("12345".into()), Cell::Text("2026-11-28".into())],
        ];
        let plan = MaskPlan::new(&columns, &rows, &[]);
        assert_eq!(plan.cell_text(&rows[1], 0, MaskMode::Prefix3, true), Some("123***".into()), "A number in a candidate column is masked for MCP");
        assert_eq!(plan.cell_text(&rows[1], 0, MaskMode::Prefix3, false), Some("12345".into()), "Copy in the app is not affected");
        assert_eq!(plan.cell_text(&rows[1], 1, MaskMode::Prefix3, true), Some("2026-11-28".into()), "Other columns keep the usual MCP rules");

        let shown = MaskPlan::new(&columns, &rows, &[rule("t", "contact", None, RuleAction::Show)]);
        assert_eq!(shown.cell_text(&rows[0], 0, MaskMode::Prefix3, true), Some("jan@example.pl".into()), "A show rule unlocks the column for MCP");
    }

    #[test]
    fn rules_with_patterns_mask_and_show() {
        let columns = vec![column("users", "email"), column("notes", "body"), column("users", "backup_mail")];
        let rows = vec![vec![Cell::Text("x@example.pl".into()), Cell::Text("tekst".into()), Cell::Text("y@example.pl".into())]];
        let rules = vec![
            rule("users", "email", None, RuleAction::Show),
            rule("notes", "*", None, RuleAction::Mask),
            rule("*", "*mail*", None, RuleAction::Mask),
        ];
        let plan = MaskPlan::new(&columns, &rows, &rules);

        assert!(!plan.is_masked(&rows[0], 0), "The first matching rule wins (show)");
        assert!(plan.is_masked(&rows[0], 1), "Wildcard column rule should mask every column of the table");
        assert!(plan.is_masked(&rows[0], 2), "Pattern *mail* should match backup_mail");
        assert_eq!(plan.column_state(0).state, "shown", "A column shown by a rule is not a candidate");
    }

    fn mask_setting_values() -> MaskRule {
        rule("app_settings", "setting_value", None, RuleAction::Mask)
    }

    #[test]
    fn conditional_show_rule_unmasks_only_matching_rows() {
        let columns = vec![column("app_settings", "setting_key"), column("app_settings", "setting_value")];
        let rows = vec![
            vec![Cell::Text("theme".into()), Cell::Text("\"DARK\"".into())],
            vec![Cell::Text("api_token".into()), Cell::Text("abcdef123456".into())],
        ];
        let rules = vec![mask_setting_values(), rule("app_settings", "setting_value", Some(("setting_key", "THEME")), RuleAction::Show)];
        let plan = MaskPlan::new(&columns, &rows, &rules);

        assert_eq!(plan.cell_text(&rows[0], 1, MaskMode::Prefix3, true), Some("\"DARK\"".into()), "Explicitly shown value should be visible to MCP");
        assert_eq!(plan.cell_text(&rows[1], 1, MaskMode::Prefix3, false), Some("abc***".into()));
        assert_eq!(plan.column_state(1).state, "conditional");
    }

    #[test]
    fn conditional_rule_cannot_be_checked_without_condition_column() {
        let columns = vec![column("app_settings", "setting_value")];
        let rows = vec![vec![Cell::Text("abcdef123456".into())]];
        let rules = vec![mask_setting_values(), rule("app_settings", "setting_value", Some(("setting_key", "x")), RuleAction::Show)];
        let plan = MaskPlan::new(&columns, &rows, &rules);

        assert!(plan.is_masked(&rows[0], 0), "Show rule without its condition column should not apply");
    }

    #[test]
    fn rules_match_table_case_insensitively_and_ignore_other_tables() {
        let columns = vec![column("App_Settings", "setting_value"), column("other", "setting_value")];
        let rows = vec![vec![Cell::Text("1".into()), Cell::Text("1".into())]];
        let plan = MaskPlan::new(&columns, &rows, &[mask_setting_values()]);

        assert!(plan.is_masked(&rows[0], 0));
        assert!(!plan.is_masked(&rows[0], 1), "Rule for one table should not touch other tables");
    }

    #[test]
    fn masks_with_prefix3() {
        assert_eq!(mask_value("anna.example@example.com", MaskMode::Prefix3), "ann***@exa***");
        assert_eq!(mask_value("Example Customer", MaskMode::Prefix3), "Exa***");
        assert_eq!(mask_value("abc", MaskMode::Prefix3), "***");
    }

    #[test]
    fn masks_with_placeholder_and_stable_hash() {
        assert_eq!(mask_value("anything", MaskMode::Placeholder), "<text>");
        let first = mask_value("jan@example.pl", MaskMode::Hash);
        assert_eq!(first, mask_value("jan@example.pl", MaskMode::Hash), "Same value should give the same hash");
        assert_ne!(first, mask_value("anna@example.pl", MaskMode::Hash), "Different values should give different hashes");
        assert!(!first.contains("jan"), "Hash should not reveal the value");
    }

    #[test]
    fn strict_mode_masks_free_text_but_keeps_identifiers() {
        let columns = vec![column("t", "a")];
        let plan = MaskPlan::new(&columns, &[], &[]);
        let text = |cell: Cell, strict: bool| plan.cell_text(&[cell], 0, MaskMode::Prefix3, strict);

        assert_eq!(text(Cell::Text("Example Customer".into()), true), Some("Exa***".into()));
        assert_eq!(text(Cell::Text("Example Customer".into()), false), Some("Example Customer".into()), "Copy mode keeps free text");
        assert_eq!(text(Cell::Text("ORDER_PAID".into()), true), Some("ORDER_PAID".into()));
        assert_eq!(text(Cell::Text("11111111-aaaa-11f1-8000-000000000001".into()), true), Some("11111111-aaaa-11f1-8000-000000000001".into()));
        assert_eq!(text(Cell::Text("1234567890".into()), true), Some("123***".into()));
        assert_eq!(text(Cell::Int(123000), true), Some("123000".into()));
        assert_eq!(text(Cell::Null, true), None);
    }
}
