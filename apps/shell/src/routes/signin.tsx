import { useNavigate, useSearchParams } from "@solidjs/router";
import { AuthFrame } from "@/components/auth/AuthFrame";
import { LoginForm } from "@/components/auth/LoginForm";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { safeReturnTo } from "@/lib/auth/return-to";
import { SITE_HOME } from "@/lib/routes";

/**
 * The sign-in screen. Honours `?return=` (validated), so a deep link survives
 * a lapsed session.
 */
export default function SigninRoute() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  return (
    <RouteErrorBoundary home={SITE_HOME}>
      <AuthFrame>
        <LoginForm onSuccess={() => navigate(safeReturnTo(params.return), { replace: true })} />
      </AuthFrame>
    </RouteErrorBoundary>
  );
}
