import { PageMeta } from "@/components/site/PageMeta";
import { Refunds } from "@/components/site/Refunds";

export default function RefundsRoute() {
  return (
    <>
      <PageMeta
        title="Refunds and cancellation"
        description="How to get a refund of paid time on Superstow, and why there is nothing to cancel."
      />
      <Refunds />
    </>
  );
}
