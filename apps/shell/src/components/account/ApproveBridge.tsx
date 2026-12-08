import { A, useSearchParams } from "@solidjs/router";
import { createSignal, type JSX, Match, onMount, Show, Switch } from "solid-js";
import { BridgeNameField } from "@/components/primitives/BridgeNameField";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Input } from "@/components/primitives/Input";
import { PageHeader } from "@/components/primitives/PageHeader";
import { BRIDGE_LIMIT_MESSAGE, errorText } from "@/lib/api/errors";
import type { Bridge, BridgeRequest } from "@/lib/api/types";
import {
  approvalSecretFor,
  foldCode,
  forgetApprovalSecret,
  normaliseCode,
  normaliseHalf,
  parseApprovalCode,
} from "@/lib/bridge-approval";
import { cleanBridgeLabel } from "@/lib/bridges/label";
import { relativeTime } from "@/lib/format/datetime";
import { transport } from "@/lib/transport";

type Stage =
  | { readonly kind: "enter" }
  | { readonly kind: "looking" }
  | { readonly kind: "missing" }
  | { readonly kind: "found"; readonly request: BridgeRequest }
  | { readonly kind: "approving"; readonly request: BridgeRequest }
  | { readonly kind: "approved"; readonly bridge: Bridge }
  | { readonly kind: "denied"; readonly disconnected: boolean }
  | { readonly kind: "failed"; readonly message: string };

/**
 * Approve a bridge by the code it shows.
 *
 * The bridge opens this page with its code in the address. The person checks
 * that the code here is the one in their terminal or agent; this tab checks
 * that the bridge's public key really has that code, and only then seals the
 * shared key to it. A server that swapped in its own key would fail the check,
 * and nothing would be shared.
 *
 * A bridge's link holds only the first half of its code. Anyone can send a link,
 * so the page asks for the other half, the five characters the bridge printed to
 * type here, and looks nothing up until then. Neither this page nor the link
 * shows them, so a link someone else sent cannot supply their own bridge's: with
 * no bridge of their own running, the person has nothing to type.
 *
 * Bridges from 0.1.0 link the whole code. That is still taken, as a pre-fill
 * confirmed by typing its last five characters, which confirms nothing, since
 * the page shows them. Remove it once 0.1.0 is retired (see `linkKey`).
 *
 * The bridge also gives this page an approval secret, which is what lets it tell
 * that a key came from this browser and not the server: from the link's fragment
 * (taken out of the address before this page starts), or from the whole code the
 * person types. Only the fingerprint is ever looked up. Without the secret nothing
 * is approved.
 *
 * The page's words for what to type are the bridge's: "these five characters",
 * and "the whole code" for when the address will not open.
 *
 * The person names the bridge here, starting from the label it asked with, and
 * it is listed under that name.
 */
