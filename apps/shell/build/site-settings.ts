/**
 * The build settings a public, hosted Superstow must have before it ships. The
 * site's privacy, security and terms pages leave out whatever is not set, so
 * a self-hosted copy never repeats our details; but the hosted service must
 * say who runs it, where the data lives and how to reach us. A build with
 * `SUPERSTOW_PUBLIC_SITE=1` fails if any is missing, instead of shipping pages
 * that quietly omit them. See `src/lib/site/config.ts` for what each holds.
 */

import { loadEnv } from "vite";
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

/** The settings a production build sees: Vite's env files in `dir` for the
 *  production mode, every key and not only the `VITE_` ones, with the process
 *  environment winning, as it does in Vite. The config loads before Vite
 *  reads those files, so the guard asks Vite to read them now. Vite lays
 *  the real `process.env` over the files whatever `processEnv` is passed;
 *  `processEnv` is then laid over that. */
export function productionEnv(
  dir: string,
  processEnv: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return { ...loadEnv("production", dir, ""), ...processEnv };
}
