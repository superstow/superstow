import { useLocation, useNavigate } from "@solidjs/router";
import { ErrorBoundary, type JSX, onMount, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { WORKSPACE_HOME } from "@/lib/routes";
import { isLoadFailure } from "@/lib/ui/load-failures";

type RouteErrorProps = {
  readonly error: unknown;
  readonly reset: () => void;
  readonly home: string;
};

function RouteError(props: RouteErrorProps) {
  const location = useLocation();
  const navigate = useNavigate();

  onMount(() => console.error("[superstow] route failed to render", props.error));

  // Going anywhere else leaves this state too: the router resets error boundaries
  // on every navigation, and the next page has not failed.
  function goHome() {
    if (location.pathname === props.home) props.reset();
    else navigate(props.home);
  }

  return (
    <Show
      when={isLoadFailure(props.error)}
      fallback={
        <ErrorCard
          tone="danger"
          title="This page stopped working."
          text="Something went wrong while showing it. Try it again, or go back to the start."
          action={{ label: "Try again", onAct: props.reset }}
          onHome={goHome}
        />
      }
    >
      {/* Trying again would get the same answer: the browser and the router both
          hold on to a failed load. Never reloaded for them, which could lose
          text not saved yet. */}
      <ErrorCard
        tone="default"
        title="This page couldn't load."
        text={
          navigator.onLine
            ? "Superstow may have just been updated. Reload to open the page."
            : "You're offline, and this page isn't kept on this device yet. Reconnect, then reload."
        }
        action={{ label: "Reload", onAct: () => window.location.reload() }}
        onHome={goHome}
      />
    </Show>
  );
}

function ErrorCard(props: {
  readonly tone: "danger" | "default";
  readonly title: string;
  readonly text: string;
  readonly action: { readonly label: string; readonly onAct: () => void };
  readonly onHome: () => void;
}) {
  return (
    <div class="mx-auto w-full max-w-[var(--paper-width)] px-6 py-12">
      <Card elevation="raised" tone={props.tone} padding="md" role="alert">
        <div class="flex items-start gap-4">
          <span
            aria-hidden="true"
            class="icon-lg mt-1"
            classList={{
              "i-iconoir-warning-triangle text-danger": props.tone === "danger",
              "i-iconoir-refresh text-fg-secondary": props.tone === "default",
            }}
          />
          <div class="flex flex-col gap-3 min-w-0">
            <h2 class="font-serif text-h3 text-fg">{props.title}</h2>
            <p class="font-sans text-body text-fg-secondary leading-relaxed">{props.text}</p>
            <div class="flex gap-2 mt-1">
              <Button
                variant={props.tone === "danger" ? "secondary" : "primary"}
                size="sm"
                onClick={() => props.action.onAct()}
              >
                {props.action.label}
              </Button>
              <Button variant="secondary" size="sm" onClick={() => props.onHome()}>
                Go home
              </Button>
            </div>
          </div>
        </div>
      </Card>
    </div>
  );
}

/**
 * Keeps an error thrown by a page from freezing the app on what it last showed.
 * `home` is where Go home leads: the workspace unless the page sits outside it.
 */
export function RouteErrorBoundary(props: { children: JSX.Element; home?: string }) {
  return (
    <ErrorBoundary
      fallback={(error, reset) => (
        <RouteError error={error} reset={reset} home={props.home ?? WORKSPACE_HOME} />
      )}
    >
      {props.children}
    </ErrorBoundary>
  );
}
