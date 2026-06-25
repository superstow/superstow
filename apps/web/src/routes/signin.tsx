import { useNavigate } from "@solidjs/router";
import { AuthFrame } from "@/components/auth/AuthFrame";
import { LoginForm } from "@/components/auth/LoginForm";

export default function SigninRoute() {
  const navigate = useNavigate();
  return (
    <AuthFrame>
      <LoginForm onSuccess={() => navigate("/welcome", { replace: true })} />
    </AuthFrame>
  );
}
