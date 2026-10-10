import { PageMeta } from "@/components/site/PageMeta";
import { Terms } from "@/components/site/Terms";

export default function TermsRoute() {
  return (
    <>
      <PageMeta
        title="Terms of service"
        description=" remstow:The terms for using the hosted remstow service."
      />
      <Terms />
    </>
  );
}
