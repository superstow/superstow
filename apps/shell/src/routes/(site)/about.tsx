import { About } from "@/components/site/About";
import { PageMeta } from "@/components/site/PageMeta";

export default function AboutRoute() {
  return (
    <>
      <PageMeta
        title="About: Remstow"
        description="Remstow is built and run by one person, working with AI agents. What that means for you."
      />
      <About />
    </>
  );
}
