import type { Frontmatter, FrontmatterValue } from "@/lib/api/types";

/**
 * Builds the `.md` export artefact for a composer: the assembled prompt
 * with a YAML frontmatter block carrying the composer's own frontmatter
 * plus a `generated_at` stamp. The exported file is for CLI tooling
 * (`cat prompt.md | llm`), non-clipboard transport, and archiving the
 * exact prompt that was run.
 */
export function buildExportMarkdown(
  prompt: string,
  frontmatter: Frontmatter,
  generatedAt: string,
): string {
  const yaml = toYamlFrontmatter({ ...frontmatter, generated_at: generatedAt });
  return `---\n${yaml}\n---\n\n${prompt}\n`;
}

/**
 * Filename for the download: `<sanitised-name>-<YYYY-MM-DD-HHMM>.md`.
 * The name is reduced to a filesystem-safe slug; an empty result falls
 * back to "composer" so the download always has a usable name.
 */
export function buildExportFilename(name: string, now: Date): string {
  return `${sanitiseFilename(name)}-${formatStamp(now)}.md`;
}

function sanitiseFilename(name: string): string {
  const slug = name
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[.-]+/, "") // strip leading dots too, so we never emit a dotfile
    .replace(/-+$/, "");
  return slug.length > 0 ? slug : "composer";
}

function formatStamp(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function toYamlFrontmatter(fm: Frontmatter): string {
  return Object.entries(fm)
    .map(([key, value]) => `${key}: ${toYamlValue(value)}`)
    .join("\n");
}

function toYamlValue(value: FrontmatterValue): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return quoteYaml(value);
  // Remaining union member: ReadonlyArray<string> (the tags list).
  return `[${value.map(quoteYaml).join(", ")}]`;
}

// Always double-quote strings — the safest YAML emission for arbitrary
// content (paths, model names, tags). Escapes backslash and quote so the
// value can't break out of the quoted scalar.
function quoteYaml(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
