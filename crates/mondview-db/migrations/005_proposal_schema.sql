-- Proposals carry the agent's intended note type + frontmatter.
--
-- Until now a proposal stored only its (sealed) body; the agent's `type` and
-- any frontmatter were dropped, so accept defaulted new notes to capture/{} and
-- the triage gate had nothing to validate. These additive plaintext columns let
-- the review surface (and, later, the server) validate the proposed metadata and
-- let accept materialise it. Same posture as notes.frontmatter (routing-visible,
-- not encrypted). Existing rows default to NULL = "no proposed metadata".
--
-- note_type is set for new-note proposals (an edit's type comes from its target).
-- frontmatter_json is the proposed frontmatter as a JSON object string.
ALTER TABLE proposals ADD COLUMN note_type TEXT;
ALTER TABLE proposals ADD COLUMN frontmatter_json TEXT;
