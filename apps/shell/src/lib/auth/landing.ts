/**
 * Where an unlocked vault opens: `landingAfterSignIn`'s rule, with this
 * device's last note and the vault's notes. Call it once the key is open.
 */

import { getLastNote } from "@/lib/theme";
import { transport } from "@/lib/transport";
import { landingAfterSignIn } from "./return-to";

export function landingFor(raw: unknown): Promise<string> {
  return landingAfterSignIn(raw, getLastNote(), () => transport.notes.list());
}
