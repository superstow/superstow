/**
 * The storage meter follows the writes that change usage. It used to load once
 * and catch up only when the tab came back into view, so after an import or an
 * accept the explorer footer kept its old figure ("0 B of 100 MB") until a
 * reload or a visit to Settings.
 *
 * A write refreshes the account summary once, at its end: no polling, and
 * every mounted reader shares that one request.
 */

import { createMemoryHistory, MemoryRouter, Route, useParams } from "@solidjs/router";
import { fireEvent, render, screen, waitFor, within } from "@solidjs/testing-library";
import type { JSX } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BillingSummary } from "@/lib/api/types";
import { _resetFolderSettingsStoreForTests } from "@/lib/folders/settings-store";
import { _resetNotesStoreForTests, refetchNotes } from "@/lib/notes/store";
import { _resetMockBusForTests } from "@/lib/realtime/bus";
import { endSession, sessionStore } from "@/lib/session";
import { applyExpandedFolders } from "@/lib/theme";
import { seed } from "../../../support/fake-transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

const MB = 1024 * 1024;
/** What the server would say is stored right now. */
let used = 0;
/** How many times the summary was asked for. */
let calls = 0;
/** When set, the next summary asked for waits on it before answering. */
let holdNext: Promise<void> | null = null;
/** Lets a held summary answer; afterEach calls it so no test leaves one hanging. */
let releaseHeld = () => {};

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>();
  return {
    ...actual,
    transport: {
      ...actual.transport,
      billing: {
        summary: async (): Promise<BillingSummary> => {
          calls++;
          // What the server holds when the request arrives, not when it answers.
          const storageUsed = used;
          const hold = holdNext;
          holdNext = null;
          if (hold) await hold;
          return {
            enabled: true,
            plan: "free",
            paid_through_at: null,
            storage_used: storageUsed,
            storage_limit: 100 * MB,
            bridges_used: 0,
            bridge_limit: 1,
            payments: [],
          };
        },
      },
    },
  };
});

const { transport } = await import("@/lib/transport");
const { refreshBillingSummary, resetBillingSummary, useBillingSummary } = await import(
  "@/lib/billing/use-billing-summary"
);
const { finishedImport, resetImportRunForTest, startImport } = await import(
  "@/lib/notes/import-run"
);
const { buildImportPlan } = await import("@/lib/notes/markdown-import");
const { Sidebar } = await import("@/components/chrome/Sidebar");
const { ReviewingPanel } = await import("@/components/reviewing/ReviewingPanel");
const { ReviewEditorPanel } = await import("@/components/reviewing/ReviewEditorPanel");
const { NoteProposals } = await import("@/components/notes/NoteProposals");

/** A bare reader of the summary, standing in for the explorer footer. */
function Meter(props: { id?: string }): JSX.Element {
  const summary = useBillingSummary();
  return <span data-testid={props.id ?? "meter"}>{summary()?.storage_used ?? "none"}</span>;
}

