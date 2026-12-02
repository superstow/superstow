import { UNKNOWN_BRIDGE, UNKNOWN_BRIDGE_OPENING } from "@/lib/bridges/label";
import type { Notice } from "./notices";

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

/** What a bridge did as a line of text, with its name, or null if the name is
 *  not known (a bridge from another device, before the list loads). Apart from
 *  the rest of the notices, for the landing page's demo: it says the same
 *  words and needs none of what is behind them. */
export function bridgeNoticeText(
  notice: Pick<Notice, "kind" | "count">,
  bridge: string | null,
): string {
  const n = notice.count;
  const from = bridge ?? UNKNOWN_BRIDGE;
  switch (notice.kind) {
    case "proposal":
      return `${n} ${plural(n, "proposal", "proposals")} from ${from}`;
    case "landed":
      return `${n} ${plural(n, "change", "changes")} from ${from} saved to ${plural(n, "a trusted note", "trusted notes")}`;
    case "connected":
      return `${bridge ?? UNKNOWN_BRIDGE_OPENING} connected`;
    case "disconnected":
      return `${bridge ?? UNKNOWN_BRIDGE_OPENING} disconnected`;
  }
}
