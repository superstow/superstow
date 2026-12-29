/**
 * Where an unlocked vault opens: `landingAfterSignIn`'s rule, with the notes
 * opened on this device and the vault's notes. Opened: the last note open,
 * then the open tabs, which older builds kept where they kept no last note.
 * Call it once the key is open.
 */

import { getLastNote, getOpenTabs } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { landingAfterSignIn } from "./return-to";

export function landingFor(raw: unknown): Promise<string> {
  const last = getLastNote();
  const opened = last ? [last, ...getOpenTabs()] : getOpenTabs();
  return landingAfterSignIn(raw, opened, () => transport.notes.list());
}
