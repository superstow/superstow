/**
 * Whether Superstow's source is published yet. Until it is, the site offers no
 * link to it, makes no open-source or self-hosting claim, and says the code
 * will be published under the AGPL at public launch. Flip with the first
 * public release of the repository.
 *
 * Its own module, with no `import.meta.env`, so the build guard
 * (`build/site-settings.ts`) can read it under Node too.
 */
export const SOURCE_PUBLIC = false;
