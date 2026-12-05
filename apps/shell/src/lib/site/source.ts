/**
 * Whether Superstow's source is published yet. Until it is, the site offers no
 * link to it, makes no open-source or self-hosting claim, and says the code
 * will be published under the AGPL at public launch. Flip with the first
 * public release of the repository.
 *
 * Before flipping it: `SUPPORT_EMAIL`, `SECURITY_EMAIL` and the refunds page
 * are this service's own, so make them build settings (or hide them) for a
 * self-hosted copy, which must state its own. And set `VITE_HELLO_URL` on the
 * hosted build, or the about page drops its write-in line.
 *
 * Its own module, with no `import.meta.env`, so the build guard
 * (`build/site-settings.ts`) can read it under Node too.
 */
export const SOURCE_PUBLIC = false;
