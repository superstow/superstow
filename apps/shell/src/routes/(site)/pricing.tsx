import { PageMeta } from "@/components/site/PageMeta";
import { Pricing } from "@/components/site/Pricing";

export default function PricingRoute() {
  return (
    <>
      <PageMeta
        title="Pricing: Superstow"
        description="Free to use. Paid time buys more storage and more connected agents: prepaid, no subscription, no auto-renew."
      />
      <Pricing />
    </>
  );
}
