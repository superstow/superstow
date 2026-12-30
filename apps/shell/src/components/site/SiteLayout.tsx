import { A, useLocation } from "@solidjs/router";
import { createSignal, For, type JSX, onCleanup, onMount, Show } from "solid-js";
import { BrandLockup } from "@/components/primitives/BrandLockup";
import { LinkButton } from "@/components/primitives/Button";
import { iconButton } from "@/components/primitives/icon-button";
import { WORKSPACE_HOME } from "@/lib/routes";
import { LICENCE_LINE, SITE } from "@/lib/site/config";
import { vaultIsOpen } from "@/lib/transport/open-flag";
import { revealHash } from "@/lib/ui/reveal-hash";
import { SITE_CONTAINER, SITE_HEADER_ROW } from "./layout";
import { SIGNUP_HREF } from "./SignUp";
import { ThemeToggle } from "./ThemeToggle";

/** The public pages' navigation, in one list for the header and the menu. */
const NAV: ReadonlyArray<{ readonly href: string; readonly label: string }> = [
  { href: "/pricing", label: "Pricing" },
  { href: "/security", label: "Security" },
  { href: "/about", label: "About" },
];

/** Where "Contact" goes; left out when this copy gives nowhere. */
const CONTACT = SITE.supportEmail ? `mailto:${SITE.supportEmail}` : SITE.contactUrl;

const FOOTER: ReadonlyArray<{
  readonly href: string;
  readonly label: string;
  readonly external?: boolean;
}> = [
  { href: "/pricing", label: "Pricing" },
  { href: "/security", label: "Security" },
  { href: "/about", label: "About" },
  { href: "/privacy", label: "Privacy" },
  { href: "/terms", label: "Terms" },
  { href: "/refunds", label: "Refunds" },
  ...(CONTACT ? [{ href: CONTACT, label: "Contact", external: true }] : []),
  // A plain file the build writes (build/licences.ts), not a page of the app.
  { href: "/licenses.txt", label: "Licences", external: true },
  // Null until the source is public (see `SOURCE_PUBLIC`).
  ...(SITE.sourceUrl ? [{ href: SITE.sourceUrl, label: "Source", external: true }] : []),
];

const FOOTER_LINK = "no-underline py-3 md:py-0 text-fg-tertiary hover:text-fg";

/**
 * The frame every public page shares: a quiet header with the way in, and a
 * footer with the pages a careful reader looks for. Same tokens and
 * components as the app, so a design change lands in both.
 */
export function SiteLayout(props: { readonly children: JSX.Element }) {
  const [menuOpen, setMenuOpen] = createSignal(false);
  const location = useLocation();
  // Not the transport: it would load its crypto on every public page.
  const unlocked = vaultIsOpen;

  // The pages render in the browser, after it has already looked for the
  // address's #anchor and found nothing; look again once they are there.
  // A malformed hash names nothing, so the page renders without scrolling.
  onMount(() => onCleanup(revealHash(location.hash)));

  const Actions = () => (
    <Show
      when={!unlocked()}
      fallback={
        <LinkButton href={WORKSPACE_HOME} size="sm">
          Open your vault
        </LinkButton>
      }
    >
      <LinkButton href="/signin" variant="secondary" size="sm">
        Sign in
      </LinkButton>
      <LinkButton href={SIGNUP_HREF} size="sm">
        Sign up
      </LinkButton>
    </Show>
  );

  return (
    <div class="room-for-toasts min-h-screen flex flex-col bg-frame text-fg">
      <a
        href="#main"
        class="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-modal bg-frame px-3 py-2"
      >
        Skip to content
      </a>
      <header class="topbar-surface">
        <div class={`${SITE_HEADER_ROW} h-14 flex items-center justify-between gap-3 md:gap-6`}>
          <A href="/" class="no-underline text-fg shrink-0" aria-label="Superstow home">
            <BrandLockup />
          </A>
          <nav aria-label="Site" class="hidden md:flex items-center gap-6">
            <For each={NAV}>
              {(item) => (
                <A
                  href={item.href}
                  class="no-underline font-sans text-ui text-fg-secondary hover:text-fg"
                  aria-current={location.pathname === item.href ? "page" : undefined}
                >
                  {item.label}
                </A>
              )}
            </For>
          </nav>
          <div class="flex items-center gap-2">
            <ThemeToggle />
            <div class="hidden md:flex items-center gap-2">
              <Actions />
            </div>
            <button
              type="button"
              class={`md:hidden ${iconButton({ size: "md", active: menuOpen() })}`}
              aria-label={menuOpen() ? "Close menu" : "Open menu"}
              aria-expanded={menuOpen()}
              aria-controls="site-menu"
              onClick={() => setMenuOpen(!menuOpen())}
            >
              <span
                class={menuOpen() ? "i-iconoir-xmark icon-lg" : "i-iconoir-menu icon-lg"}
                aria-hidden="true"
              />
            </button>
          </div>
        </div>
        <Show when={menuOpen()}>
          <nav
            id="site-menu"
            aria-label="Site menu"
            class="md:hidden border-t border-hairline-2 px-5 py-4 flex flex-col gap-4"
          >
            <For each={NAV}>
              {(item) => (
                <A
                  href={item.href}
                  class="no-underline font-sans text-body text-fg"
                  aria-current={location.pathname === item.href ? "page" : undefined}
                  onClick={() => setMenuOpen(false)}
                >
                  {item.label}
                </A>
              )}
            </For>
            <div class="flex gap-2 pt-2">
              <Actions />
            </div>
          </nav>
        </Show>
      </header>

      <main id="main" class="flex-1">
        {props.children}
      </main>

      {/* One mono line: the licence, a hairline, the pages a careful reader
          looks for. On a phone the licence takes its own line and the links
          wrap under it, each tall enough to tap. */}
      <footer class="mt-24">
        <div
          class={`${SITE_CONTAINER} pt-8 pb-10 flex flex-wrap items-center gap-x-5 font-mono text-[11px] text-fg-tertiary`}
        >
          {/* The rule sits inline on a wide screen and above the line on a phone. */}
          <span class="md:hidden basis-full h-px mb-6 -mt-8 bg-hairline-2" aria-hidden="true" />
          <span class="basis-full md:basis-auto pb-1 md:pb-0">{LICENCE_LINE}</span>
          <span class="hidden md:block flex-1 h-px bg-hairline-2" aria-hidden="true" />
          <nav aria-label="Footer" class="flex flex-wrap gap-x-5">
            <For each={FOOTER}>
              {(item) =>
                item.external ? (
                  // `external` also keeps the router from opening it as a page.
                  <a href={item.href} rel="external noopener noreferrer" class={FOOTER_LINK}>
                    {item.label}
                  </a>
                ) : (
                  <A href={item.href} class={FOOTER_LINK}>
                    {item.label}
                  </A>
                )
              }
            </For>
          </nav>
        </div>
      </footer>
    </div>
  );
}
