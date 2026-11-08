-- Whether the browser has confirmed a note's access level against its sealed
-- path. The server cannot read paths, so a note a bridge creates is filed at
-- the level the bridge claims and starts unconfirmed: until the browser has
-- checked it, an edit to it waits for review even if it is listed trusted.
-- Every note before this column was written by the browser: confirmed.
ALTER TABLE notes ADD COLUMN level_confirmed INTEGER NOT NULL DEFAULT 1;
