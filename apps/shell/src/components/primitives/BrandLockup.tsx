import { Brainmark } from "./Brainmark";
import { Wordmark } from "./Wordmark";

export type BrandLockupSize = "sm" | "md" | "lg";

/** Mark height and wordmark size per lockup size, kept in proportion. */
const SIZES: Record<BrandLockupSize, { readonly mark: number; readonly word: number }> = {
  sm: { mark: 18, word: 16 },
  md: { mark: 24, word: 20 },
  lg: { mark: 40, word: 34 },
};

/**
 * The brand as it appears in a header: the brain mark beside the wordmark.
 * One component, so the site, the sign-in screens and the app sidebar show
 * the same lockup at the same proportions.
 */
export function BrandLockup(props: { readonly size?: BrandLockupSize; readonly class?: string }) {
  const s = () => SIZES[props.size ?? "md"];
  return (
    <span
      data-component="brand-lockup"
      class={`inline-flex items-center gap-2 ${props.class ?? ""}`}
    >
      <Brainmark size={s().mark} />
      <Wordmark size={s().word} />
    </span>
  );
}
