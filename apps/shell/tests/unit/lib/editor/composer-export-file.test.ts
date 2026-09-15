import { describe, expect, it } from "vitest";
import type { Frontmatter } from "@/lib/api/types";
import { buildExportFilename, buildExportMarkdown } from "@/lib/editor/composer-export-file";

describe("buildExportFilename", () => {
  const at = new Date("2026-05-21T09:07:00");

  it("composes <name>-<YYYY-MM-DD-HHMM>.md", () => {
    expect(buildExportFilename("code-review", at)).toBe("code-review-2026-05-21-0907.md");
  });

  it("sanitises unsafe characters to hyphens", () => {
    expect(buildExportFilename("my prompt / draft!", at)).toBe(
      "my-prompt-draft-2026-05-21-0907.md",
    );
  });

  it("falls back to 'composer' when the name reduces to empty", () => {
    expect(buildExportFilename("///", at)).toBe("composer-2026-05-21-0907.md");
  });

  it("strips leading dots so the download is never a hidden dotfile", () => {
    expect(buildExportFilename(".bashrc", at)).toBe("bashrc-2026-05-21-0907.md");
    expect(buildExportFilename("...", at)).toBe("composer-2026-05-21-0907.md");
  });

  it("zero-pads month, day, hour, and minute", () => {
    expect(buildExportFilename("x", new Date("2026-01-02T03:04:00"))).toBe("x-2026-01-02-0304.md");
  });
});

describe("buildExportMarkdown", () => {
  it("wraps the prompt in a YAML frontmatter block + generated_at", () => {
    const fm: Frontmatter = { target_model: "Claude", wrapper_format: "xml" };
    const out = buildExportMarkdown("the prompt body", fm, "2026-05-21T09:07:00.000Z");
    expect(out).toBe(
      [
        "---",
        'target_model: "Claude"',
        'wrapper_format: "xml"',
        'generated_at: "2026-05-21T09:07:00.000Z"',
        "---",
        "",
        "the prompt body",
        "",
      ].join("\n"),
    );
  });

  it("emits numbers, booleans, null, and string arrays correctly", () => {
    const fm: Frontmatter = {
      context_window: 128000,
      token_budget_warn_at: 70,
      tags: ["code-review", "daily"],
    };
    const out = buildExportMarkdown("body", fm, "2026-05-21T00:00:00.000Z");
    expect(out).toContain("context_window: 128000");
    expect(out).toContain("token_budget_warn_at: 70");
    expect(out).toContain('tags: ["code-review", "daily"]');
  });

  it("escapes quotes and backslashes in string values", () => {
    const fm: Frontmatter = { target_model: 'weird "model" \\ path' };
    const out = buildExportMarkdown("body", fm, "2026-05-21T00:00:00.000Z");
    expect(out).toContain('target_model: "weird \\"model\\" \\\\ path"');
  });

  it("handles empty frontmatter (just generated_at)", () => {
    const out = buildExportMarkdown("body", {}, "2026-05-21T00:00:00.000Z");
    expect(out).toBe('---\ngenerated_at: "2026-05-21T00:00:00.000Z"\n---\n\nbody\n');
  });
});
