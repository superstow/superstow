-- Migration 035 marked every existing note confirmed, but a bridge could
-- already file a note server-side before then, at the level it claimed. Those
-- notes (the ones with an origin) still listed trusted go back to unconfirmed:
-- the browser confirms the ones its rules make trusted on its next list, and
-- holds the rest for the person to keep or remove. A bridge note already off
-- trusted is left alone: edits to it wait for review anyway, and flagging it
-- would claim it landed somewhere it was later moved to.
UPDATE notes SET level_confirmed = 0
 WHERE origin_pairing_id IS NOT NULL AND access = 'trusted';
