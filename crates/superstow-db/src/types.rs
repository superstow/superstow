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

/// How far agents may go with what a rule covers. Ordered: each level grants
/// everything the one below it does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Access {
    Private,
    Shared,
    Trusted,
}

impl Access {
    /// The stored spelling, matching the column's CHECK constraint.
    pub fn as_str(self) -> &'static str {
        match self {
            Access::Private => "private",
            Access::Shared => "shared",
            Access::Trusted => "trusted",
        }
    }
}

impl From<String> for Access {
    /// Anything unrecognised reads as private: a corrupted row must never
    /// widen what agents can see.
    fn from(raw: String) -> Self {
        match raw.as_str() {
            "shared" => Access::Shared,
            "trusted" => Access::Trusted,
            _ => Access::Private,
        }
    }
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
