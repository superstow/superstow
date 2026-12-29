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
 * - `VITE_SUPPORT_EMAIL`: where support questions and refund requests go, as a
 *   bare email address.
 * - `VITE_SOURCE_URL`: the repository of the source this copy runs; defaults to
 *   Superstow's own. A copy running changed code must set it (the AGPL has it
 *   offer its users that source). Ignored while `SOURCE_PUBLIC` is false.
 * - `VITE_SECURITY_URL`: where to report a vulnerability privately (a `mailto:`
 *   or an `https:` address), offered beside the repository's advisory form;
 *   defaults to `SECURITY_EMAIL` while the source is private.
 * - `VITE_HOSTING`: every provider that handles the service's traffic or data
 *   (servers and backups), and where, e.g. "Example Hosting GmbH (servers,
 *   Germany) and Example Storage, Inc. (backups, EU)".
 * - `VITE_EMAIL_HOSTING`: who hosts the mailbox the addresses above go to, and
 *   where, e.g. "Example Mail AG (Switzerland)".
 * - `VITE_OFFLINE_BACKUP_COUNTRY`: the country where the operator keeps an
 *   encrypted copy of the backups on a drive of their own, if they do. Each
 *   copy must be deleted within 30 days, as the privacy page then says.
 * - `VITE_MAINTAINER_NAME`: the person who builds Superstow, for the about page.
 * - `VITE_MAINTAINER_URL`: where to find out more about them.
 * - `VITE_HELLO_URL`: where a note for the person who builds Superstow goes
 *   (the about page's "write in"); defaults to `HELLO_EMAIL` while the source
 *   is private, and to nothing after, so a self-hosted copy never shows ours.
 */

import { SOURCE_PUBLIC, sourceAddress } from "./source";

const env = import.meta.env;
const opt = (v: string | undefined): string | null => (v?.trim() ? v.trim() : null);

/** Where security reports go while there is no public advisory form. */
const SECURITY_EMAIL = "security@superstow.com";
/** Where notes for the person who builds Superstow go while the source is private. */
const HELLO_EMAIL = "hello@superstow.com";

/** The licence, as the site states it: published, or not yet. */
export const LICENCE_LINE = SOURCE_PUBLIC
  ? "Open source, AGPL"
  : "The source will be published under the AGPL soon";

// Not even read while the source is private, so no page can link to it.
const sourceUrl = SOURCE_PUBLIC ? sourceAddress(env.VITE_SOURCE_URL) : null;

const isGitHub = (url: string | null): url is string =>
  url?.startsWith("https://github.com/") ?? false;

export const SITE = {
  name: "Superstow",
  operator: opt(env.VITE_OPERATOR_NAME) ?? "the operator of this instance",
  country: opt(env.VITE_OPERATOR_COUNTRY),
  contactUrl: opt(env.VITE_CONTACT),
  supportEmail: opt(env.VITE_SUPPORT_EMAIL),
  sourceUrl,
  securityUrl: opt(env.VITE_SECURITY_URL) ?? (SOURCE_PUBLIC ? null : `mailto:${SECURITY_EMAIL}`),
  /** The repository's private report form, which needs a GitHub account. */
  advisoryUrl: isGitHub(sourceUrl) ? `${sourceUrl}/security/advisories/new` : null,
  hosting: opt(env.VITE_HOSTING),
  emailHosting: opt(env.VITE_EMAIL_HOSTING),
  offlineBackupCountry: opt(env.VITE_OFFLINE_BACKUP_COUNTRY),
  maintainer: opt(env.VITE_MAINTAINER_NAME),
  maintainerUrl: opt(env.VITE_MAINTAINER_URL),
  helloUrl: opt(env.VITE_HELLO_URL) ?? (SOURCE_PUBLIC ? null : `mailto:${HELLO_EMAIL}`),
} as const;

/**
 * A file, or the whole tree, in the source at `ref` (a commit or branch). Null
 * while the source is private. Only GitHub's addresses are known here, so a
 * repository kept elsewhere is linked as a whole.
 */
export function sourceAt(ref: string, file?: string): string | null {
  const url = SITE.sourceUrl;
  if (!isGitHub(url)) return url;
  return file ? `${url}/blob/${ref}/${file}` : `${url}/tree/${ref}`;
}
