//! How a stored time is written.

use time::{format_description::well_known::Iso8601, OffsetDateTime, UtcOffset};

/// `at` as an RFC 3339 string in UTC, the one format every stored time uses.
///
/// Always nine digits of fraction, so text order is time order. Times stored
/// before this was so had their trailing zeros dropped, and a shorter one sorts
/// after any other that shares its digits (`.12Z` after `.123Z`): beside those,
/// two times that close together may still be out of order.
pub fn iso(at: OffsetDateTime) -> String {
    at.to_offset(UtcOffset::UTC)
        .format(&Iso8601::DEFAULT)
        .expect("a UTC time formats")
}

#[cfg(test)]
mod tests {
    use super::*;
    use time::{format_description::well_known::Rfc3339, Duration};

    /// Stored times are compared as text, so text order has to be time order,
    /// down to a fraction that ends in zeros or is all zeros.
    #[test]
    fn stored_times_sort_as_text_in_time_order() {
        let second = OffsetDateTime::from_unix_timestamp(1_800_000_000).unwrap();
        let texts: Vec<String> = [
            0,
            1,
            120_000_000,
            123_000_000,
            123_456_000,
            123_456_789,
            200_000_000,
            1_000_000_000,
        ]
        .into_iter()
        .map(|nanos| iso(second + Duration::nanoseconds(nanos)))
        .collect();
        assert!(texts.windows(2).all(|w| w[0] < w[1]), "{texts:#?}");
        // Still RFC 3339 in UTC, as the web app and SQLite read it.
        for text in &texts {
            assert!(text.ends_with('Z'), "{text}");
            assert!(OffsetDateTime::parse(text, &Rfc3339).is_ok(), "{text}");
        }
    }
}
