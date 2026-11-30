import { NotFound } from "@/components/site/NotFound";
import { PageMeta } from "@/components/site/PageMeta";

/** Every address no other route claims, in the public site's frame. */
export default function NotFoundRoute() {
  return (
    <>
      <PageMeta title="Page not found" description="There is nothing at this address." />
      <NotFound />
    </>
  );
}
