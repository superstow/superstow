import { useNavigate } from "@solidjs/router";
import { endSession } from "./session";

/**
 * Where the desktop build sends a user who signs out or loses authorisation.
 *
 * There is no landing page and no `/signin` in the desktop app, and no account
 * to sign out *of* — the vault is a local file. So both mean the same thing
 * there: lock it and ask again. Hoisted to module scope so the branch not taken
 * is folded out of the bundle.
 */
const USE_DESKTOP = import.meta.env.VITE_DESKTOP === "true";
const AFTER_SIGN_OUT = USE_DESKTOP ? "/unlock" : "/";
const WHEN_UNAUTHORIZED = USE_DESKTOP ? "/unlock" : "/signin";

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
