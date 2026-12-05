import { NotFound } from "@/components/site/NotFound";
import { PageMeta } from "@/components/site/PageMeta";

/**
 * Every address no other route claims, in the public site's frame. The server
 * answers these addresses with the app and a 200, so the page asks search
 * engines not to index it.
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
