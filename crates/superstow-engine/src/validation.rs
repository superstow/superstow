//! Input validation — the single home for the domain rules previously living
//! in the HTTP note handlers and shared into the folder handlers by a
//! cross-module `use`. Every validator returns [`EngineResult`]; the ciphertext
//! itself is opaque, so these rules gate only the plaintext, routing-visible
//! shape (path, frontmatter, structure, client-supplied ids).

use crate::error::{EngineError, EngineResult};

/// Validate a client-supplied ID: alphanumeric plus `_` and `-`, 1–64 chars.
/// `field` names the offending input in the error message.
pub fn validate_client_id(id: &str, field: &str) -> EngineResult<()> {
    if id.is_empty() || id.len() > 64 {
        return Err(EngineError::invalid_input(format!(
            "{field} length out of range (1–64)"
        )));
    }
    if !id
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(EngineError::invalid_input(format!(
            "{field} contains invalid characters (alphanumeric, '_', '-' only)"
        )));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn client_id_rules() {
        assert!(validate_client_id("note_ABC-123", "note_id").is_ok());
        assert!(validate_client_id("", "note_id").is_err());
        assert!(validate_client_id(&"x".repeat(65), "note_id").is_err());
        assert!(validate_client_id("has space", "note_id").is_err());
        assert!(validate_client_id("has/slash", "note_id").is_err());
    }
}
