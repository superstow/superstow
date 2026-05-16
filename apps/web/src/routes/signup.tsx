import { useNavigate } from "@solidjs/router";
import { SignupShell } from "@/components/signup/SignupShell";

export default function SignupRoute() {
  const navigate = useNavigate();
  return <SignupShell onComplete={() => navigate("/welcome", { replace: true })} />;
}
