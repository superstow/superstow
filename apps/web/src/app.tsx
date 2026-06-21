import { Router } from "@solidjs/router";
import { FileRoutes } from "@solidjs/start/router";
import { onCleanup, onMount, Suspense } from "solid-js";
import { watchSystemTheme } from "@/lib/theme";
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
    const stop = watchSystemTheme();
    onCleanup(stop);
  });

  return (
    <Router root={(props) => <Suspense>{props.children}</Suspense>}>
      <FileRoutes />
    </Router>
  );
}
