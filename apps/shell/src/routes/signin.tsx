import WebSigninScreen from "@/components/auth/WebSigninScreen";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { SITE_HOME } from "@/lib/routes";

export default function SigninRoute() {
  return (
    <RouteErrorBoundary home={SITE_HOME}>
      <WebSigninScreen />
    </RouteErrorBoundary>
  );
}
