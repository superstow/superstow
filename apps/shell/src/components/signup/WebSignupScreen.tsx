import { useNavigate } from "@solidjs/router";
import { SignupShell } from "@/components/signup/SignupShell";

/** The web sign-up flow. Loaded only by the web build's `/signup` route. */
export default function WebSignupScreen() {
  const navigate = useNavigate();
  return <SignupShell onComplete={() => navigate("/welcome", { replace: true })} />;
}
