import { useParams } from "@solidjs/router";
import { ReviewEditorPanel } from "@/components/reviewing/ReviewEditorPanel";
import { useSessionNav } from "@/lib/session-nav";

export default function ReviewEditorRoute() {
  const params = useParams<{ id: string }>();
  const { onUnauthorized } = useSessionNav();

  return <ReviewEditorPanel proposalId={params.id} onUnauthorized={onUnauthorized} />;
}
