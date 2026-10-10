import { A, useSearchParams } from "@solidjs/router";
import { createSignal, Match, onMount, Switch } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Input } from "@/components/primitives/Input";
import { PageHeader } from "@/components/primitives/PageHeader";
import type { Bridge, BridgeRequest } from "@/lib/api/types";
import { transport } from "@/lib/transport";

type Stage =
  | { readonly kind: "enter" }
  | { readonly kind: "looking" }
  | { readonly kind: "missing" }
  | { readonly kind: "found"; readonly request: BridgeRequest }
  | { readonly kind: "approving"; readonly request: BridgeRequest }
  | { readonly kind: "approved"; readonly bridge: Bridge }
  | { readonly kind: "denied" }
  | { readonly kind: "failed"; readonly message: string };

/**
 * Approve a bridge by the code it shows.
 *
 * The bridge opens this page with its code in the address. The person checks
 * that the code here is the one in their terminal or agent; this tab checks
 * that the bridge's public key really has that code, and only then seals the
 * shared key to it. A server that swapped in its own key would fail the check,
 * and nothing would be shared.
 */
export function ApproveBridge() {
  const [params] = useSearchParams();
  const initial = typeof params.code === "string" ? params.code : "";
  const [code, setCode] = createSignal(initial);
  const [stage, setStage] = createSignal<Stage>({ kind: "enter" });

  async function look() {
    setStage({ kind: "looking" });
    try {
      const request = await transport.bridges.find(code());
      setStage(request ? { kind: "found", request } : { kind: "missing" });
    } catch (err) {
      setStage({ kind: "failed", message: err instanceof Error ? err.message : String(err) });
    }
  }

  async function approve(request: BridgeRequest) {
    setStage({ kind: "approving", request });
    try {
      const bridge = await transport.bridges.approve(request);
      setStage({ kind: "approved", bridge });
    } catch (err) {
      setStage({ kind: "failed", message: err instanceof Error ? err.message : String(err) });
    }
  }

  async function deny(request: BridgeRequest) {
    try {
      await transport.bridges.deny(request.request_id);
      setStage({ kind: "denied" });
    } catch (err) {
      setStage({ kind: "failed", message: err instanceof Error ? err.message : String(err) });
    }
  }

  onMount(() => {
    if (initial) void look();
  });

  const failure = (): string | null => {
    const s = stage();
    return s.kind === "failed" ? s.message : null;
  };

  const pending = (): BridgeRequest | null => {
    const s = stage();
    return s.kind === "found" || s.kind === "approving" ? s.request : null;
  };

  return (
    <div class="mx-auto w-full max-w-xl px-8 py-16 flex flex-col gap-8">
      <PageHeader
        eyebrow="Agents"
        title="Approve a bridge"
        description="A bridge lets an AI agent read the notes you share and propose changes to them. It runs on your own computer."
      />
      <Card elevation="flat">
        <form
          class="flex items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void look();
          }}
        >
          <div class="flex flex-col gap-2 flex-1">
            <label for="bridge-code" class="font-sans text-caption text-fg-tertiary">
              The code the bridge shows
            </label>
            <Input
              value={code()}
              onInput={(e) => setCode(e.currentTarget.value)}
              placeholder="XXXXX-XXXXX"
              autocomplete="off"
              spellcheck={false}
              mono
              class="tracking-widest uppercase"
              id="bridge-code"
              data-testid="bridge-code"
            />
          </div>
          <Button type="submit" variant="secondary" disabled={stage().kind === "looking"}>
            Find
          </Button>
        </form>

        <div class="mt-6" aria-live="polite">
          <Switch>
            <Match when={stage().kind === "looking"}>
              <p class="font-sans text-caption text-fg-tertiary m-0">Looking…</p>
            </Match>
            <Match when={stage().kind === "missing"}>
              <p class="font-sans text-caption text-fg-secondary m-0">
                No bridge is waiting with that code. Check it against the one the bridge shows, or
                start the bridge again: a code lasts ten minutes.
              </p>
            </Match>
            <Match when={pending()}>
              {(request) => (
                <div class="flex flex-col gap-4" data-testid="bridge-found">
                  <div class="flex flex-col gap-1">
                    <span class="font-sans text-ui text-fg">{request().label}</span>
                    <span class="font-mono text-[20px] tracking-widest text-fg">
                      {request().fingerprint}
                    </span>
                  </div>
                  <p class="font-sans text-caption text-fg-secondary m-0 max-w-prose">
                    Approve only if this code matches the one your bridge shows. It will be able to
                    read the notes and folders you share with agents, and propose changes. Your
                    private notes stay unreadable to it. You can disconnect it at any time in
                    Settings.
                  </p>
                  <div class="flex gap-3">
                    <Button
                      variant="primary"
                      disabled={stage().kind === "approving"}
                      onClick={() => void approve(request())}
                    >
                      {stage().kind === "approving" ? "Approving…" : "Approve"}
                    </Button>
                    <Button
                      variant="ghost"
                      disabled={stage().kind === "approving"}
                      onClick={() => void deny(request())}
                    >
                      Deny
                    </Button>
                  </div>
                </div>
              )}
            </Match>
            <Match when={stage().kind === "approved"}>
              <p class="font-sans text-ui text-fg m-0" data-testid="bridge-approved">
                Approved. Go back to your agent and ask again.{" "}
                <A href="/settings" class="text-fg-secondary">
                  Your bridges
                </A>
              </p>
            </Match>
            <Match when={stage().kind === "denied"}>
              <p class="font-sans text-caption text-fg-secondary m-0">
                Denied. That bridge cannot connect with this code.
              </p>
            </Match>
            <Match when={failure()}>
              {(message) => (
                <p role="alert" class="font-sans text-caption text-danger m-0">
                  {message()}
                </p>
              )}
            </Match>
          </Switch>
        </div>
      </Card>
    </div>
  );
}
