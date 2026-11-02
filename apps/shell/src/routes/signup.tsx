import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import WebSignupScreen from "@/components/signup/WebSignupScreen";
import { SITE_HOME } from "@/lib/routes";

export default function SignupRoute() {
  return (
    <RouteErrorBoundary home={SITE_HOME}>
      <WebSignupScreen />
    </RouteErrorBoundary>
  );
}
