import { PageMeta } from "@/components/site/PageMeta";
import { Terms } from "@/components/site/Terms";

export default function TermsRoute() {
  return (
    <>
      <PageMeta
        title="Terms of service"
        description="The terms for using the hosted Superstow service."
      />
      <Terms />
    </>
  );
}
