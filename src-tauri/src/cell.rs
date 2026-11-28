//! Wartość komórki wyniku zapytania.

use serde::ser::{Serialize, Serializer};
use std::cmp::Ordering;

#[derive(Clone, Debug, PartialEq)]
pub enum Cell {
    Null,
    Int(i64),
    UInt(u64),
    Float(f64),
    /// Liczba w postaci tekstu (DECIMAL), zachowana bez utraty precyzji.
    Decimal(String),
    Text(String),
    /// Data, czas albo data z czasem w formacie ISO bez strefy.
    Date(String),
    /// Dane binarne - tylko rozmiar w bajtach.
    Bytes(usize),
}

impl Cell {
    /// Tekst komórki do kopiowania i maskowania; `None` dla NULL.
    pub fn as_text(&self) -> Option<String> {
        match self {
            Cell::Null => None,
            Cell::Int(value) => Some(value.to_string()),
            Cell::UInt(value) => Some(value.to_string()),
            Cell::Float(value) => Some(value.to_string()),
            Cell::Decimal(value) | Cell::Text(value) | Cell::Date(value) => Some(value.clone()),
            Cell::Bytes(size) => Some(format!("<binary {size} B>")),
        }
    }

    fn numeric(&self) -> Option<f64> {
        match self {
            Cell::Int(value) => Some(*value as f64),
            Cell::UInt(value) => Some(*value as f64),
            Cell::Float(value) => Some(*value),
            Cell::Decimal(value) => value.parse().ok(),
            _ => None,
        }
    }

    /// Porządek do sortowania: NULL na początku, liczby numerycznie, reszta tekstowo.
    pub fn compare(&self, other: &Cell) -> Ordering {
        match (self, other) {
            (Cell::Null, Cell::Null) => Ordering::Equal,
            (Cell::Null, _) => Ordering::Less,
            (_, Cell::Null) => Ordering::Greater,
            _ => match (self.numeric(), other.numeric()) {
                (Some(left), Some(right)) => left.partial_cmp(&right).unwrap_or(Ordering::Equal),
                _ => self.as_text().cmp(&other.as_text()),
            },
        }
    }
}

impl Serialize for Cell {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Cell::Null => serializer.serialize_none(),
            Cell::Int(value) => serializer.serialize_i64(*value),
            Cell::UInt(value) => serializer.serialize_u64(*value),
            Cell::Float(value) => serializer.serialize_f64(*value),
            Cell::Decimal(value) | Cell::Text(value) | Cell::Date(value) => serializer.serialize_str(value),
            Cell::Bytes(size) => serializer.serialize_str(&format!("<binary {size} B>")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_numbers_numerically_and_nulls_first() {
        assert_eq!(Cell::Int(9).compare(&Cell::Decimal("10.5".into())), Ordering::Less);
        assert_eq!(Cell::Null.compare(&Cell::Int(1)), Ordering::Less);
        assert_eq!(Cell::Text("b".into()).compare(&Cell::Text("a".into())), Ordering::Greater);
    }
}
