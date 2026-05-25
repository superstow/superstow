import { useNavigate } from "@solidjs/router";
import { AuthCardLayout } from "@/components/auth/AuthCardLayout";
import { LoginForm } from "@/components/auth/LoginForm";

export default function SigninRoute() {
  const navigate = useNavigate();
  return (
    <AuthCardLayout>
      <LoginForm onSuccess={() => navigate("/welcome", { replace: true })} />
    </AuthCardLayout>
  );
}
