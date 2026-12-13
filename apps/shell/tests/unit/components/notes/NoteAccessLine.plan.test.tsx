/**
 * The note's access line reads the account's plan: after paid time ends, a
 * trusted note's tooltip stops promising direct writes.
 */

import { render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BillingSummary } from "@/lib/api/types";
import { _resetFolderSettingsStoreForTests } from "@/lib/folders/settings-store";
import { sessionStore } from "@/lib/session";
import { seed } from "../../../support/fake-transport";
import { unlockForTest } from "../../../support/unlock";

const base: BillingSummary = {
  enabled: true,
  limits: true,
  plan: "free",
  paid_through_at: "2020-01-01T00:00:00Z",
  storage_used: 0,
  storage_limit: 100,
  bridges_used: 0,
  bridge_limit: 1,
  payments: [],
};
let summary = base;

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>();
  return {
    ...actual,
    transport: { ...actual.transport, billing: { summary: async () => summary } },
  };
});

const { NoteAccessLine } = await import("@/components/notes/NoteAccessLine");
const { transport } = await import("@/lib/transport");

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  _resetFolderSettingsStoreForTests();
  await unlockForTest();
  await transport.folders.settings.set("inbox", "trusted");
});

afterEach(() => {
  sessionStore.signOut();
});

describe("NoteAccessLine by plan", () => {
  it("says a lapsed account's trusted changes wait", async () => {
    summary = base;
    render(() => <NoteAccessLine path="inbox/idea" />);
    const line = await screen.findByTestId("note-access");
    await waitFor(() => expect(line.title).toMatch(/paid time ended/));
  });

  it("says they land with paid time", async () => {
    summary = { ...base, plan: "paid", paid_through_at: "2099-01-01T00:00:00Z" };
    render(() => <NoteAccessLine path="inbox/idea" />);
    const line = await screen.findByTestId("note-access");
    expect(line.title).toMatch(/land straight away/);
    await new Promise((r) => setTimeout(r, 0));
    expect(line.title).toMatch(/land straight away/);
  });
});
