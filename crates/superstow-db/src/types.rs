//! Typed enums for status-style columns. Routing through these instead
//! of free `&str` makes a typo at a call site (e.g. `"Pending"` vs the
//! `"pending"` the CHECK constraint expects) a compile error rather than
//! a silent zero-row filter.
//!
//! Each enum derives `sqlx::Type` so it round-trips through TEXT columns
//! using the same snake_case strings the wire types use.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "TEXT", rename_all = "snake_case")]
#[serde(rename_all = "snake_case")]
pub enum AccountStatus {
    Active,
    Lapsed,
    ClosedPending,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, sqlx::Type)]
#[sqlx(type_name = "TEXT", rename_all = "snake_case")]
#[serde(rename_all = "snake_case")]
pub enum ProposalStatus {
    Pending,
    Accepted,
    Rejected,
    Dismissed,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_status_snake_case() {
        assert_eq!(
            serde_json::to_string(&AccountStatus::ClosedPending).unwrap(),
            "\"closed_pending\""
        );
    }

    #[test]
    fn proposal_status_snake_case() {
        assert_eq!(
            serde_json::to_string(&ProposalStatus::Dismissed).unwrap(),
            "\"dismissed\""
        );
    }
}
