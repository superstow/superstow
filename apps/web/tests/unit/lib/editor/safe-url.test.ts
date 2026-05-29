import { describe, expect, it } from "vitest";
import { safeUrl } from "@/lib/editor/safe-url";

describe("safeUrl", () => {
  it("passes through safe absolute schemes", () => {
    expect(safeUrl("https://example.com/x")).toBe("https://example.com/x");
    expect(safeUrl("http://example.com")).toBe("http://example.com");
    expect(safeUrl("mailto:a@b.com")).toBe("mailto:a@b.com");
  });

  it("passes through scheme-less relative, query and anchor URLs", () => {
    expect(safeUrl("/notes/note-1")).toBe("/notes/note-1");
    expect(safeUrl("foo/bar")).toBe("foo/bar");
    expect(safeUrl("#section")).toBe("#section");
    expect(safeUrl("?q=1")).toBe("?q=1");
  });

  it("blocks dangerous schemes (case/space-insensitive)", () => {
    expect(safeUrl("javascript:alert(1)")).toBe("");
    expect(safeUrl("  JavaScript:alert(1)")).toBe("");
    expect(safeUrl("data:text/html,<script>")).toBe("");
    expect(safeUrl("vbscript:msgbox(1)")).toBe("");
    expect(safeUrl("file:///etc/passwd")).toBe("");
  });

  it("treats empty/nullish as empty", () => {
    expect(safeUrl(null)).toBe("");
    expect(safeUrl(undefined)).toBe("");
    expect(safeUrl("   ")).toBe("");
  });
});
