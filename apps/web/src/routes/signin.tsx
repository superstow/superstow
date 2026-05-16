import { useNavigate } from "@solidjs/router";
import { LoginForm } from "@/components/auth/LoginForm";
import { Card } from "@/components/primitives/Card";

export default function SigninRoute() {
  const navigate = useNavigate();
  return (
    <main class="min-h-screen flex items-center justify-center px-6 py-12 bg-page">
      <div class="w-full max-w-xl">
        <Card elevation="raised" class="!p-8">
          <LoginForm onSuccess={() => navigate("/welcome", { replace: true })} />
        </Card>
      </div>
    </main>
  );
}
