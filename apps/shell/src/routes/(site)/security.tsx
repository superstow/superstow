import { PageMeta } from "@/components/site/PageMeta";
import { Security } from "@/components/site/Security";

export default function SecurityRoute() {
  return (
    <>
      <PageMeta
        title="Security: Remstow"
        description="What Remstow encrypts, how, what the server can still see, and the limits of a web app's encryption."
      />
      <Security />
    </>
  );
}
