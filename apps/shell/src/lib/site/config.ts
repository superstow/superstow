/**
 * Facts about who runs this instance, for the public pages. Set at build time
 * so a self-hosted copy states its own operator rather than ours, and so no
 * personal details live in the repository. Each is optional: a page leaves out
 * whatever is not set rather than state something untrue.
 *
 * - `VITE_OPERATOR_NAME`: the legal person or company running the service.
 * - `VITE_OPERATOR_COUNTRY`: where they are established (governs the terms).
 * - `VITE_CONTACT`: where privacy and other questions go (a `mailto:` or a
 *   web address). Data protection requests need one before launch.
 * - `VITE_SOURCE_URL`: the public source repository (AGPL: the source of what
 *   this server runs must be offered to its users).
 * - `VITE_SECURITY_URL`: where to report a vulnerability privately; defaults to
 *   the repository's advisory form when the source is set.
 * - `VITE_HOSTING`: every provider that handles the service's traffic or data
 *   (servers and backups), and where, e.g. "Example Hosting GmbH (servers,
 *   Germany) and Example Storage, Inc. (backups, EU)".
 * - `VITE_MAINTAINER_NAME`: the person who builds Superstow, for the about page.
 * - `VITE_MAINTAINER_URL`: where to find out more about them.
 */

const env = import.meta.env;
const opt = (v: string | undefined): string | null => (v?.trim() ? v.trim() : null);

const sourceUrl = opt(env.VITE_SOURCE_URL);

export const SITE = {
  name: "Superstow",
  operator: opt(env.VITE_OPERATOR_NAME) ?? "the operator of this instance",
  country: opt(env.VITE_OPERATOR_COUNTRY),
  contactUrl: opt(env.VITE_CONTACT),
  sourceUrl,
  securityUrl:
    opt(env.VITE_SECURITY_URL) ?? (sourceUrl ? `${sourceUrl}/security/advisories/new` : null),
  hosting: opt(env.VITE_HOSTING),
  maintainer: opt(env.VITE_MAINTAINER_NAME),
  maintainerUrl: opt(env.VITE_MAINTAINER_URL),
} as const;
