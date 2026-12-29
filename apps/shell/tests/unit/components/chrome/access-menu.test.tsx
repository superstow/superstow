/**
 * The Agent access menu's levels: without paid time Trusted can't be picked,
 * and a row trusted from when there was paid time says why it now waits.
 */

import { describe, expect, it, vi } from "vitest";
import { accessLevelItems } from "@/components/chrome/access-menu";
import type { AccessRule } from "@/lib/folders/sharing";
import { expectAddTimeOnlyOnceOpen } from "../../../support/payments";

const trustedRule: AccessRule = { folderPath: "inbox", access: "trusted", kind: "folder" };
const item = (items: ReturnType<typeof accessLevelItems>, label: string) => {
  const found = items.find((i) => i.label === label);
  if (!found) throw new Error(`no ${label} item`);
  return found;
};

describe("accessLevelItems", () => {
  it("offers Trusted by default", () => {
    const trusted = item(accessLevelItems("inbox", "folder", [], vi.fn()), "Trusted");
    expect(trusted.disabled).toBe(false);
    expect(trusted.description).toMatch(/land straight away/);
  });

  it("locks Trusted without paid time, leaving the other levels", () => {
    const items = accessLevelItems("inbox", "folder", [], vi.fn(), false);
    expect(item(items, "Trusted").disabled).toBe(true);
    expect(item(items, "Trusted").description).toBe("Needs paid time.");
    expect(item(items, "Shared").disabled).toBe(false);
    expect(item(items, "Private").disabled).toBe(false);
  });

  it("keeps a lapsed row ticked and says why, and it can still step down", () => {
    const choose = vi.fn();
    const items = accessLevelItems("inbox", "folder", [trustedRule], choose, false);
    const trusted = item(items, "Trusted");
    expect(trusted.checked).toBe(true);
    expect(trusted.disabled).toBe(true);
    expect(trusted.description).toMatch(/paid time ended/);
    expectAddTimeOnlyOnceOpen(trusted.description);
    item(items, "Shared").onSelect();
    expect(choose).toHaveBeenCalledWith("shared");
  });
});
