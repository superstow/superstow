import { useNavigate } from "@solidjs/router";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { SignupShell } from "@/components/signup/SignupShell";
import { SITE_HOME, WORKSPACE_HOME } from "@/lib/routes";

export default function SignupRoute() {
  const navigate = useNavigate();
  return (
    <RouteErrorBoundary home={SITE_HOME}>
      <SignupShell onComplete={() => navigate(WORKSPACE_HOME, { replace: true })} />
    </RouteErrorBoundary>
  );
}
