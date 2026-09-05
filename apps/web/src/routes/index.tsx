import { Navigate } from "@solidjs/router";

/**
 * There is no landing page. mondview is a desktop app: it opens at "/" and the
 * user wants their vault, not a pitch. The marketing site is a separate thing
 * on a separate host and is not served by this bundle.
 *
 * Kept as a redirect rather than removed so "/" resolves to something rather
 * than a router miss.
 */
export default function Home() {
  return <Navigate href="/welcome" />;
}
