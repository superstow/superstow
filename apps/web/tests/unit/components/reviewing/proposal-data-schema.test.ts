import { describe, expect, it } from "vitest";
import {
  attachSchema,
  projectProposals,
  schemaForProposal,
} from "@/components/reviewing/proposal-data";
import type { Proposal } from "@/lib/api/types";
import type { SchemaResolver } from "@/lib/notes/frontmatter-validate";
import { buildRegistry } from "@/lib/notes/registry";

const registry = buildRegistry([]);
const resolver: SchemaResolver = { schemaFor: (t) => registry.types.get(t) ?? null };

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
  const key = new Uint8Array(32);

  it("attaches schema when a resolver is supplied", () => {
    const [item] = projectProposals(
      [prop({ type: "decision", frontmatter: {} })],
      [],
      key,
      resolver,
    );
    expect(item?.schema?.schema_status).toBe("hard");
  });

  it("leaves schema undefined when no resolver is supplied", () => {
    const [item] = projectProposals([prop({ type: "decision", frontmatter: {} })], [], key);
    expect(item?.schema).toBeUndefined();
  });
});

describe("attachSchema", () => {
  it("refreshes schema on already-projected items", () => {
    const key = new Uint8Array(32);
    const items = projectProposals(
      [prop({ type: "capture", frontmatter: { date: "2026-01-01" } })],
      [],
      key,
    );
    const [withSchema] = attachSchema(items, resolver);
    expect(withSchema?.schema?.schema_status).toBe("clean");
  });
});
