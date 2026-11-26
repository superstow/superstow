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
  summariseFailures,
} from "@/lib/notes/markdown-import-failures";

describe("failureReason", () => {
  it("names every browser's network failure the same way", () => {
    for (const message of [
      "Failed to fetch",
      "NetworkError when attempting to fetch resource.",
      "Load failed",
      "Network request failed",
      "Could not reach the server.",
    ]) {
      expect(failureReason(message)).toBe("could not reach the server");
    }
  });

  it("does not take a server message that mentions offline for a network failure", () => {
    expect(failureReason("Sync is offline for maintenance")).toBe(
      'with the error "Sync is offline for maintenance"',
    );
  });

  it("drops the request path from a timeout", () => {
    expect(failureReason("The server took too long to answer (/notes).")).toBe("timed out");
  });

  it("names a refused upload size, and keeps other status codes", () => {
    expect(failureReason("HTTP 413")).toBe("too large to upload");
    expect(failureReason("HTTP 502")).toBe("got error 502 from the server");
  });

  it("names both ways a locked vault is reported the same way", () => {
    expect(failureReason("vault is locked")).toBe("could not save while locked");
    expect(failureReason("the vault is locked")).toBe("could not save while locked");
  });

  it("quotes any other message, without its per-note specifics", () => {
    expect(failureReason("Note 3f2a9c1e-8b7d-4e6f-a1b2-c3d4e5f60718 is over quota.")).toBe(
      'with the error "Note is over quota"',
    );
    expect(failureReason('Field "project" is invalid (got 3 values)')).toBe(
      'with the error "Field is invalid"',
    );
    expect(failureReason("  ")).toBe("with an unknown error");
  });

  it("keeps an apostrophe inside a word", () => {
    expect(failureReason("Can't save 'a.md', it's locked")).toBe(
      `with the error "Can't save, it's locked"`,
    );
  });
});

describe("summariseFailures", () => {
  const failures = [
    { path: "a.md", message: "HTTP 413" },
    ...Array.from({ length: 3 }, (_, i) => ({ path: `n${i}.md`, message: "Failed to fetch" })),
    { path: "b.md", message: "Load failed" },
    { path: "c.md", message: "links not set: Load failed" },
  ];

  it("counts failed notes apart from notes imported without their links", () => {
    expect(summariseFailures(failures)).toEqual([
      {
        lead: "5 failed",
        groups: [
          { reason: "could not reach the server", count: 4 },
          { reason: "too large to upload", count: 1 },
        ],
      },
      {
        lead: "1 imported without links",
        groups: [{ reason: "could not reach the server", count: 1 }],
      },
    ]);
  });

  it("has no failed clause when only links were not set", () => {
    expect(summariseFailures([{ path: "c.md", message: "links not set: HTTP 500" }])).toEqual([
      {
        lead: "1 imported without links",
        groups: [{ reason: "got error 500 from the server", count: 1 }],
      },
    ]);
  });

  it("formats large counts", () => {
    const many = Array.from({ length: 1708 }, (_, i) => ({
      path: `n${i}.md`,
      message: "Failed to fetch",
    }));
    expect(summariseFailures(many)[0]?.lead).toBe("1,708 failed");
  });

  it("is empty for no failures", () => {
    expect(summariseFailures([])).toEqual([]);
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
