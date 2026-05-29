import { useNavigate } from "@solidjs/router";
import { endSession } from "@/lib/session";

/**
 * Session navigation shared by every authed route. `signOut` clears the
 * in-memory session (bearer + content key) and returns home; `onUnauthorized`
 * bounces to sign-in. `endSession` only touches memory — the route owns
 * navigation, which is why this lives behind a hook rather than in session.ts.
 */
export function useSessionNav() {
  const navigate = useNavigate();
  return {
    signOut() {
      endSession();
      navigate("/", { replace: true });
    },
    onUnauthorized() {
      navigate("/signin", { replace: true });
    },
  };
}
