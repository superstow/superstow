import { Navigate } from "@solidjs/router";
import { lazy } from "solid-js";
import { WORKSPACE_HOME } from "@/lib/routes";

/**
 * The desktop vault is a local file with no account to sign in to, so the
 * desktop build sends this route on. The web screen is a dynamic import inside
 * the branch the flag folds away, so the desktop bundle carries neither it nor
 * the browser key derivation it pulls in.
 */
const SigninRoute =
  import.meta.env.VITE_DESKTOP === "true"
    ? () => <Navigate href={WORKSPACE_HOME} />
    : lazy(() => import("@/components/auth/WebSigninScreen"));

export default SigninRoute;
