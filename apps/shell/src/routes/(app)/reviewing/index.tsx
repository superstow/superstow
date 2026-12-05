import { useNavigate } from "@solidjs/router";
import { onMount } from "solid-js";
import { ReviewingPanel } from "@/components/reviewing/ReviewingPanel";
import { closePushNotifications } from "@/lib/push/push";
import { useSessionNav } from "@/lib/session-nav";

export default function ReviewingRoute() {
  const { onUnauthorized } = useSessionNav();
  const navigate = useNavigate();
  // The queue is open: its notification has nothing left to say.
  onMount(() => void closePushNotifications("waiting"));

  return (
    <ReviewingPanel
      onUnauthorized={onUnauthorized}
      onEditProposal={(id) => navigate(`/reviewing/edit/${id}`)}
    />
  );
}
