/**
 * The build settings a public, hosted Remstow must have before it ships. The
 * site's privacy, security and terms pages leave out whatever is not set, so
 * a self-hosted copy never repeats our details; but the hosted service must
 * say who runs it, where the data lives and how to reach us. A build with
 * `REMSTOW_PUBLIC_SITE=1` fails if any is missing, instead of shipping pages
 * that quietly omit them. See `src/lib/site/config.ts` for what each holds.
 */

export const REQUIRED_FOR_PUBLIC_SITE = [
  "VITE_OPERATOR_NAME",
  "VITE_OPERATOR_COUNTRY",
  "VITE_CONTACT",
  "VITE_HOSTING",
  "VITE_SOURCE_URL",
] as const;

/** The required settings that are missing or blank; empty for a build that
 *  is not the public site. */
export function missingSiteSettings(env: Readonly<Record<string, string | undefined>>): string[] {
  if (env.REMSTOW_PUBLIC_SITE !== "1") return [];
  return REQUIRED_FOR_PUBLIC_SITE.filter((name) => !env[name]?.trim());
}
