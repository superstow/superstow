import { NotFound } from "@/components/site/NotFound";
import { PageMeta } from "@/components/site/PageMeta";

/**
 * Every address no other route claims, in the public site's frame. A server
 * that answers these addresses with a 200 rather than a 404 would have them
 * indexed, so the page asks search engines not to.
 */
export default function NotFoundRoute() {
  return (
    <>
      <PageMeta
        title="Page not found"
        description="There is nothing at this address."
        robots="noindex"
      />
      <NotFound />
    </>
  );
}
