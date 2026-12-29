/**
 * The build settings a public, hosted Superstow must have before it ships. The
 * site's privacy, security and terms pages leave out whatever is not set, so
 * a self-hosted copy never repeats our details; but the hosted service must
 * say who runs it, where the data lives and how to reach us. A build with
 * `SUPERSTOW_PUBLIC_SITE=1` fails if any is missing, instead of shipping pages
 * that quietly omit them. See `src/lib/site/config.ts` for what each holds.
 */

import { loadEnv } from "vite";

export const REQUIRED_FOR_PUBLIC_SITE = [
  "VITE_OPERATOR_NAME",
  "VITE_OPERATOR_COUNTRY",
  "VITE_CONTACT",
  "VITE_SUPPORT_EMAIL",
  "VITE_HELLO_URL",
  "VITE_SECURITY_URL",
  "VITE_HOSTING",
  "VITE_EMAIL_HOSTING",
] as const;

const EMAIL = "[^\\s@:]+@[^\\s@]+\\.[^\\s@]+";
const LINK = {
  form: new RegExp(`^(?:mailto:${EMAIL}|https://\\S+)$`),
  rule: "must start with mailto: or https:",
};
/** Settings the pages build a link from, so the wrong form makes a dead one. */
const FORMS: Readonly<Record<string, { readonly form: RegExp; readonly rule: string }>> = {
  VITE_SUPPORT_EMAIL: { form: new RegExp(`^${EMAIL}$`), rule: "must be a bare email address" },
  VITE_HELLO_URL: LINK,
  VITE_SECURITY_URL: LINK,
};

/** Where the repository was before it moved to the organisation. A setting
 *  still naming it would send people looking for the source to the old
 *  address. */
const FORMER_SOURCE = /github\.com\/dparksy\//i;

/** What stops a public site's build, one line each; empty when nothing does,
 *  and for a build that is not the public site. Names settings, never their
 *  values. */
export function siteSettingProblems(env: Readonly<Record<string, string | undefined>>): string[] {
  if (env.SUPERSTOW_PUBLIC_SITE !== "1") return [];
  const problems = REQUIRED_FOR_PUBLIC_SITE.flatMap((name) => {
    const value = env[name]?.trim();
    if (!value) return [`${name} is missing`];
    const wanted = FORMS[name];
    return wanted && !wanted.form.test(value) ? [`${name} ${wanted.rule}`] : [];
  });
  if (FORMER_SOURCE.test(env.VITE_SOURCE_URL ?? "")) {
    problems.push("VITE_SOURCE_URL names the repository's old address; remove it");
  }
  return problems;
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
