import { createEffect, createSignal, onCleanup, Show } from "solid-js";
import { Button } from "@/components/primitives/Button";
import { Input } from "@/components/primitives/Input";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";
import { PassphraseInput } from "@/components/primitives/PassphraseInput";
import { ApiErrorResponse, transport } from "@/lib/transport";

type Props = {
  open: boolean;
  accountId: string;
  onClose: () => void;
  onCreated: () => void;
};

type Step = "name" | "passphrase" | "reveal";

/**
 * Desktop mints the pairing entirely in Rust, so there is nothing to ask for.
 *
 * The web flow needs the passphrase to derive the content key and wrap it in the
 * browser. On desktop the vault is already open and Rust holds the key — and
 * since the content key became random and wrapped, deriving one from a
 * passphrase would produce the KEK, not the key. A keyring vault has no
 * passphrase to type at all, so the step is not merely redundant there, it is
 * unanswerable.
 */
const NEEDS_PASSPHRASE_TO_PAIR = import.meta.env.VITE_DESKTOP !== "true";

export function AddPairingModal(props: Props) {
  const [step, setStep] = createSignal<Step>("name");
  const [label, setLabel] = createSignal("");
  const [passphrase, setPassphrase] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [bearerToken, setBearerToken] = createSignal<string | null>(null);
  const [copied, setCopied] = createSignal(false);
  const [saved, setSaved] = createSignal(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  function reset() {
    setStep("name");
    setLabel("");
    setPassphrase("");
    setBusy(false);
    setError(null);
    setBearerToken(null);
    setCopied(false);
    setSaved(false);
    if (copyTimer) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
  }

  // Reset when an external caller flips `open` to false without going
  // through `onCloseAttempt`. Without this the bearer-token signal
  // would persist across remounts of the same component instance.
  createEffect(() => {
    if (!props.open) reset();
  });

  onCleanup(() => {
    if (copyTimer) clearTimeout(copyTimer);
  });

  function onCloseAttempt() {
    reset();
    props.onClose();
  }

  function trimmedLabel(): string {
    return label().trim();
  }

  function goPassphrase() {
    if (!trimmedLabel()) return;
    setError(null);
    if (!NEEDS_PASSPHRASE_TO_PAIR) {
      void submitPairing();
      return;
    }
    setStep("passphrase");
  }

  async function submitPairing() {
    if (NEEDS_PASSPHRASE_TO_PAIR && !passphrase()) return;
    setBusy(true);
    setError(null);
    try {
      // The transport derives the content key, wraps it under a fresh pairing
      // key, and zeroes the raw key internally — no key bytes touch this
      // component. Only the wire-bound escrow material comes back. The
      // base64-encoded pairing key crosses the wire by design (the server
      // unwraps for a paired agent); JS strings are immutable, so that copy
      // lingers until GC — an accepted best-effort limit of in-browser hygiene.
      // Desktop wraps in Rust and ignores anything supplied here, so the escrow
      // material is only computed where a browser has to do it.
      const escrow = NEEDS_PASSPHRASE_TO_PAIR
        ? await transport.pairings.wrapContentKey({
            accountId: props.accountId,
            passphrase: passphrase(),
          })
        : { wrappedContentKey: "", pairingKey: "" };
      const { bearer_token } = await transport.pairings.create({
        label: trimmedLabel(),
        wrapped_content_key: escrow.wrappedContentKey,
        pairing_key: escrow.pairingKey,
      });
      // setPassphrase("") swaps the signal value but cannot zero the
      // original UTF-16 string buffer in the V8 heap. Same caveat as
      // signup/login: in-browser secret hygiene is best-effort.
      setBearerToken(bearer_token);
      setPassphrase("");
      setStep("reveal");
      props.onCreated();
    } catch (err) {
      setError(
        err instanceof ApiErrorResponse
          ? err.message
          : err instanceof Error
            ? err.message
            : "Couldn't create pairing.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function onCopy() {
    const token = bearerToken();
    if (!token) return;
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        setCopied(false);
        copyTimer = null;
      }, 1500);
    } catch {
      // best-effort — value is visible in the field for manual copy.
    }
  }

  return (
    <Modal
      open={props.open}
      onClose={onCloseAttempt}
      labelledBy="add-pairing-title"
      dismissible={step() !== "reveal"}
    >
      <ModalHeader id="add-pairing-title">Add MCP client</ModalHeader>

      <Show when={step() === "name"}>
        <ModalBody>
          <div class="flex flex-col gap-2">
            <label for="add-pairing-label" class="eyebrow-label">
              Name this client
            </label>
            <Input
              id="add-pairing-label"
              type="text"
              placeholder="e.g. Claude Code on laptop"
              value={label()}
              onInput={(e) => setLabel((e.currentTarget as HTMLInputElement).value)}
              autocomplete="off"
            />
          </div>
          <p>
            By pairing this client, you give mondview the ability to read and propose on your behalf
            while this pairing is active. Revoke at any time from the account panel.
          </p>
        </ModalBody>
        <ModalFooter>
          <Button variant="ghost" size="sm" onClick={onCloseAttempt}>
            Cancel
          </Button>
          <Button variant="primary" size="sm" disabled={!trimmedLabel()} onClick={goPassphrase}>
            Continue
          </Button>
        </ModalFooter>
      </Show>

      <Show when={step() === "passphrase"}>
        <ModalBody>
          <p>
            Enter your passphrase to wrap the content key for <strong>{trimmedLabel()}</strong>.
          </p>
          <div class="flex flex-col gap-2">
            <label for="add-pairing-passphrase" class="eyebrow-label">
              Passphrase
            </label>
            <PassphraseInput
              id="add-pairing-passphrase"
              value={passphrase()}
              onValue={setPassphrase}
              autocomplete="current-password"
              placeholder="Your account passphrase"
              autofocus
            />
          </div>
          <Show when={error()}>
            <p class="font-sans text-caption text-danger" role="alert">
              {error()}
            </p>
          </Show>
        </ModalBody>
        <ModalFooter>
          <Button variant="ghost" size="sm" disabled={busy()} onClick={() => setStep("name")}>
            Back
          </Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!passphrase() || busy()}
            onClick={() => void submitPairing()}
          >
            {busy() ? "Pairing…" : "Continue"}
          </Button>
        </ModalFooter>
      </Show>

      <Show when={step() === "reveal"}>
        <ModalBody>
          <p>
            This token is shown <strong>once</strong>. Copy it into the client now — mondview cannot
            display it again.
          </p>
          <div class="flex items-center gap-3">
            <Input
              type="text"
              readonly
              value={bearerToken() ?? ""}
              class="font-mono text-caption"
              data-testid="bearer-token-field"
            />
            <button
              type="button"
              class="font-sans text-caption text-fg-tertiary hover:text-fg cursor-pointer underline decoration-hairline-1 underline-offset-2 shrink-0"
              onClick={() => void onCopy()}
            >
              {copied() ? "copied ✓" : "copy"}
            </button>
          </div>
          <label for="add-pairing-saved" class="flex items-start gap-3 cursor-pointer pt-2">
            <input
              id="add-pairing-saved"
              type="checkbox"
              checked={saved()}
              onChange={(e) => setSaved((e.currentTarget as HTMLInputElement).checked)}
              class="mt-1"
            />
            <span class="font-sans text-body text-fg">I've saved this token.</span>
          </label>
        </ModalBody>
        <ModalFooter>
          <Button variant="primary" size="sm" disabled={!saved()} onClick={onCloseAttempt}>
            Done
          </Button>
        </ModalFooter>
      </Show>
    </Modal>
  );
}
