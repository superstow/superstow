import { Router, useNavigate } from "@solidjs/router";
import { FileRoutes } from "@solidjs/start/router";
import { onCleanup, onMount, Suspense } from "solid-js";
import { RouteErrorBoundary } from "@/components/chrome/RouteErrorBoundary";
import { createToastStack, ToastHost } from "@/components/primitives/Toast";
import { listenForNotificationTaps } from "@/lib/push/notification-taps";
import { registerServiceWorker } from "@/lib/pwa";
import { SITE_HOME } from "@/lib/routes";
import { getIdleLockMs, getThemePreference, resolveTheme, watchSystemTheme } from "@/lib/theme";
import { defaultKeptKeyStore, watchKeptExpiry } from "@/lib/transport/kept-key";
import { listenForLoadFailures } from "@/lib/ui/load-failures";
import "virtual:uno.css";
import "./styles/reset.css";
import "./styles/tokens-primitive.css";
import "./styles/tokens-roles.css";
import "./styles/themes/superstow-dark.css";
import "./styles/themes/superstow-light.css";
import "./styles/global.css";
import "./styles/editor.css";
import "./styles/proposal.css";
import "./styles/history.css";
import "./styles/shell.css";
import "./styles/site.css";

export default function App() {
  // App-wide notices that belong to no one screen: a new version waiting.
  // Shown, with every screen's toasts, by the one stack below.
  const notices = createToastStack({ app: true });

  onMount(() => {
    registerServiceWorker((apply) =>
      notices.push({
        id: "new-version",
        message: "A new version of Superstow is ready.",
        action: { label: "Reload", onAct: apply },
        durationMs: Number.POSITIVE_INFINITY,
      }),
    );
    // Apply the stored preference, defaulting to whatever the OS asks for.
    // This used to hard-set dark, because light was an untuned inversion and
    // not worth offering; it is a real ramp now, so the preference decides.
    document.documentElement.dataset.theme = resolveTheme(getThemePreference());
    // Only matters while the preference is "system", where the OS flipping
    // mid-session should flip the app with it.
    onCleanup(watchSystemTheme());
    // The key kept for a reload goes once its lock time passes, whichever page
    // is open: the lock screen, a public page, one opened offline.
    onCleanup(watchKeptExpiry({ store: defaultKeptKeyStore(), periodMs: getIdleLockMs }));
    // A page whose code could not be fetched would otherwise leave its link
    // doing nothing. One notice at a time, however many chunks failed.
    onCleanup(
      listenForLoadFailures(() => {
        notices.dismiss("load-failed");
        notices.push({
          id: "load-failed",
          message: "Couldn't load that page.",
          action: { label: "Reload", onAct: () => window.location.reload() },
          tone: "warning",
          durationMs: Number.POSITIVE_INFINITY,
        });
      }),
    );
  });

  return (
    <>
      <Router
        root={(props) => (
          <>
            <NotificationTaps />
            {/* A page that fails, its code included, shows why rather than
                leaving the last page up and its links doing nothing. */}
            <RouteErrorBoundary home={SITE_HOME}>
              <Suspense>{props.children}</Suspense>
            </RouteErrorBoundary>
          </>
        )}
      >
        <FileRoutes />
      </Router>
      <ToastHost />
    </>
  );
}

/** A tap on a notification, shown in this window by routing, never a page
 *  load, which would lock the app (see `notification-taps.ts`). */
function NotificationTaps() {
  const navigate = useNavigate();
  onMount(() => onCleanup(listenForNotificationTaps((path) => navigate(path))));
  return null;
}
