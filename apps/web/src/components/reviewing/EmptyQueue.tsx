import { Card } from "@/components/primitives/Card";
import { Eyebrow } from "@/components/primitives/Eyebrow";

type Props = {
  variant?: "pending" | "history";
};

export function EmptyQueue(props: Props) {
  const isHistory = props.variant === "history";
  return (
    <Card elevation="flat" class="flex flex-col gap-3" data-testid="empty-queue">
      <Eyebrow>{isHistory ? "History" : "All clear"}</Eyebrow>
      <p class="font-sans text-body text-fg-secondary">
        {isHistory
          ? "Nothing resolved yet. As you accept or discard proposals, they'll show up here."
          : "No proposals waiting on you. When a paired client proposes a write, it'll appear here for review."}
      </p>
    </Card>
  );
}
