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
 *   this server runs must be offered to its users). Ignored while
 *   `SOURCE_PUBLIC` is false.
 * - `VITE_SECURITY_URL`: where to report a vulnerability privately; defaults to
 *   the repository's advisory form once the source is public, and to
 *   `SECURITY_EMAIL` before.
 * - `VITE_HOSTING`: every provider that handles the service's traffic or data
 *   (servers and backups), and where, e.g. "Example Hosting GmbH (servers,
 *   Germany) and Example Storage, Inc. (backups, EU)".
 * - `VITE_OFFLINE_BACKUP_COUNTRY`: the country where the operator keeps an
 *   encrypted copy of the backups on a drive of their own, if they do. Each
 *   copy must be deleted within 30 days, as the privacy page then says.
 * - `VITE_MAINTAINER_NAME`: the person who builds Superstow, for the about page.
 * - `VITE_MAINTAINER_URL`: where to find out more about them.
 * - `VITE_HELLO_URL`: where a note for the person who builds Superstow goes
 *   (the about page's "write in"); defaults to `HELLO_EMAIL` while the source
 *   is private, and to nothing after, so a self-hosted copy never shows ours.
 */

import { SOURCE_PUBLIC } from "./source";

const env = import.meta.env;
const opt = (v: string | undefined): string | null => (v?.trim() ? v.trim() : null);

/** Where support questions and refund requests go. */
export const SUPPORT_EMAIL = "support@superstow.com";
/** Where security reports go while there is no public advisory form. */
export const SECURITY_EMAIL = "security@superstow.com";
/** Where notes for the person who builds Superstow go. */
export const HELLO_EMAIL = "hello@superstow.com";

/** The licence, as the site states it: published, or not yet. */
export const LICENCE_LINE = SOURCE_PUBLIC
  ? "Open source, AGPL"
  : "The source will be published under the AGPL soon";

// Not even read while the source is private, so no page can link to it.
const sourceUrl = SOURCE_PUBLIC ? opt(env.VITE_SOURCE_URL) : null;

export const SITE = {
  name: "Superstow",
  operator: opt(env.VITE_OPERATOR_NAME) ?? "the operator of this instance",
  country: opt(env.VITE_OPERATOR_COUNTRY),
  contactUrl: opt(env.VITE_CONTACT),
  sourceUrl,
  securityUrl:
    opt(env.VITE_SECURITY_URL) ??
    (SOURCE_PUBLIC
      ? sourceUrl
        ? `${sourceUrl}/security/advisories/new`
        : null
      : `mailto:${SECURITY_EMAIL}`),
  hosting: opt(env.VITE_HOSTING),
  offlineBackupCountry: opt(env.VITE_OFFLINE_BACKUP_COUNTRY),
  maintainer: opt(env.VITE_MAINTAINER_NAME),
  maintainerUrl: opt(env.VITE_MAINTAINER_URL),
  helloUrl: opt(env.VITE_HELLO_URL) ?? (SOURCE_PUBLIC ? null : `mailto:${HELLO_EMAIL}`),
} as const;
