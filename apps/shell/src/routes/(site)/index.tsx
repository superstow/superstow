import { Landing } from "@/components/site/Landing";
import { PageMeta } from "@/components/site/PageMeta";

export default function Home() {
  return (
    <>
      <PageMeta
        title="Remstow: a vault for you and your agents"
        description="A simple, end-to-end encrypted notes app. Share chosen folders with Claude, Cursor or any MCP agent; what they write waits for your review."
      />
      <Landing />
    </>
  );
}
