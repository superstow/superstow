import { onMount } from "solid-js";
import { ReviewingPanel } from "@/components/reviewing/ReviewingPanel";
import { closePushNotifications } from "@/lib/push/push";
import { useSessionNav } from "@/lib/session-nav";

export default function ReviewingHistoryRoute() {
  const { onUnauthorized } = useSessionNav();
  // History is open: the notifications of what landed have nothing left to say.
  onMount(() => void closePushNotifications("landed"));

  return <ReviewingPanel view="history" onUnauthorized={onUnauthorized} />;
}
