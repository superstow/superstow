//! Pieces of SQL that several modules write the same way.

use sqlx::{
    query::QueryAs,
    sqlite::{SqliteArguments, SqliteRow},
    FromRow, Sqlite, SqliteConnection,
};

use crate::error::DbError;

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

/// Every row of `sql_for(n)`, a statement that binds `account_id` first and
/// then an `IN` list of `n` values, read over all of `values` a chunk of at
/// most [`MAX_IN_LIST`] at a time: one statement for any list a route takes,
/// and still under SQLite's limit on bound variables for a longer one.
pub(crate) async fn fetch_in<O>(
    conn: &mut SqliteConnection,
    account_id: &str,
    values: &[&str],
    sql_for: impl Fn(usize) -> String,
) -> Result<Vec<O>, DbError>
where
    O: for<'r> FromRow<'r, SqliteRow> + Send + Unpin,
{
    let mut rows = Vec::with_capacity(values.len());
    for chunk in values.chunks(MAX_IN_LIST) {
        let sql = sql_for(chunk.len());
        let query = sqlx::query_as::<_, O>(&sql).bind(account_id);
        rows.extend(bind_in(query, chunk).fetch_all(&mut *conn).await?);
    }
    Ok(rows)
}
