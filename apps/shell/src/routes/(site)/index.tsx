import { Landing } from "@/components/site/Landing";
import { PageMeta } from "@/components/site/PageMeta";

export default function Home() {
  return (
    <>
      <PageMeta
        title="Superstow: shared memory for your AI tools"
        description="One memory for all your AI tools. End-to-end encrypted. Your agents read only what you share, and ask before they write, unless you trust them to."
      />
      <Landing />
    </>
  );
}