export function ApproveBridge() {
  const [params] = useSearchParams();
  const initial = typeof params.code === "string" ? params.code : "";
  // The code's first half, from a link this bridge made; null for any other page.
  const half = normaliseHalf(initial);
  // Asked for the whole code instead, from a page a link opened.
  const [whole, setWhole] = createSignal(false);
  const halfFromLink = () => half !== null && !whole();
  const [code, setCode] = createSignal(half === null ? initial : "");
  const [confirmation, setConfirmation] = createSignal("");
  const [stage, setStage] = createSignal<Stage>({ kind: "enter" });
  // What the bridge will be listed as: the label it asked with, until changed.
  const [name, setName] = createSignal("");
  // A 0.1.0 bridge's whole code, still as the link supplied it.
  const fromLink = () => half === null && initial !== "" && plain(code()) === plain(initial);
  // For the request on screen. Never in a stage: a stage's text can reach the page.
  let approvalSecret: string | null = null;
  // What a link's secret is kept under, to forget it once used.
  let secretKey: string | null = null;

  const fail = (message: string) => setStage({ kind: "failed", message });

  async function look() {
    if (halfFromLink() && half !== null) {
      const typed = plain(confirmation());
      const fingerprint = typed.length === 5 ? normaliseCode(half + typed) : null;
      if (fingerprint === null) {
        fail(
          'Type the five characters your bridge printed after "type these five characters on the page".',
        );
        return;
      }
      secretKey = half;
      approvalSecret = approvalSecretFor(half);
      if (approvalSecret === null) {
        fail(`${LOST} Open the whole address again, here, or type the whole code instead.`);
        return;
      }
      await find(fingerprint);
      return;
    }
    if (fromLink() && plain(confirmation()) !== plain(code()).slice(-5)) {
      fail("Type the last five characters of the short code your bridge printed to confirm it.");
      return;
    }
    const parsed = parseApprovalCode(code());
    if (parsed === null) {
      setStage({ kind: "missing" });
      return;
    }
    secretKey = parsed.secret === null ? parsed.fingerprint : null;
    approvalSecret = parsed.secret ?? approvalSecretFor(parsed.fingerprint);
    if (approvalSecret === null) {
      fail(
        fromLink()
          ? `${LOST} Open the whole address again, here, or type the whole code your bridge printed in the first box.`
          : "That is only the first part of the code. Type the whole code your bridge printed, or open the address it printed.",
      );
      return;
    }
    await find(parsed.fingerprint);
  }

  async function find(fingerprint: string) {
    setStage({ kind: "looking" });
    try {
      const request = await transport.bridges.find(fingerprint);
      if (request) setName(request.label);
      setStage(request ? { kind: "found", request } : { kind: "missing" });
    } catch (err) {
      setStage({
        kind: "failed",
        message: errorText(err, "Couldn't look up that code. Try again."),
      });
    }
  }

  async function approve(request: BridgeRequest) {
    const label = cleanBridgeLabel(name());
    if (label === null) return;
    setStage({ kind: "approving", request });
    try {
      const bridge = await transport.bridges.approve(request, approvalSecret ?? "", label);
      if (secretKey !== null) forgetApprovalSecret(secretKey);
      setStage({ kind: "approved", bridge });
    } catch (err) {
      setStage({
        kind: "failed",
        message: errorText(err, "Couldn't approve the bridge. Try again.", BRIDGE_LIMIT_MESSAGE),
      });
    }
  }

  async function deny(request: BridgeRequest) {
    try {
      const outcome = await transport.bridges.deny(request.request_id);
      if (secretKey !== null) forgetApprovalSecret(secretKey);
      setStage({ kind: "denied", disconnected: outcome === "disconnected" });
    } catch (err) {
      setStage({ kind: "failed", message: errorText(err, "Couldn't deny the bridge. Try again.") });
    }
  }

  const failure = (): string | null => {
    const s = stage();
    return s.kind === "failed" ? s.message : null;
  };

  const denied = () => {
    const s = stage();
    return s.kind === "denied" ? s : null;
  };

  const approved = (): Bridge | null => {
    const s = stage();
    return s.kind === "approved" ? s.bridge : null;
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
        {/* Once approved there is nothing left to type: the form goes, so the page
            reads as done rather than as waiting for another code. */}
        <Show when={!approved()}>
          <form
            class={halfFromLink() || fromLink() ? "flex flex-col gap-4" : "flex items-end gap-3"}
            onSubmit={(e) => {
              e.preventDefault();
              void look();
            }}
          >
            <Show
              when={halfFromLink()}
              fallback={
                <>
                  <div class="flex flex-col gap-2 flex-1">
                    <label for="bridge-code" class="font-sans text-caption text-fg-tertiary">
                      {fromLink() ? "Code from the link" : "The whole code your bridge printed"}
                    </label>
                    <Input
                      value={code()}
                      onInput={(e) => setCode(e.currentTarget.value)}
                      placeholder={fromLink() ? "XXXXX-XXXXX" : "XXXXX-XXXXX-XXXX-XXXX-XXXX-XXXX"}
                      autocomplete="off"
                      spellcheck={false}
                      mono
                      class="tracking-widest uppercase"
                      id="bridge-code"
                      data-testid="bridge-code"
                    />
                  </div>
                  <Show when={fromLink()}>
                    <FiveCharacters
                      label="Last five characters of the short code your bridge printed"
                      value={confirmation()}
                      onValue={setConfirmation}
                    >
                      Anyone can send a link, so check this one against your own bridge. If you did
                      not start a bridge, close this page.
                    </FiveCharacters>
                  </Show>
                </>
              }
            >
              <FiveCharacters
                label="Type these five characters from your terminal"
                value={confirmation()}
                onValue={setConfirmation}
              >
                Your bridge printed them on the line "Then type these five characters on the page".
                They are not in the link, so a link someone else sent cannot fill them in. If you
                did not start a bridge, close this page.
              </FiveCharacters>
            </Show>
            <div class={halfFromLink() || fromLink() ? "flex items-center gap-3" : "contents"}>
              <Button type="submit" variant="secondary" disabled={stage().kind === "looking"}>
                Find
              </Button>
              <Show when={halfFromLink()}>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setWhole(true);
                    setStage({ kind: "enter" });
                  }}
                >
                  Type the whole code instead
                </Button>
              </Show>
            </div>
          </form>
        </Show>

        {/* Outside the live region: focus moves to its heading, which announces it,
            and inside it a screen reader would read it a second time. */}
        <Show when={approved()}>{(bridge) => <Connected bridge={bridge()} />}</Show>

        <div class={approved() ? "" : "mt-6"} aria-live="polite">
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
                    <span class="font-sans text-ui text-fg">
                      The bridge calls itself "{request().label}"
                    </span>
                    <span class="font-mono text-[20px] tracking-widest text-fg">
                      {request().fingerprint}
                    </span>
                    <span
                      class="font-sans text-caption text-fg-tertiary"
                      data-testid="bridge-source"
                    >
                      Requested {relativeTime(request().created_at)} from{" "}
                      {request().source_ip
                        ? `the network ${request().source_ip}`
                        : "an unknown address"}
                    </span>
                  </div>
                  <Show when={!request().from_this_address}>
                    <p
                      class="font-sans text-caption text-warning m-0 max-w-prose"
                      data-testid="bridge-source-warning"
                    >
                      This request came from a different address than this browser. That is expected
                      if the bridge runs on another computer. If you did not start it yourself, deny
                      it.
                    </p>
                  </Show>
                  <BridgeNameField
                    id="bridge-name"
                    label="Name it"
                    hint="How it is listed in Settings. You can rename it there later."
                    value={name()}
                    onValue={setName}
                    disabled={stage().kind === "approving"}
                    data-testid="bridge-name"
                  />
                  <p class="font-sans text-caption text-fg-secondary m-0 max-w-prose">
                    Approve only if this code matches the one your bridge shows. It will be able to
                    read the notes and folders you share with agents, and propose changes. Your
                    private notes stay unreadable to it. You can disconnect it at any time in
                    Settings.
                  </p>
                  <div class="flex gap-3">
                    <Button
                      variant="primary"
                      disabled={stage().kind === "approving" || cleanBridgeLabel(name()) === null}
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
            <Match when={denied()}>
              {(denial) => (
                <p class="font-sans text-caption text-fg-secondary m-0">
                  {denial().disconnected
                    ? "Denied. An earlier try to approve it that got no answer did connect it, so it has been disconnected and your shared notes moved to a new key. The bridge's code expires on its own."
                    : "Denied. Nothing was connected, and the bridge's code expires on its own."}
                </p>
              )}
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

