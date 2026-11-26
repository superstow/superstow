/**
 * The sealed metadata record's codec: the import marker it carries, and that
 * records with and without it are read by this app and by an older one.
 */

import { describe, expect, it } from "vitest";
import { decodeMeta, encodeMeta, type NoteMeta } from "@/lib/notes/sealed-meta";

const encode = (record: Record<string, unknown>) =>
  new TextEncoder().encode(JSON.stringify(record));
const BASE = { v: 1, path: "a", frontmatter: {}, structure: null };

describe("sealed note metadata: the import marker", () => {
  it("keeps the marker through a seal and an open", () => {
    const meta: NoteMeta = { path: "a", frontmatter: {}, structure: null, imported: true };
    expect(decodeMeta(encodeMeta(meta)).imported).toBe(true);
  });

  it("writes nothing for a note that was not imported", () => {
    const plain = JSON.parse(
      new TextDecoder().decode(encodeMeta({ path: "a", frontmatter: {}, structure: null })),
    );
    expect(plain).not.toHaveProperty("imported");
  });

  it("reads a record written before the marker existed as not imported", () => {
    expect(decodeMeta(encode(BASE))).not.toHaveProperty("imported");
  });

  it("ignores a marker it does not understand rather than hiding the note", () => {
    // The bridge lists a note whatever this field holds, so refusing it here
    // would hand an agent a note the person cannot see.
    const meta = decodeMeta(encode({ ...BASE, imported: "yes" }));
    expect(meta.path).toBe("a");
    expect(meta).not.toHaveProperty("imported");
  });

  it("keeps the record format version, so older apps still open it", () => {
    const plain = JSON.parse(
      new TextDecoder().decode(
        encodeMeta({ path: "a", frontmatter: {}, structure: null, imported: true }),
      ),
    );
    expect(plain.v).toBe(1);
  });
});
