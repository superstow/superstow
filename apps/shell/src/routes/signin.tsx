import { useNavigate, useSearchParams } from "@solidjs/router";
import { AuthFrame } from "@/components/auth/AuthFrame";
import { LoginForm } from "@/components/auth/LoginForm";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { landingFor } from "@/lib/auth/landing";
import { SITE_HOME } from "@/lib/routes";

/**
 * The sign-in screen. Honours `?return=` (validated), so a deep link survives
 * a lapsed session; without one, it goes back to work (see `landingFor`).
 */
export default function SigninRoute() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  return (
    <RouteErrorBoundary home={SITE_HOME}>
      <AuthFrame>
        <LoginForm
          sessionEnded={params.reason === "ended"}
          onSuccess={() =>
            void landingFor(params.return).then((to) => navigate(to, { replace: true }))
          }
        />
      </AuthFrame>
    </RouteErrorBoundary>
  );
}
