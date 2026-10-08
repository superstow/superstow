import { useNavigate } from "@solidjs/router";
import { AuthFrame } from "@/components/auth/AuthFrame";
import { LoginForm } from "@/components/auth/LoginForm";

/** The web sign-in screen. Loaded only by the web build's `/signin` route. */
export default function WebSigninScreen() {
  const navigate = useNavigate();
  return (
    <AuthFrame>
      <LoginForm onSuccess={() => navigate("/welcome", { replace: true })} />
    </AuthFrame>
  );
}
