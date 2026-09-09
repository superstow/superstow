//! Typed enums for status-style columns. Routing through these instead
//! of free `&str` makes a typo at a call site (e.g. `"Pending"` vs the
//! `"pending"` the CHECK constraint expects) a compile error rather than
//! a silent zero-row filter.
//!
//! Each enum derives `sqlx::Type` so it round-trips through TEXT columns
//! using the same snake_case strings the wire types use.

use serde::{Deserialize, Serialize};

/// A note's `type_id`.
///
/// Note types are an **open set** (per the note-type schema ADR): the four
/// user-facing built-ins (`capture`, `decision`, `project`, `reference`) and
/// two system types (`composer`, `note-type`) are bundled, but users define
/// additional types in their vault as `note-type` notes. The runtime type
/// registry — which validates a type's frontmatter schema — lives client-side;
/// the server stores and round-trips whatever `type_id` string it is given
/// (the `notes.type` column is plain `TEXT`). Validation is non-blocking: an
/// unknown `type_id` is never rejected here, it just has no built-in schema.
///
/// Stored as a transparent `String` so it binds to / reads from TEXT and
/// serialises on the wire exactly as the bare snake_case string did before
/// the set was opened up.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, sqlx::Type)]
#[serde(transparent)]
#[sqlx(transparent)]
pub struct NoteType(pub String);

impl NoteType {
    // Built-in user-facing type_ids.
    pub const CAPTURE: &'static str = "capture";
    pub const DECISION: &'static str = "decision";
    pub const PROJECT: &'static str = "project";
    pub const REFERENCE: &'static str = "reference";
    // System type_ids (not user-facing in the Note types panel).
    pub const COMPOSER: &'static str = "composer";
    pub const NOTE_TYPE: &'static str = "note-type";

    /// Wrap an arbitrary `type_id` string. Accepts any value — the open set is
    /// intentional; schema validation happens in the client registry, not here.
    pub fn new(type_id: impl Into<String>) -> Self {
        Self(type_id.into())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    // Convenience constructors for the built-ins, used by seeds, fixtures, and
    // the defaults the app creates on the user's behalf.
    pub fn capture() -> Self {
        Self(Self::CAPTURE.to_string())
    }
    pub fn decision() -> Self {
        Self(Self::DECISION.to_string())
    }
    pub fn project() -> Self {
        Self(Self::PROJECT.to_string())
    }
    pub fn reference() -> Self {
        Self(Self::REFERENCE.to_string())
    }
}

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
    fn note_type_serde_matches_wire() {
        // Built-ins serialise as the bare snake_case string, unchanged from the
        // closed-enum era so the wire contract is untouched.
        let json = serde_json::to_string(&NoteType::reference()).unwrap();
        assert_eq!(json, "\"reference\"");
        let parsed: NoteType = serde_json::from_str("\"composer\"").unwrap();
        assert_eq!(parsed, NoteType::new(NoteType::COMPOSER));
    }

    #[test]
    fn note_type_accepts_user_defined_ids() {
        // The set is open: an arbitrary user-defined type_id round-trips and is
        // never rejected (schema validation is a client-side concern).
        let parsed: NoteType = serde_json::from_str("\"meeting\"").unwrap();
        assert_eq!(parsed.as_str(), "meeting");
        assert_eq!(serde_json::to_string(&parsed).unwrap(), "\"meeting\"");
        // The hyphenated system type round-trips too.
        let nt: NoteType = serde_json::from_str("\"note-type\"").unwrap();
        assert_eq!(nt, NoteType::new(NoteType::NOTE_TYPE));
    }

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
