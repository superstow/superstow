import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  attachSchema,
  projectProposals,
  schemaForProposal,
} from "@/components/reviewing/proposal-data";
import type { Proposal } from "@/lib/api/types";
import type { SchemaResolver } from "@/lib/notes/frontmatter-validate";
import { buildRegistry } from "@/lib/notes/registry";
import { install, nowIso, store } from "../../../support/fake-engine";
import { lockForTest, unlockForTest } from "../../../support/unlock";

const registry = buildRegistry([]);
const resolver: SchemaResolver = { schemaFor: (t) => registry.types.get(t) ?? null };

// `projectProposals` resolves each body over IPC (transport.proposals.readBody),
// so the fake engine applies even in this pure-data suite: the command needs an
// unlocked vault and a store row for every proposal id under test ("p").
beforeEach(async () => {
  install();
  store.proposals.set("p", {
    proposal_id: "p",
    target_note_id: null,
    pairing_id: "pair",
    body: "",
    status: "pending",
    created_at: nowIso(),
    resolved_at: null,
    resolution_reason_ciphertext: null,
    auto_accepted: false,
  });
  await unlockForTest();
});

afterEach(() => {
  lockForTest();
});

function prop(over: Partial<Proposal>): Proposal {
  return {
    proposal_id: "p",
    target_note_id: null,
    pairing_id: "pair",
    body_ciphertext: "",
    nonce: "",
    associated_data: "",
    status: "pending",
    created_at: "2026-01-01T00:00:00Z",
    resolved_at: null,
    resolution_reason_ciphertext: null,
    ...over,
  };
}

describe("schemaForProposal", () => {
  it("flags a new-note proposal with an out-of-enum value as hard", () => {
    const s = schemaForProposal(
      prop({ type: "decision", frontmatter: { status: "maybe", date: "2026-01-01" } }),
      resolver,
    );
    expect(s?.schema_status).toBe("hard");
  });

  it("returns undefined for an edit (type lives on the target note)", () => {
    expect(schemaForProposal(prop({ target_note_id: "note-1" }), resolver)).toBeUndefined();
  });

  it("returns clean for a conformant new-note proposal", () => {
    const s = schemaForProposal(
      prop({ type: "capture", frontmatter: { date: "2026-01-01" } }),
      resolver,
    );
    expect(s?.schema_status).toBe("clean");
  });

  it("prefers the server verdict over a client recompute when present", () => {
    // The frontmatter looks clean, but the server said hard — trust the server.
    const s = schemaForProposal(
      prop({
        type: "capture",
        frontmatter: { date: "2026-01-01" },
        schema_status: "hard",
        issues: [{ key: "date", kind: "wrong_type", severity: "hard", message: "x" }],
      }),
      resolver,
    );
    expect(s?.schema_status).toBe("hard");
    expect(s?.issues).toHaveLength(1);
  });
});

describe("projectProposals schema attachment", () => {
  it("attaches schema when a resolver is supplied", async () => {
    const [item] = await projectProposals(
      [prop({ type: "decision", frontmatter: {} })],
      [],
      resolver,
    );
    expect(item?.schema?.schema_status).toBe("hard");
  });

  it("leaves schema undefined when no resolver is supplied", async () => {
    const [item] = await projectProposals([prop({ type: "decision", frontmatter: {} })], []);
    expect(item?.schema).toBeUndefined();
  });
});

describe("attachSchema", () => {
  it("refreshes schema on already-projected items", async () => {
    const items = await projectProposals(
      [prop({ type: "capture", frontmatter: { date: "2026-01-01" } })],
      [],
    );
    const [withSchema] = attachSchema(items, resolver);
    expect(withSchema?.schema?.schema_status).toBe("clean");
  });
});
