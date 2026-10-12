import { PageMeta } from "@/components/site/PageMeta";
import { Security } from "@/components/site/Security";

export default function SecurityRoute() {
  return (
    <>
      <PageMeta
        title="Security: Remstow"
        description="What Remstow encrypts, how, what our servers can still see, and the limits of a web app's encryption."
      />
      <Security />
    </>
  );
}
