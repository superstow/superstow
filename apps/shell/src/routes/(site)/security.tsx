import { PageMeta } from "@/components/site/PageMeta";
import { Security } from "@/components/site/Security";

export default function SecurityRoute() {
  return (
    <>
      <PageMeta
        title="Security: Superstow"
        description="What Superstow encrypts, how, what the server can still see, and the limits of a web app's encryption."
      />
      <Security />
    </>
  );
}
