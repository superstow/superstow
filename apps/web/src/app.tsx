import { Router } from "@solidjs/router";
import { FileRoutes } from "@solidjs/start/router";
import { onMount, Suspense } from "solid-js";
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
    // Dark-only at v1: force the dark theme on the document. We set the
    // attribute directly rather than via applyTheme() so we don't persist over
    // a stored preference — the theme machinery stays in lib/theme for when
    // light mode ships.
    document.documentElement.dataset.theme = "mondview-dark";
  });

  return (
    <Router root={(props) => <Suspense>{props.children}</Suspense>}>
      <FileRoutes />
    </Router>
  );
}
