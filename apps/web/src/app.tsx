import { Router } from "@solidjs/router";
import { FileRoutes } from "@solidjs/start/router";
import { onMount, Suspense } from "solid-js";
import { applyTheme } from "@/lib/theme";
import "virtual:uno.css";
import "./styles/reset.css";
import "./styles/tokens-primitive.css";
import "./styles/tokens-roles.css";
import "./styles/themes/mondview-dark.css";
import "./styles/themes/mondview-light.css";
import "./styles/global.css";
import "./styles/shell.css";

export default function App() {
  onMount(() => {
    // Dark-only at v1: force the dark theme regardless of any stored
    // preference (the theme machinery stays in lib/theme for when light ships).
    applyTheme("mondview-dark");
  });

  return (
    <Router root={(props) => <Suspense>{props.children}</Suspense>}>
      <FileRoutes />
    </Router>
  );
}
