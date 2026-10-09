import { useNavigate, useSearchParams } from "@solidjs/router";
import { AuthFrame } from "@/components/auth/AuthFrame";
import { LoginForm } from "@/components/auth/LoginForm";
import { safeReturnTo } from "@/lib/auth/return-to";

/**
 * The web sign-in screen. Loaded only by the web build's `/signin` route.
 * Honours `?return=` (validated), so a deep link survives a lapsed session.
 */
export default function WebSigninScreen() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  return (
    <AuthFrame>
      <LoginForm onSuccess={() => navigate(safeReturnTo(params.return), { replace: true })} />
    </AuthFrame>
  );
}
