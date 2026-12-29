/**
 * A note's History panel: editing sessions newest first, a version shown
 * against the note's text now, restoring one, and what the plan keeps.
 */

import { fireEvent, screen, waitFor, within } from "@solidjs/testing-library";
import { createSignal, Show, Suspense } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteHistoryPanel } from "@/components/notes/NoteHistoryPanel";
import { sessionStore } from "@/lib/session";
import { type DecryptedSnapshot, EnvelopeError, transport } from "@/lib/transport";
import { seed, store } from "../../../support/fake-transport";
import { expectAddTimeOnlyOnceOpen } from "../../../support/payments";
import { renderRouted } from "../../../support/router";
import { staysOnPage } from "../../../support/stays-on-page";
import { lockForTest, unlockForTest } from "../../../support/unlock";

const NOTE = "note-003";
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

/** Three earlier versions in two sessions, the later written by the seeded
 *  agent's accepted edit, below the note's text now. */
function seedHistory() {
  const note = store.notes.get(NOTE);
  if (!note) throw new Error("seeded note missing");
  note.versions = [
    { snapshot_id: "v1", body: "Plan the launch.", created_at: ago(180) },
    { snapshot_id: "v2", body: "Plan the launch. Write the docs.", created_at: ago(120) },
    {
      snapshot_id: "v3",
      body: "Plan the launch. Write the docs. Ship it.",
      created_at: ago(118),
      author: { pairing_id: "pair-001" },
    },
  ];
}

function renderPanel(opts: { canRestore?: boolean } = {}) {
  const [current, setCurrent] = createSignal<DecryptedSnapshot | null>(null);
  const onRestored = vi.fn(async () => setCurrent(await transport.notes.readBody(NOTE)));
  void transport.notes.readBody(NOTE).then(setCurrent);
  renderRouted(() => (
    <Suspense>
      <Show when={current()}>
        {(head) => (
          <NoteHistoryPanel
            noteId={NOTE}
            current={head()}
            canRestore={opts.canRestore ?? true}
            onRestored={onRestored}
            onClose={() => {}}
          />
        )}
      </Show>
    </Suspense>
  ));
  return { onRestored, setCurrent };
}

const entries = async () =>
  within(await screen.findByRole("list", { name: "Versions" })).findAllByRole("listitem");

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  seedHistory();
  await unlockForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  lockForTest();
});

describe("NoteHistoryPanel", () => {
  it("lists editing sessions newest first, each with who wrote it and how much changed", async () => {
    renderPanel();
    const [now, session, first] = await entries();
    expect(now).toHaveTextContent("Now");
    await waitFor(() => expect(session).toHaveTextContent("Claude Code (dev)"));
    await waitFor(() => expect(session).toHaveTextContent("1 change"));
    expect(first).toHaveTextContent("First version");

    fireEvent.click(within(session as HTMLElement).getByRole("button", { name: "2 saves" }));
    const saves = within(session as HTMLElement).getByRole("list", { name: "Saves" });
    expect(within(saves).getAllByRole("listitem")).toHaveLength(2);
  });

  it("shows a version against the note's text now, or plain", async () => {
    const oldest = store.notes.get(NOTE)?.versions?.[0];
    if (oldest) oldest.body = "Plan the launch.\u200B";
    renderPanel();
    const [, , first] = await entries();
    const stays = staysOnPage(screen.getByTestId("note-history"));
    fireEvent.click(within(first as HTMLElement).getByRole("button", { name: /^Show version/ }));
    const shown = await screen.findByTestId("history-version-text");
    expect(stays()).toBe(true);
    const marked = (tag: string) =>
      [...shown.querySelectorAll(tag)].map((e) => e.textContent).join(" ");
    // Read from the text now to this version: what restoring it would do.
    await waitFor(() => expect(marked("ins")).toMatch(/Plan.*launch/));
    expect(marked("del")).toMatch(/Superstow.*body/);
    // A character that shows as nothing shows as a mark, in both views.
    expect(marked("ins")).toMatch(/ZWSP/);

    fireEvent.click(screen.getByRole("radio", { name: "Plain" }));
    expect(screen.getByTestId("history-version-text")).toHaveTextContent(/^Plan the launch\.ZWSP$/);
    expect(screen.getByTestId("history-version-text").querySelector("del")).toBeNull();
  });

  it("restores a version as a new one on top, keeping the one it replaced", async () => {
    const { onRestored } = renderPanel();
    const [, , first] = await entries();
    fireEvent.click(within(first as HTMLElement).getByRole("button", { name: /^Show version/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore this version" }));

    await waitFor(() => expect(onRestored).toHaveBeenCalledOnce());
    expect((await transport.notes.readBody(NOTE)).body).toBe("Plan the launch.");
    expect(screen.getByRole("status")).toHaveTextContent("Version restored");
    // Restored minutes after the text it replaced: one session of two saves.
    const [now] = await entries();
    fireEvent.click(await within(now as HTMLElement).findByRole("button", { name: "2 saves" }));
    const saves = within(now as HTMLElement).getByRole("list", { name: "Saves" });
    expect(within(saves).getAllByRole("listitem")).toHaveLength(2);
  });

  it("reads the list again once a run of saves settles, not on every save", async () => {
    const { setCurrent } = renderPanel();
    await entries();
    const lists = vi.spyOn(transport.notes, "history");
    for (const more of [" One.", " Two.", " Three."]) {
      const head = await transport.notes.readBody(NOTE);
      setCurrent(
        await transport.notes.patchBody(NOTE, {
          body: head.body + more,
          previousSnapshotId: head.snapshotId,
          opCount: head.opCount + 1,
        }),
      );
    }
    const [now] = await entries();
    await waitFor(() => expect(now).toHaveTextContent("4 saves"), { timeout: 5000 });
    expect(lists).toHaveBeenCalledTimes(1);
  });

  it("waits for unsaved typing before it restores", async () => {
    renderPanel({ canRestore: false });
    const [, , first] = await entries();
    fireEvent.click(within(first as HTMLElement).getByRole("button", { name: /^Show version/ }));
    expect(await screen.findByRole("button", { name: "Restore this version" })).toBeDisabled();
  });

  it("says plainly when a version will not open", async () => {
    vi.spyOn(transport.notes, "readVersion").mockRejectedValue(
      new EnvelopeError("decrypt_failed", "would not open"),
    );
    renderPanel();
    const [, , first] = await entries();
    fireEvent.click(within(first as HTMLElement).getByRole("button", { name: /^Show version/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not be opened/);
    expect(screen.getByRole("button", { name: "Restore this version" })).toBeDisabled();
  });

  it.each([
    ["free", { by: "free", days: 7 } as const, true],
    ["paid", { by: "paid", days: 90 } as const, false],
    ["no plans", null, false],
  ])("on %s says how far back the free plan keeps versions only there", async (_, kept, shown) => {
    store.historyKept = kept;
    renderPanel();
    await entries();
    const line = screen.queryByText(/free plan keeps 7 days/i);
    expect(line !== null).toBe(shown);
    if (shown) {
      expectAddTimeOnlyOnceOpen(line?.textContent);
      expect(screen.getByRole("link", { name: "See your plan" })).toHaveAttribute(
        "href",
        "/settings#plan",
      );
    }
  });
});
