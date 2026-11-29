import { SOURCE_PUBLIC } from "@/lib/site/source";

/**
 * Superstow is in private beta: accounts are by invite, so the public pages
 * offer no way to sign up. Where a page would have asked a visitor to start,
 * it says this line instead, with nothing to click.
 */
export const PRIVATE_BETA_LINE = "Superstow is in private beta.";

/** The licence, as the site states it: published, or not yet. */
export const LICENCE_LINE = SOURCE_PUBLIC
  ? "Open source, AGPL"
  : "The code will be published under the AGPL at public launch";

/** The small mark beside the brand in the site header. */
export function PrivateBetaMark() {
  return (
    <span class="eyebrow-label rounded-sm border border-hairline-2 px-1.5 py-0.5 text-center text-[10px] leading-tight">
      Private beta
    </span>
  );
}

/** The line where a call to action would be, in the page's body type. */
export function PrivateBetaLine(props: { readonly class?: string }) {
  return (
    <p class={`m-0 font-sans text-body text-fg-secondary ${props.class ?? ""}`}>
      {PRIVATE_BETA_LINE}
    </p>
  );
}