/**
 * What the page says once a bridge is approved: that it is connected, under the
 * name it is listed by, and what to do next. Focus comes here, since the button
 * that was pressed has gone.
 */
function Connected(props: { readonly bridge: Bridge }) {
  let heading: HTMLHeadingElement | undefined;
  onMount(() => heading?.focus());
  return (
    <div class="flex flex-col gap-3" data-testid="bridge-approved">
      <h2
        ref={heading}
        tabIndex={-1}
        class="m-0 font-sans font-medium text-body text-fg outline-none flex items-center gap-2"
      >
        <span class="i-iconoir-check w-4 h-4 text-success shrink-0" aria-hidden="true" />
        Bridge connected
      </h2>
      <p class="m-0 font-sans text-ui text-fg max-w-prose break-words">
        "{props.bridge.label}" is connected. Go back to your agent and ask it again: it can now read
        the notes and folders you share with agents, and propose changes to them.
      </p>
      <p class="m-0 font-sans text-caption text-fg-secondary max-w-prose">
        You can rename or disconnect it in{" "}
        <A href="/settings#bridges" class="text-fg">
          Settings, Bridges
        </A>
        .
      </p>
    </div>
  );
}

/** A link whose secret never reached this browser: its end was cut off, it was
 *  opened more than ten minutes ago, or in another browser. */
const LOST = "This browser did not get the end of the address your bridge printed.";

/** The box for five characters the bridge printed, with why they are asked for. */
function FiveCharacters(props: {
  readonly label: string;
  readonly value: string;
  readonly onValue: (value: string) => void;
  readonly children: JSX.Element;
}) {
  return (
    <div class="flex flex-col gap-2">
      <label for="bridge-code-confirm" class="font-sans text-caption text-fg-tertiary">
        {props.label}
      </label>
      <Input
        value={props.value}
        onInput={(e) => props.onValue(e.currentTarget.value)}
        placeholder="XXXXX"
        autocomplete="off"
        spellcheck={false}
        mono
        class="tracking-widest uppercase max-w-[8rem]"
        aria-describedby="bridge-code-confirm-hint"
        id="bridge-code-confirm"
        data-testid="bridge-code-confirm"
      />
      <span
        id="bridge-code-confirm-hint"
        class="font-sans text-caption text-fg-secondary max-w-prose"
      >
        {props.children}
      </span>
    </div>
  );
}

/** A code as typed or linked: case and separators do not matter, and the
 *  look-alikes fold as the code itself does (a typed O is a 0). */
function plain(code: string): string {
  return foldCode(code).replace(/[^0-9A-Z]/g, "");
}
