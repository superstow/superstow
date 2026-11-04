/**
 * The app's Solid plugin runs every `.ts` module through a TSX parser, and the unit
 * suite does not, so what builds nowhere can still pass every test: a generic arrow
 * like `<T>(x: T) => x` reads there as a JSX tag. Each module is checked the way the
 * plugin reads it.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

function modules(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return modules(path);
    return name.endsWith(".ts") && !name.endsWith(".d.ts") ? [path] : [];
  });
}

describe("the app's modules", () => {
  it("all parse as TSX", () => {
    const refused = modules("src").flatMap((path) => {
      const { diagnostics = [] } = ts.transpileModule(readFileSync(path, "utf8"), {
        fileName: `${path}x`,
        reportDiagnostics: true,
        compilerOptions: { target: ts.ScriptTarget.ESNext, jsx: ts.JsxEmit.Preserve },
      });
      return diagnostics.length > 0 ? [path] : [];
    });
    expect(refused).toEqual([]);
  });
});
