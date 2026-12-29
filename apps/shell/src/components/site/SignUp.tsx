import { LinkButton } from "@/components/primitives/Button";

/** Where a visitor makes an account. */
export const SIGNUP_HREF = "/signup";

/** The public pages' call to action: an account on the free plan. */
export function SignUpFree() {
  return (
    <LinkButton href={SIGNUP_HREF} size="lg" class="gap-2">
      Sign up free
      <span class="i-iconoir-arrow-right icon-sm" aria-hidden="true" />
    </LinkButton>
  );
}