const meterReads = (value: number, id = "meter") =>
  waitFor(() => expect(screen.getByTestId(id).textContent).toBe(String(value)));

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { value: state, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(async () => {
  used = 0;
  calls = 0;
  holdNext = null;
  resetBillingSummary();
  sessionStore.signOut();
  lockForTest();
  _resetMockBusForTests();
  _resetNotesStoreForTests();
  _resetFolderSettingsStoreForTests();
  resetImportRunForTest();
  seed();
  await unlockForTest();
});

afterEach(() => {
  releaseHeld();
  releaseHeld = () => {};
  resetBillingSummary();
  resetImportRunForTest();
  sessionStore.signOut();
  lockForTest();
  _resetMockBusForTests();
  _resetNotesStoreForTests();
  vi.restoreAllMocks();
});

describe("the account summary", () => {
  it("shows the new usage after a refresh", async () => {
    render(() => <Meter />);
    await meterReads(0);
    used = 3 * MB;
    refreshBillingSummary();
    await meterReads(3 * MB);
  });

  it("asks once per refresh, however many readers are mounted", async () => {
    render(() => (
      <>
        <Meter id="a" />
        <Meter id="b" />
        <Meter id="c" />
      </>
    ));
    await meterReads(0, "c");
    calls = 0;
    used = 1 * MB;
    // Two writes ending together are one refresh.
    refreshBillingSummary();
    refreshBillingSummary();
    await meterReads(1 * MB, "a");
    await meterReads(1 * MB, "b");
    await meterReads(1 * MB, "c");
    expect(calls).toBe(1);
  });

  it("does not hand the next account a request the last one left in flight", async () => {
    holdNext = new Promise<void>((r) => {
      releaseHeld = r;
    });
    used = 7 * MB;
    const first = render(() => <Meter />);
    await waitFor(() => expect(calls).toBe(1));
    // Signed out while that request is still out; the next account starts at 0.
    first.unmount();
    endSession();
    used = 0;
    render(() => <Meter />);
    await waitFor(() => expect(calls).toBe(2));
    releaseHeld();
    await meterReads(0);
  });

  it("asks once when the tab comes back into view, however many readers are mounted", async () => {
    render(() => (
      <>
        <Meter id="a" />
        <Meter id="b" />
      </>
    ));
    await meterReads(0, "b");
    calls = 0;
    used = 2 * MB;
    setVisibility("hidden");
    setVisibility("visible");
    await meterReads(2 * MB, "a");
    await meterReads(2 * MB, "b");
    expect(calls).toBe(1);
  });
});

describe("writes that change usage refresh the meter", () => {
  it("a finished import", async () => {
    render(() => <Meter />);
    await meterReads(0);
    used = 4 * MB;
    void startImport({
      plan: buildImportPlan(
        Array.from({ length: 3 }, (_, i) => ({ path: `n${i}.md`, text: `Body ${i}` })),
      ),
      sourceName: "vault",
      manifest: null,
      hidden: 0,
    });
    await waitFor(() => expect(finishedImport()).not.toBeNull());
    await meterReads(4 * MB);
  });

  it("not an import the vault locked under", async () => {
    render(() => <Meter />);
    await meterReads(0);
    calls = 0;
    const real = transport.notes.createNote.bind(transport.notes);
    const create = vi.spyOn(transport.notes, "createNote").mockImplementation(async (input) => {
      await new Promise((r) => setTimeout(r, 20));
      return real(input);
    });
    const run = startImport({
      plan: buildImportPlan(
        Array.from({ length: 20 }, (_, i) => ({ path: `n${i}.md`, text: `Body ${i}` })),
      ),
      sourceName: "vault",
      manifest: null,
      hidden: 0,
    });
    await waitFor(() => expect(create.mock.calls.length).toBeGreaterThanOrEqual(2));
    endSession({ keepImport: true });
    await run;
    expect(finishedImport()?.locked).toBe(true);
    // Let a queued refresh, if any, reach the meter.
    await new Promise((r) => setTimeout(r, 20));
    // Unlocking remounts the meter, which asks then; nothing is asked behind the lock.
    expect(calls).toBe(0);
  });

  it("an accept from the queue, and its undo", async () => {
    render(() => (
      <>
        <Meter />
        <ReviewingPanel />
      </>
    ));
    await meterReads(0);
    const card = await waitFor(
      () => screen.getByText(/Proposed addition: latency simulator/).closest("li") as HTMLElement,
      { timeout: 5000 },
    );
    used = 1 * MB;
    fireEvent.click(within(card).getByRole("button", { name: /^Accept$/ }));
    await meterReads(1 * MB);

    used = 0;
    const toast = await screen.findByTestId("toast");
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await meterReads(0);
  });

  it("an accept from the review editor", async () => {
    function PanelAtParam(): JSX.Element {
      const params = useParams<{ id: string }>();
      return <ReviewEditorPanel proposalId={params.id} />;
    }
    const history = createMemoryHistory();
    history.set({ value: "/reviewing/edit/prop-002" });
    render(() => (
      <>
        <Meter />
        <MemoryRouter history={history}>
          <Route path="/reviewing" component={() => <div data-testid="queue-sentinel" />} />
          <Route path="/reviewing/edit/:id" component={PanelAtParam} />
        </MemoryRouter>
      </>
    ));
    await meterReads(0);
    await waitFor(() => expect(screen.getByTestId("review-editor-surface")).toBeInTheDocument(), {
      timeout: 5000,
    });
    used = 2 * MB;
    fireEvent.click(screen.getByRole("button", { name: /^Accept$/ }));
    await waitFor(() => expect(screen.getByTestId("queue-sentinel")).toBeInTheDocument());
    await meterReads(2 * MB);
  });

  it("an accept on the note, and its undo", async () => {
    render(() => (
      <>
        <Meter />
        <MemoryRouter>
          <Route
            path="*"
            component={() => (
              <NoteProposals
                noteId="note-002"
                body="The original text."
                snapshotId="head"
                canAccept={true}
                onNoteChanged={() => {}}
              />
            )}
          />
        </MemoryRouter>
      </>
    ));
    await meterReads(0);
    used = 1 * MB;
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    await meterReads(1 * MB);

    used = 0;
    fireEvent.click(await screen.findByRole("button", { name: /Undo/ }));
    await meterReads(0);
  });

  // Deleting for good arms on the first click and runs on the second.
  describe("emptying the trash, in the explorer's own footer", () => {
    function renderSidebar() {
      applyExpandedFolders(new Set(["captures", "decisions", "projects"]));
      const history = createMemoryHistory();
      history.set({ value: "/welcome" });
      render(() => (
        <MemoryRouter history={history}>
          <Route path="*" component={() => <Sidebar />} />
        </MemoryRouter>
      ));
    }
    const footerReads = (figure: string) =>
      waitFor(() =>
        expect(screen.getByTestId("storage-readout").getAttribute("aria-label")).toMatch(
          new RegExp(`^${figure} of 100 MB used`),
        ),
      );

    async function trashOneNote() {
      used = 5 * MB;
      await transport.notes.delete("note-003");
      refetchNotes();
      refreshBillingSummary();
      await footerReads("5 MB");
      // Open the trash bin.
      fireEvent.click(screen.getByRole("button", { name: /^Trash/ }));
    }

    it("all of it", async () => {
      renderSidebar();
      await footerReads("0 B");
      await trashOneNote();
      used = 1 * MB;
      fireEvent.click(await screen.findByRole("button", { name: "Empty trash" }));
      fireEvent.click(await screen.findByRole("button", { name: "Click again to empty trash" }));
      await footerReads("1 MB");
    });

    it("one folder in it", async () => {
      used = 5 * MB;
      await transport.folders.dirs.delete("captures");
      renderSidebar();
      await footerReads("5 MB");
      fireEvent.click(screen.getByRole("button", { name: /^Trash/ }));
      used = 1 * MB;
      fireEvent.click(await screen.findByRole("button", { name: "Delete captures permanently" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Click again to delete captures permanently" }),
      );
      await footerReads("1 MB");
    });

    it("one note in it", async () => {
      renderSidebar();
      await footerReads("0 B");
      await trashOneNote();
      used = 1 * MB;
      fireEvent.click(await screen.findByRole("button", { name: /^Delete .* permanently$/ }));
      fireEvent.click(await screen.findByRole("button", { name: /^Click again to delete / }));
      await footerReads("1 MB");
    });
  });
});
