/**
 * The sealed metadata record's codec: the import marker it carries, and that
 * records with and without it are read by this app and by an older one.
 */

import { describe, expect, it } from "vitest";
import {
  checkMeta,
  decodeMeta,
  encodeMeta,
  MetaError,
  type NoteMeta,
} from "@/lib/notes/sealed-meta";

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

describe("sealed note metadata: a path with a C1 control", () => {
  const meta = (path: string): NoteMeta => ({ path, frontmatter: {}, structure: null });

  it("is refused for a note that does not have one yet", () => {
    expect(() => checkMeta(meta("work/a\u0085"))).toThrow(MetaError);
    expect(() => checkMeta(meta("work/a\u0085"), "work/a")).toThrow(MetaError);
  });

  it("is kept by a note that already has one, through a re-seal or a folder move", () => {
    expect(decodeMeta(encodeMeta(meta("work/a\u0085"), "work/a\u0085")).path).toBe("work/a\u0085");
    expect(() => checkMeta(meta("team/a\u0085"), "work/a\u0085")).not.toThrow();
  });

  it("does not let other control characters through for such a note", () => {
    expect(() => checkMeta(meta("work/a\u0085\u0001"), "work/a\u0085")).toThrow(MetaError);
  });
});
