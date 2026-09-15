import { useNavigate } from "@solidjs/router";
import { ReviewingPanel } from "@/components/reviewing/ReviewingPanel";
import { useSessionNav } from "@/lib/session-nav";

export default function ReviewingRoute() {
  const { onUnauthorized } = useSessionNav();
  const navigate = useNavigate();

  return (
    <ReviewingPanel
      onUnauthorized={onUnauthorized}
      onEditProposal={(id) => navigate(`/reviewing/edit/${id}`)}
      onMergeProposal={(id, existingId) =>
        navigate(`/reviewing/edit/${id}?mergeInto=${encodeURIComponent(existingId)}`)
      }
    />
  );
}
