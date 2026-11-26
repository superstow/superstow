/**
 * The import result's failure list, summarised. A real vault failing against an
 * unreachable server is a thousand or more identical failures, so the card
 * leads with one line per cause rather than one row per note.
 */
import { describe, expect, it } from "vitest";
import {
  failureListText,
  failureReason,
  formatCount,
  groupFailures,
} from "@/lib/notes/markdown-import-failures";

describe("failureReason", () => {
  it("names every browser's network failure the same way", () => {
    for (const message of [
      "Failed to fetch",
      "NetworkError when attempting to fetch resource.",
      "Load failed",
      "Network request failed",
    ]) {
      expect(failureReason(message)).toBe("could not reach the server");
    }
  });

  it("drops the request path from a timeout", () => {
    expect(failureReason("The server took too long to answer (/notes).")).toBe(
      "the server took too long to answer",
    );
  });

  it("names a refused upload size, and keeps other status codes", () => {
    expect(failureReason("HTTP 413")).toBe("too large to upload");
    expect(failureReason("HTTP 502")).toBe("the server answered 502");
  });

  it("strips per-note specifics from any other message", () => {
    expect(failureReason("Note 3f2a9c1e-8b7d-4e6f-a1b2-c3d4e5f60718 is over quota.")).toBe(
      "note is over quota",
    );
    expect(failureReason('Field "project" is invalid (got 3 values)')).toBe("field is invalid");
    expect(failureReason("  ")).toBe("unknown error");
  });

  it("keeps an apostrophe inside a word", () => {
    expect(failureReason("Can't save 'a.md', it's locked")).toBe("can't save, it's locked");
  });

  it("keeps a leading acronym as written", () => {
    expect(failureReason("JSON could not be parsed")).toBe("JSON could not be parsed");
  });

  it("groups a link failure apart from a note failure, by the same cause", () => {
    expect(failureReason("links not set: Failed to fetch")).toBe(
      "links not set (could not reach the server)",
    );
  });
});

describe("groupFailures", () => {
  it("counts each cause once, the largest first", () => {
    const failures = [
      { path: "a.md", message: "HTTP 413" },
      ...Array.from({ length: 3 }, (_, i) => ({ path: `n${i}.md`, message: "Failed to fetch" })),
      { path: "b.md", message: "Load failed" },
      { path: "c.md", message: "links not set: Load failed" },
    ];
    expect(groupFailures(failures)).toEqual([
      { reason: "could not reach the server", count: 4 },
      { reason: "too large to upload", count: 1 },
      { reason: "links not set (could not reach the server)", count: 1 },
    ]);
  });

  it("is empty for no failures", () => {
    expect(groupFailures([])).toEqual([]);
  });
});

describe("failureListText", () => {
  it("is one line per note, path then the message as it was", () => {
    expect(
      failureListText([
        { path: "vault/a.md", message: "Failed to fetch" },
        { path: "vault/b.md", message: "links not set: HTTP 500" },
      ]),
    ).toBe("vault/a.md: Failed to fetch\nvault/b.md: links not set: HTTP 500");
  });
});

describe("formatCount", () => {
  it("groups thousands", () => {
    expect(formatCount(1708)).toBe("1,708");
    expect(formatCount(7)).toBe("7");
  });
});
