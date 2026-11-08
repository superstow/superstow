import { PageMeta } from "@/components/site/PageMeta";
import { Privacy } from "@/components/site/Privacy";

export default function PrivacyRoute() {
  return (
    <>
      <PageMeta
        title="Privacy policy"
        description="What Superstow holds about you, why, for how long, and your rights."
      />
      <Privacy />
    </>
  );
}
