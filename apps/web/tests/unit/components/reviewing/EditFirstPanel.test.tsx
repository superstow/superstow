/**
 * Integration test for the inline edit-first surface. Exercises both
 * the new-note variant (path input + body editor) and the edit variant
 * (target-note fetch + diff above editor).
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditFirstPanel } from "@/components/reviewing/EditFirstPanel";
import { install } from "@/lib/api/mock/install";
import { SEED_KDF_PARAMS, SEED_PASSPHRASE } from "@/lib/api/mock/seed";
import type { Proposal } from "@/lib/api/types";
import { clearContentKey, deriveContentKey, setContentKey } from "@/lib/crypto";
import { clearBearer } from "@/lib/session";

function makeProposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    proposal_id: "prop-test-001",
    target_note_id: null,
    pairing_id: "pair-001",
    body_ciphertext: "ignored-by-this-component",
    nonce: "",
    associated_data: "",
    status: "pending",
    created_at: new Date().toISOString(),
    resolved_at: null,
    resolution_reason_ciphertext: null,
    ...overrides,
  };
}

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  clearBearer();
  clearContentKey();
  await install();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearBearer();
  clearContentKey();
});

describe("EditFirstPanel — new-note proposal", () => {
  it("renders the destination-path input and a body textarea", () => {
    render(() => (
      <EditFirstPanel
        proposal={makeProposal({ target_note_id: null })}
        proposedBody="Initial body"
        onAcceptWithEdits={() => {}}
        onCancel={() => {}}
      />
    ));
    expect(screen.getByTestId("edit-first-path")).toBeInTheDocument();
    expect((screen.getByTestId("edit-first-body") as HTMLTextAreaElement).value).toContain(
      "Initial body",
    );
  });

  it("emits onAcceptWithEdits with the edited body and trimmed path", () => {
    const onAcceptWithEdits = vi.fn();
    render(() => (
      <EditFirstPanel
        proposal={makeProposal({ target_note_id: null })}
        proposedBody="Original"
        initialPath="inbox/draft"
        onAcceptWithEdits={onAcceptWithEdits}
        onCancel={() => {}}
      />
    ));
    const body = screen.getByTestId("edit-first-body") as HTMLTextAreaElement;
    fireEvent.input(body, { target: { value: "My edits" } });
    fireEvent.click(screen.getByRole("button", { name: /Accept with my edits/ }));
    expect(onAcceptWithEdits).toHaveBeenCalledWith({ body: "My edits", path: "inbox/draft" });
  });

  it("passes path=null when the path input is left empty", () => {
    const onAcceptWithEdits = vi.fn();
    render(() => (
      <EditFirstPanel
        proposal={makeProposal({ target_note_id: null })}
        proposedBody="x"
        onAcceptWithEdits={onAcceptWithEdits}
        onCancel={() => {}}
      />
    ));
    fireEvent.click(screen.getByRole("button", { name: /Accept with my edits/ }));
    expect(onAcceptWithEdits).toHaveBeenCalledWith({ body: "x", path: null });
  });
});

describe("EditFirstPanel — edit proposal", () => {
  it("does not render the destination-path input", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    render(() => (
      <EditFirstPanel
        proposal={makeProposal({ target_note_id: "note-002" })}
        proposedBody="Proposed text"
        onAcceptWithEdits={() => {}}
        onCancel={() => {}}
      />
    ));
    expect(screen.queryByTestId("edit-first-path")).not.toBeInTheDocument();
  });

  it("fetches the target note and renders a diff once the body decrypts", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    render(() => (
      <EditFirstPanel
        proposal={makeProposal({ target_note_id: "note-002" })}
        proposedBody="Mock-layer pattern body — proposed extension"
        onAcceptWithEdits={() => {}}
        onCancel={() => {}}
      />
    ));
    await waitFor(() => expect(screen.getByTestId("diff-view")).toBeInTheDocument(), {
      timeout: 5000,
    });
  });

  it("surfaces an error message when the diff cannot be loaded", async () => {
    // No content key set → decryption helper short-circuits with an
    // error inside the resource.
    render(() => (
      <EditFirstPanel
        proposal={makeProposal({ target_note_id: "note-002" })}
        proposedBody="anything"
        onAcceptWithEdits={() => {}}
        onCancel={() => {}}
      />
    ));
    await waitFor(() => expect(screen.getByTestId("edit-first-diff-error")).toBeInTheDocument(), {
      timeout: 3000,
    });
  });

  it("rejects a server-returned snapshot whose note_id doesn't match the requested id", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    const installedFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/v1/notes/note-002") && (init?.method ?? "GET") === "GET") {
        // Return a snapshot whose note_id is for a different note.
        return new Response(
          JSON.stringify({
            note_id: "note-evil",
            snapshot_id: "snap-evil",
            ciphertext: "AAAA",
            nonce: "",
            associated_data: "",
            op_count: 0,
            created_at: new Date().toISOString(),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return installedFetch(input, init);
    });

    render(() => (
      <EditFirstPanel
        proposal={makeProposal({ target_note_id: "note-002" })}
        proposedBody="x"
        onAcceptWithEdits={() => {}}
        onCancel={() => {}}
      />
    ));
    const err = await waitFor(() => screen.getByTestId("edit-first-diff-error"), {
      timeout: 5000,
    });
    expect(err).toHaveTextContent(/different note/);
  });

  it("the diff updates live as the user types in the body textarea", async () => {
    setContentKey(await deriveContentKey(SEED_PASSPHRASE, SEED_KDF_PARAMS));
    render(() => (
      <EditFirstPanel
        proposal={makeProposal({ target_note_id: "note-002" })}
        proposedBody="line-one"
        onAcceptWithEdits={() => {}}
        onCancel={() => {}}
      />
    ));
    await waitFor(() => expect(screen.getByTestId("diff-view")).toBeInTheDocument(), {
      timeout: 5000,
    });

    // Snapshot the diff before the edit — the seeded note-002 body is
    // "Mock-layer pattern body"; our after is "line-one"; expect the
    // proposed text in the added column.
    let diff = screen.getByTestId("diff-view");
    expect(diff).toHaveTextContent("line-one");
    expect(diff.textContent).not.toContain("after-edit");

    // Type and watch the diff reflect the new `after` value.
    const body = screen.getByTestId("edit-first-body") as HTMLTextAreaElement;
    fireEvent.input(body, { target: { value: "after-edit" } });

    diff = screen.getByTestId("diff-view");
    expect(diff.textContent).toContain("after-edit");
    expect(diff.textContent).not.toContain("line-one");
  });
});
