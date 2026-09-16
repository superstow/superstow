import { describe, expect, it } from "vitest";
import type { Frontmatter, NoteMetadata } from "@/lib/api/types";
import { buildRegistry, draftsFromSchema, serializeTypeDefinition } from "@/lib/notes/registry";
import { NOTE_TYPES, SYSTEM_SCHEMAS } from "@/lib/notes/schemas";

/** Minimal NoteMetadata factory for registry tests. */
function note(
  id: string,
  type: string,
  frontmatter: Frontmatter,
  updatedAt = "2026-06-01T00:00:00Z",
): NoteMetadata {
  return {
    note_id: id,
    type,
    path: null,
    frontmatter,
    structure: null,
    created_at: "2026-06-01T00:00:00Z",
    updated_at: updatedAt,
    deleted_at: null,
  };
}

/** A valid `note-type` definition note for `meeting`. */
function meetingNote(updatedAt?: string): NoteMetadata {
  return note(
    "n-meeting",
    "note-type",
    {
      type_id: "meeting",
      description: "Meeting notes.",
      fields: JSON.stringify([
        { name: "date", type: "date", required: true, default: "today" },
        { name: "attendees", type: "list[string]", required: true },
        { name: "project", type: "string", required: false },
        { name: "status", type: "enum", values: ["scheduled", "completed", "cancelled"] },
      ]),
    },
    updatedAt,
  );
}

describe("buildRegistry", () => {
  it("seeds the built-in user-facing types", () => {
    const { types } = buildRegistry([]);
    expect(types.has("capture")).toBe(true);
    expect(types.has("decision")).toBe(true);
    expect(types.has("reference")).toBe(true);
    expect(types.get("capture")?.builtin).toBe(true);
    // `project` was built in and is not any more: the concept it described was
    // deferred, so the type promised a scope nothing could attach to.
    expect(types.has("project")).toBe(false);
  });

  it("parses a valid user-defined type into the registry", () => {
    const { types, warnings } = buildRegistry([meetingNote()]);
    const meeting = types.get("meeting");
    expect(warnings).toHaveLength(0);
    expect(meeting).toBeDefined();
    expect(meeting?.description).toBe("Meeting notes.");
    const byKey = new Map(meeting?.fields.map((f) => [f.key, f]));
    expect(byKey.get("date")?.kind).toBe("date");
    expect(byKey.get("date")?.required).toBe(true);
    expect(byKey.get("date")?.default).toBe("today");
    // list[string] → tags control
    expect(byKey.get("attendees")?.kind).toBe("tags");
    // enum carries its values as options
    expect(byKey.get("status")?.kind).toBe("enum");
    expect(byKey.get("status")?.options).toEqual(["scheduled", "completed", "cancelled"]);
  });

  it("accepts `fields` as a real array (not just a JSON string)", () => {
    const n = note("n1", "note-type", {
      type_id: "task",
      // biome-ignore lint/suspicious/noExplicitAny: exercising the array branch
      fields: [{ name: "done", type: "boolean" }] as any,
    });
    const { types } = buildRegistry([n]);
    expect(types.get("task")?.fields[0]?.kind).toBe("boolean");
  });

  it("skips a type with a malformed fields array, naming the note, and continues", () => {
    const bad = note("n-bad", "note-type", {
      type_id: "broken",
      fields: JSON.stringify([{ name: "x", type: "notatype" }]),
    });
    const { types, warnings } = buildRegistry([bad, meetingNote()]);
    expect(types.has("broken")).toBe(false);
    expect(types.has("meeting")).toBe(true); // registry continues
    expect(warnings.some((w) => w.noteId === "n-bad")).toBe(true);
  });

  it("skips a type whose fields is not an array", () => {
    const bad = note("n-bad", "note-type", { type_id: "broken", fields: "not-json{" });
    const { types, warnings } = buildRegistry([bad]);
    expect(types.has("broken")).toBe(false);
    expect(warnings).toHaveLength(1);
  });

  it("skips a type missing a type_id", () => {
    const bad = note("n-bad", "note-type", { fields: JSON.stringify([]) });
    const { warnings } = buildRegistry([bad]);
    expect(warnings.some((w) => w.noteId === "n-bad")).toBe(true);
  });

  it("built-in wins over a colliding user-defined type_id (user one skipped, warned)", () => {
    const collide = note("n-collide", "note-type", {
      type_id: "decision",
      fields: JSON.stringify([{ name: "foo", type: "string" }]),
    });
    const { types, warnings } = buildRegistry([collide]);
    // The built-in decision schema, not the user's foo-only one.
    expect(types.get("decision")?.builtin).toBe(true);
    expect(types.get("decision")?.fields.some((f) => f.key === "foo")).toBe(false);
    expect(warnings.some((w) => w.noteId === "n-collide")).toBe(true);
  });

  it("most-recently-edited wins when two user-defined types share a type_id", () => {
    const older = note(
      "n-old",
      "note-type",
      { type_id: "meeting", fields: JSON.stringify([{ name: "a", type: "string" }]) },
      "2026-06-01T00:00:00Z",
    );
    const newer = note(
      "n-new",
      "note-type",
      { type_id: "meeting", fields: JSON.stringify([{ name: "b", type: "string" }]) },
      "2026-06-10T00:00:00Z",
    );
    const { types, warnings } = buildRegistry([older, newer]);
    const fields = types.get("meeting")?.fields.map((f) => f.key);
    expect(fields).toEqual(["b"]); // newer wins regardless of list order
    expect(warnings.some((w) => w.message.includes("most-recently-edited"))).toBe(true);

    // Order-independent: same outcome if the newer one is listed first.
    const reversed = buildRegistry([newer, older]);
    expect(reversed.types.get("meeting")?.fields.map((f) => f.key)).toEqual(["b"]);
  });

  it("ignores non-note-type notes", () => {
    const { types } = buildRegistry([note("n", "capture", { date: "2026-06-01" })]);
    // The user-facing built-ins plus the system types, which are resolvable so
    // their frontmatter validates but never appear in a type picker.
    expect(types.size).toBe(NOTE_TYPES.length + Object.keys(SYSTEM_SCHEMAS).length);
  });
});

describe("serializeTypeDefinition / draftsFromSchema round-trip", () => {
  it("serialises drafts to note-type frontmatter that parses back", () => {
    const fm = serializeTypeDefinition({
      typeId: "meeting",
      description: "Meeting notes.",
      fields: [
        { name: "date", kind: "date", required: true, default: "today" },
        { name: "attendees", kind: "tags", required: true },
        { name: "status", kind: "enum", required: false, values: ["scheduled", "done"] },
      ],
    });
    expect(fm.type).toBe("note-type");
    expect(fm.type_id).toBe("meeting");
    expect(typeof fm.fields).toBe("string"); // JSON string on the wire

    const { types } = buildRegistry([note("n", "note-type", fm)]);
    const schema = types.get("meeting");
    if (!schema) throw new Error("meeting type did not register");
    const drafts = draftsFromSchema(schema);
    expect(drafts.find((d) => d.name === "attendees")?.kind).toBe("tags");
    expect(drafts.find((d) => d.name === "status")?.values).toEqual(["scheduled", "done"]);
    expect(drafts.find((d) => d.name === "date")?.required).toBe(true);
  });
});
