import { Navigate, type RouteSectionProps } from "@solidjs/router";
import { SiteLayout } from "@/components/site/SiteLayout";
import { WORKSPACE_HOME } from "@/lib/routes";

/**
 * The public pages: landing, pricing, security, privacy, terms. The desktop
 * app has no public site; it opens on the vault.
 */
const USE_DESKTOP = import.meta.env.VITE_DESKTOP === "true";

export default function SiteRoutes(props: RouteSectionProps) {
  if (USE_DESKTOP) return <Navigate href={WORKSPACE_HOME} />;
  return <SiteLayout>{props.children}</SiteLayout>;
}
