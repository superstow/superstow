import type { RouteSectionProps } from "@solidjs/router";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { SiteLayout } from "@/components/site/SiteLayout";
import { SITE_HOME } from "@/lib/routes";

/** The public pages: landing, pricing, security, privacy, terms. */
export default function SiteRoutes(props: RouteSectionProps) {
  return (
    <SiteLayout>
      <RouteErrorBoundary home={SITE_HOME}>{props.children}</RouteErrorBoundary>
    </SiteLayout>
  );
}
