import type { RouteSectionProps } from "@solidjs/router";
import { SiteLayout } from "@/components/site/SiteLayout";

/** The public pages: landing, pricing, security, privacy, terms. */
export default function SiteRoutes(props: RouteSectionProps) {
  return <SiteLayout>{props.children}</SiteLayout>;
}
