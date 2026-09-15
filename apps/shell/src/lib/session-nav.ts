import { useNavigate } from "@solidjs/router";
import { endSession } from "./session";

/**
 * Where a user who signs out or loses authorisation goes.
 *
 * One destination, because there is no landing page, no `/signin`, and no
 * account to sign out *of* — the vault is a local file. Both cases mean the
 * same thing: lock it and ask again.
 */
const AFTER_SIGN_OUT = "/unlock";
const WHEN_UNAUTHORIZED = "/unlock";

/**
 * Session navigation shared by every authed route. `signOut` clears the
 * in-memory session (bearer + content key) and leaves; `onUnauthorized` bounces
 * to wherever credentials are asked for. `endSession` only touches memory — the
 * route owns navigation, which is why this lives behind a hook rather than in
 * session.ts.
 */
export function useSessionNav() {
  const navigate = useNavigate();
  return {
    signOut() {
      endSession();
      navigate(AFTER_SIGN_OUT, { replace: true });
    },
    onUnauthorized() {
      navigate(WHEN_UNAUTHORIZED, { replace: true });
    },
  };
}
