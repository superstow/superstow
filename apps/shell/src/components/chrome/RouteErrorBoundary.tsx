import { useLocation, useNavigate } from "@solidjs/router";
import { ErrorBoundary, type JSX, onMount } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { WORKSPACE_HOME } from "@/lib/routes";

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
    <div class="mx-auto w-full max-w-[var(--paper-width)] px-6 py-12">
      <Card elevation="raised" tone="danger" padding="md" role="alert">
        <div class="flex items-start gap-4">
          <span aria-hidden="true" class="i-iconoir-warning-triangle icon-lg text-danger mt-1" />
          <div class="flex flex-col gap-3 min-w-0">
            <h2 class="font-serif text-h3 text-fg">This page stopped working.</h2>
            <p class="font-sans text-body text-fg-secondary leading-relaxed">
              Something went wrong while showing it. Try it again, or go back to the start.
            </p>
            <div class="flex gap-2 mt-1">
              <Button variant="secondary" size="sm" onClick={() => props.reset()}>
                Try again
              </Button>
              <Button variant="ghost" size="sm" onClick={goHome}>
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
