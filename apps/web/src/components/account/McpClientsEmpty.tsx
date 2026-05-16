import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Eyebrow } from "@/components/primitives/Eyebrow";

/**
 * Placeholder. Replaced with a real paired-clients list and live "Pair"
 * affordance once the MCP pairing surface lands.
 */
export function McpClientsEmpty() {
  return (
    <Card elevation="flat" class="flex flex-col gap-5">
      <Eyebrow>MCP clients</Eyebrow>
      <p class="font-sans text-body text-fg-secondary">No MCP clients paired yet.</p>
      <Button variant="secondary" size="md" disabled class="self-start">
        Pair an MCP client
      </Button>
      <p class="font-sans text-caption text-fg-tertiary">
        Pairing is available once the MCP server lands.
      </p>
    </Card>
  );
}
