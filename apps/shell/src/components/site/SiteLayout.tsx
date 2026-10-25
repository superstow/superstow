import { A, useLocation } from "@solidjs/router";
import { createSignal, For, type JSX, Show } from "solid-js";
import { BrandLockup } from "@/components/primitives/BrandLockup";
import { LinkButton } from "@/components/primitives/Button";
import { iconButton } from "@/components/primitives/icon-button";
import { WORKSPACE_HOME } from "@/lib/routes";
import { SITE } from "@/lib/site/config";
import { transport } from "@/lib/transport";
import { SITE_CONTAINER } from "./layout";

/** The public pages' navigation, in one list for the header and the menu. */
const NAV: ReadonlyArray<{ readonly href: string; readonly label: string }> = [
  { href: "/#how", label: "How it works" },
  { href: "/pricing", label: "Pricing" },
  { href: "/security", label: "Security" },
];

const FOOTER: ReadonlyArray<{
  readonly href: string;
  readonly label: string;
  readonly external?: boolean;
}> = [
  { href: "/pricing", label: "Pricing" },
  { href: "/security", label: "Security" },
  { href: "/privacy", label: "Privacy" },
  { href: "/terms", label: "Terms" },
  ...(SITE.sourceUrl ? [{ href: SITE.sourceUrl, label: "Source", external: true }] : []),
];

/**
 * The frame every public page shares: a quiet header with the way in, and a
 * footer with the pages a careful reader looks for. Same tokens and
 * components as the app, so a design change lands in both.
 */
export function SiteLayout(props: { readonly children: JSX.Element }) {
  const [menuOpen, setMenuOpen] = createSignal(false);
  const location = useLocation();
  const unlocked = () => transport.isUnlocked();

  const Actions = () => (
    <Show
      when={!unlocked()}
      fallback={
        <LinkButton href={WORKSPACE_HOME} size="sm">
          Open your notes
        </LinkButton>
      }
    >
      <LinkButton href="/signin" variant="ghost" size="sm">
        Sign in
      </LinkButton>
      <LinkButton href="/signup" size="sm">
        Start free
      </LinkButton>
    </Show>
  );

  return (
    <div class="min-h-screen flex flex-col bg-page text-fg">
      <a
        href="#main"
        class="sr-only focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:z-modal bg-page px-3 py-2"
      >
        Skip to content
      </a>
      <header class="topbar-surface">
        <div class={`${SITE_CONTAINER} h-14 flex items-center justify-between gap-6`}>
          <A href="/" class="no-underline text-fg" aria-label="Remstow home">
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
          <div class="hidden md:flex items-center gap-2">
            <Actions />
          </div>
          <button
            type="button"
            class={`md:hidden ${iconButton({ size: "md", active: menuOpen() ? "true" : "false" })}`}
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

      <footer class="border-t border-hairline-2 mt-24">
        <div
          class={`${SITE_CONTAINER} py-10 flex flex-col md:flex-row gap-6 md:items-center md:justify-between`}
        >
          <div class="flex flex-col gap-2">
            <BrandLockup size="sm" />
            <span class="font-sans text-caption text-fg-tertiary">
              Open source under the AGPL. Run it yourself, or let us host it.
            </span>
          </div>
          <nav aria-label="Footer" class="flex flex-wrap gap-x-6 gap-y-2">
            <For each={FOOTER}>
              {(item) =>
                item.external ? (
                  <a
                    href={item.href}
                    rel="noopener noreferrer"
                    class="no-underline font-sans text-caption text-fg-secondary hover:text-fg"
                  >
                    {item.label}
                  </a>
                ) : (
                  <A
                    href={item.href}
                    class="no-underline font-sans text-caption text-fg-secondary hover:text-fg"
                  >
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
