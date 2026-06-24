import { ReviewingPanel } from "@/components/reviewing/ReviewingPanel";
import { useSessionNav } from "@/lib/session-nav";

export default function ReviewingHistoryRoute() {
  const { onUnauthorized } = useSessionNav();

  return <ReviewingPanel view="history" onUnauthorized={onUnauthorized} />;
}
