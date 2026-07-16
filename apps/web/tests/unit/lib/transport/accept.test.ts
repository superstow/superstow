/**
 * Unit test for transport.proposals.accept: the edit path sends a single
 * replace_body op; the new-note path creates then accepts, and rolls the
 * created note back if the accept (or frontmatter write) fails so a failed
 * acceptance can't strand an orphan note. The transport owns the content key,
 * so callers pass only the item; the `api.notes`/`api.proposals` calls it makes
 * internally stay observable to these spies.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecryptedProposal } from "@/components/reviewing/proposal-data";
import { api } from "@/lib/api/client";
import { ApiErrorResponse } from "@/lib/api/errors";
import { install } from "@/lib/api/mock/install";
import { _resetMockBusForTests } from "@/lib/api/mock/ws";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { lockForTest, unlockForTest } from "../../../support/unlock";

const originalFetch = globalThis.fetch;

function makeKey(): Uint8Array {
  const k = new Uint8Array(32);
  k.fill(5);
  return k;
}

function newNoteItem(): DecryptedProposal {
  return {
    proposal: {
      proposal_id: "prop-new",
      target_note_id: null,
      pairing_id: "pair-1",
      body_ciphertext: "",
      nonce: "",
      associated_data: "",
      status: "pending",
      created_at: "2026-06-18T00:00:00Z",
      resolved_at: null,
      resolution_reason_ciphertext: null,
    } as DecryptedProposal["proposal"],
    badge: "new",
    pairingLabel: "Claude Code",
    body: "A brand new note body",
  };
}

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  sessionStore.signOut();
  lockForTest();
  _resetMockBusForTests();
  await install();
  unlockForTest(makeKey());
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sessionStore.signOut();
  lockForTest();
  _resetMockBusForTests();
  vi.restoreAllMocks();
});

describe("transport.proposals.accept — new note", () => {
  it("creates the note then accepts the proposal", async () => {
    const createSpy = vi.spyOn(api.notes, "create");
    // prop-new isn't in the mock seed; stub accept so this exercises the
    // create-then-accept ordering rather than the mock's proposal lookup.
    const acceptSpy = vi
      .spyOn(api.proposals, "accept")
      .mockResolvedValue(undefined as unknown as Awaited<ReturnType<typeof api.proposals.accept>>);
    const purgeSpy = vi.spyOn(api.notes, "purge");
    const updateSpy = vi.spyOn(api.notes, "updateMetadata");

    await transport.proposals.accept(newNoteItem());

    expect(createSpy).toHaveBeenCalledOnce();
    expect(acceptSpy).toHaveBeenCalledWith("prop-new", {});
    expect(purgeSpy).not.toHaveBeenCalled();
    // No frontmatter on the fixture → no extra metadata round-trip.
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it("creates with the proposed type and sets the proposed frontmatter", async () => {
    const createSpy = vi.spyOn(api.notes, "create");
    const updateSpy = vi
      .spyOn(api.notes, "updateMetadata")
      .mockResolvedValue(
        undefined as unknown as Awaited<ReturnType<typeof api.notes.updateMetadata>>,
      );
    vi.spyOn(api.proposals, "accept").mockResolvedValue(
      undefined as unknown as Awaited<ReturnType<typeof api.proposals.accept>>,
    );

    const item: DecryptedProposal = {
      ...newNoteItem(),
      proposal: {
        ...newNoteItem().proposal,
        type: "decision",
        frontmatter: { status: "proposed" },
      },
    };
    await transport.proposals.accept(item);

    expect(createSpy.mock.calls[0]?.[0].type).toBe("decision");
    const createdId = createSpy.mock.calls[0]?.[0].note_id;
    expect(updateSpy).toHaveBeenCalledWith(createdId, { frontmatter: { status: "proposed" } });
  });

  it("rolls back (purges) the created note if setting frontmatter fails", async () => {
    const createSpy = vi.spyOn(api.notes, "create");
    const purgeSpy = vi.spyOn(api.notes, "purge").mockResolvedValue(undefined);
    vi.spyOn(api.notes, "updateMetadata").mockRejectedValue(
      new ApiErrorResponse(400, { code: "invalid_input", message: "bad frontmatter" }),
    );
    const acceptSpy = vi.spyOn(api.proposals, "accept");

    const item: DecryptedProposal = {
      ...newNoteItem(),
      proposal: { ...newNoteItem().proposal, type: "decision", frontmatter: { status: "nope" } },
    };
    await expect(transport.proposals.accept(item)).rejects.toThrow();

    const createdId = createSpy.mock.calls[0]?.[0].note_id;
    expect(purgeSpy).toHaveBeenCalledWith(createdId);
    // The proposal is never accepted when frontmatter couldn't be applied.
    expect(acceptSpy).not.toHaveBeenCalled();
  });

  it("rolls back (purges) the created note if the accept fails", async () => {
    const createSpy = vi.spyOn(api.notes, "create");
    const purgeSpy = vi.spyOn(api.notes, "purge").mockResolvedValue(undefined);
    vi.spyOn(api.proposals, "accept").mockRejectedValueOnce(
      new ApiErrorResponse(500, { code: "server_error", message: "boom" }),
    );

    await expect(transport.proposals.accept(newNoteItem())).rejects.toThrow();

    // The note we created is the one we roll back.
    const createdId = createSpy.mock.calls[0]?.[0].note_id;
    expect(createdId).toMatch(/^note_/);
    expect(purgeSpy).toHaveBeenCalledWith(createdId);
  });
});

describe("transport.proposals.accept — edit", () => {
  it("accepts with a single replace_body op and never creates or purges", async () => {
    const createSpy = vi.spyOn(api.notes, "create");
    const purgeSpy = vi.spyOn(api.notes, "purge");
    const acceptSpy = vi
      .spyOn(api.proposals, "accept")
      .mockResolvedValue(undefined as unknown as Awaited<ReturnType<typeof api.proposals.accept>>);

    const item: DecryptedProposal = {
      ...newNoteItem(),
      proposal: { ...newNoteItem().proposal, proposal_id: "prop-edit", target_note_id: "note-1" },
      badge: "edit",
    };
    await transport.proposals.accept(item);

    expect(createSpy).not.toHaveBeenCalled();
    expect(purgeSpy).not.toHaveBeenCalled();
    const body = acceptSpy.mock.calls[0]?.[1] as { edited_ops?: Array<{ kind: string }> };
    expect(body.edited_ops?.[0]?.kind).toBe("replace_body");
  });
});
