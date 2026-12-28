/**
 * Whether Superstow's source is published. While it is not, the site offers no
 * link to it, makes no open-source or self-hosting claim, and says the source
 * will be published under the AGPL soon.
 *
 * Its own module, with no `import.meta.env`, so the build
 * (`build/site-settings.ts`, `build/licences.ts`) can read it under Node too.
 */
export const SOURCE_PUBLIC = true;

/** Where the source is, unless a copy running changed code names its own. */
const DEFAULT_SOURCE_URL = "https://github.com/superstow/superstow";

/** The repository to offer: the `VITE_SOURCE_URL` setting, or ours if unset.
 *  Pages are linked under it, so a clone address loses its `.git`. */
export function sourceAddress(setting: string | undefined): string {
  return setting?.trim().replace(/(?:\.git)?\/*$/, "") || DEFAULT_SOURCE_URL;
}
