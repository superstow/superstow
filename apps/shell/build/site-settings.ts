/**
 * The build settings a public, hosted Superstow must have before it ships. The
 * site's privacy, security and terms pages leave out whatever is not set, so
 * a self-hosted copy never repeats our details; but the hosted service must
 * say who runs it, where the data lives and how to reach us. A build with
 * `SUPERSTOW_PUBLIC_SITE=1` fails if any is missing, instead of shipping pages
 * that quietly omit them. See `src/lib/site/config.ts` for what each holds.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SOURCE_PUBLIC } from "../src/lib/site/source";

export const REQUIRED_FOR_PUBLIC_SITE = [
  "VITE_OPERATOR_NAME",
  "VITE_OPERATOR_COUNTRY",
  "VITE_CONTACT",
  "VITE_HOSTING",
] as const;

/** The source repository's address: required too once the source is public
 *  (the AGPL has the site offer it), and ignored by the pages before. */
export const SOURCE_SETTING = "VITE_SOURCE_URL";

/** The required settings that are missing or blank; empty for a build that
 *  is not the public site. */
export function missingSiteSettings(
  env: Readonly<Record<string, string | undefined>>,
  sourcePublic: boolean = SOURCE_PUBLIC,
): string[] {
  if (env.SUPERSTOW_PUBLIC_SITE !== "1") return [];
  const required: ReadonlyArray<string> = sourcePublic
    ? [...REQUIRED_FOR_PUBLIC_SITE, SOURCE_SETTING]
    : REQUIRED_FOR_PUBLIC_SITE;
  return required.filter((name) => !env[name]?.trim());
}

/** Vite's env files for a production build, lowest priority first. */
const ENV_FILES = [".env", ".env.local", ".env.production", ".env.production.local"];

/** `KEY=value` lines, ignoring blanks and comments, with surrounding quotes
 *  removed. Enough for the settings above; not a full dotenv parser. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match || line.trimStart().startsWith("#")) continue;
    const [, key, raw] = match as unknown as [string, string, string];
    out[key] = raw.replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

/** The settings a production build sees: Vite's env files in `dir`, with the
 *  process environment winning, as it does in Vite. The config loads before
 *  Vite reads those files, so the guard has to read them itself. */
export function productionEnv(
  dir: string,
  processEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  const fromFiles = ENV_FILES.map((name) => join(dir, name))
    .filter((path) => existsSync(path))
    .reduce<Record<string, string>>(
      (acc, path) => Object.assign(acc, parseEnvFile(readFileSync(path, "utf8"))),
      {},
    );
  return { ...fromFiles, ...processEnv };
}
