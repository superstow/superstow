//! Pieces of SQL that several modules write the same way.

use sqlx::{query::QueryAs, sqlite::SqliteArguments, Sqlite};

/// How a statement picks a note's head among its snapshots, aliased `$alias`:
/// the newest, and of two written in the same instant the later insert. Every
/// query that reads a head orders this way, so "head" means one snapshot
/// everywhere. A literal, so a statement can `concat!` it in.
macro_rules! head_first {
    ($alias:literal) => {
        concat!(
            "ORDER BY ",
            $alias,
            ".created_at DESC, ",
            $alias,
            ".rowid DESC LIMIT 1"
        )
    };
}

/// The most values one `IN (...)` list binds: well under SQLite's limit on
/// bound variables, with room for the statement's own.
pub(crate) const MAX_IN_LIST: usize = 500;

/// `?, ?, ?`: one placeholder for each of `n` values in an `IN (...)` list.
pub(crate) fn placeholders(n: usize) -> String {
    vec!["?"; n].join(", ")
}

/// `query` with each of `values` bound in turn, for the list [`placeholders`]
/// wrote. Values bound before it stay first; any bound after come after.
pub(crate) fn bind_in<'q, O>(
    mut query: QueryAs<'q, Sqlite, O, SqliteArguments<'q>>,
    values: &[&'q str],
) -> QueryAs<'q, Sqlite, O, SqliteArguments<'q>> {
    for value in values {
        query = query.bind(*value);
    }
    query
}
