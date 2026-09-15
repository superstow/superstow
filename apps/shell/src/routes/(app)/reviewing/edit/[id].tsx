import { useParams, useSearchParams } from "@solidjs/router";
import { ReviewEditorPanel } from "@/components/reviewing/ReviewEditorPanel";
import { useSessionNav } from "@/lib/session-nav";

export default function ReviewEditorRoute() {
  const params = useParams<{ id: string }>();
  // `?mergeInto=<noteId>` puts the surface in merge mode (fold the proposal
  // into that existing note rather than editing the proposal's own target).
  const [search] = useSearchParams<{ mergeInto?: string }>();
  const { onUnauthorized } = useSessionNav();

  return (
    <ReviewEditorPanel
      proposalId={params.id}
      mergeInto={typeof search.mergeInto === "string" ? search.mergeInto : undefined}
      onUnauthorized={onUnauthorized}
    />
  );
}
