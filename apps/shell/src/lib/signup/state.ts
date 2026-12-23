import {
  clearsNewPassphraseBar,
  type RatedPassphrase,
  type ShownStrength,
  type StrengthLevel,
  shownStrength,
} from "@/lib/auth/passphrase-strength";
/**
 * Signup state machine. Pure state — no DOM, no async work.
 *
 * The four steps form a forward path with limited back-navigation:
 *   passphrase → account-number → verify → acknowledge
 *
 * Once the account is minted (transition out of `passphrase`), going Back
 * doesn't unmint it — the account exists server-side. Going forward again
 * reuses the same account number.
 *
 * Each step has a `canAdvance` predicate the UI consults to enable/disable
 * its primary button. The machine doesn't enforce — the UI shouldn't call
 * `advance()` while `canAdvance()` is false, but the machine accepts it and
 * surfaces remain responsible for their own gates.
 */

import { createStore } from "solid-js/store";

export type SignupStep = "passphrase" | "account-number" | "verify" | "acknowledge";

/** Canonical order of the four steps. Indexes drive the "Step N of 4" indicator. */
export const STEP_ORDER: ReadonlyArray<SignupStep> = [
  "passphrase",
  "account-number",
  "verify",
  "acknowledge",
];

// One definition, in the module that owns the scoring. Re-exported here so the
// signup controller's existing importers do not all have to move.
export type { StrengthLevel };

export type SignupState = {
  step: SignupStep;
  passphrase: string;
  confirm: string;
  /** The strength check's last verdict, with the value it rated. */
  rated: RatedPassphrase | null;
  /** Set after `/auth/signup` returns. */
  accountNumber: string | null;
  /** At least one of these flips the Step 2 → 3 gate. */
  copied: boolean;
  downloaded: boolean;
  /** Step 3 input + attempt counter (3 strikes shows the back-nudge). */
  verifyInput: string;
  verifyAttempts: number;
  /** The server's sign-up invite code, from an invite link or typed in. */
  inviteCode: string;
  /** Step 4 checkboxes. */
  ackSaved: boolean;
  ackRemember: boolean;
  ackUnderstand: boolean;
};

const initialState: SignupState = {
  step: "passphrase",
  passphrase: "",
  confirm: "",
  rated: null,
  accountNumber: null,
  copied: false,
  downloaded: false,
  verifyInput: "ACRN-",
  verifyAttempts: 0,
  inviteCode: "",
  ackSaved: false,
  ackRemember: false,
  ackUnderstand: false,
};

/** The `invite` parameter of an invite link (`/signup?invite=<code>`), if any.
 *  Taken out of the address bar once read, so the code is not left in the
 *  browser's history. */
export function inviteFromLocation(): string {
  if (typeof window === "undefined") return "";
  const url = new URL(window.location.href);
  const code = url.searchParams.get("invite")?.trim() ?? "";
  if (url.searchParams.has("invite")) {
    url.searchParams.delete("invite");
    window.history.replaceState(window.history.state, "", url);
  }
  return code;
}

export function createSignupState(inviteCode = inviteFromLocation()) {
  const [state, setState] = createStore<SignupState>({ ...initialState, inviteCode });

  /* ─────────── Step 1 — passphrase ─────────── */

  /** What the meter shows for the passphrase as typed now. */
  function strength(): ShownStrength {
    return shownStrength(state.passphrase, state.rated);
  }

  function passphraseValid(): boolean {
    return (
      state.passphrase === state.confirm && clearsNewPassphraseBar(state.passphrase, strength())
    );
  }

  function recordMintedAccount(accountNumber: string): void {
    setState({ accountNumber, step: "account-number" });
  }

  /* ─────────── Step 2 — account number ─────────── */

  function markCopied(): void {
    setState({ copied: true });
  }

  function markDownloaded(): void {
    setState({ downloaded: true });
  }

  function step2CanAdvance(): boolean {
    return state.accountNumber !== null && (state.copied || state.downloaded);
  }

  /* ─────────── Step 3 — verify ─────────── */

  /** Returns true if the input matches the minted account number. */
  function attemptVerify(candidate: string): boolean {
    setState("verifyAttempts", (n) => n + 1);
    return candidate === state.accountNumber;
  }

  /* ─────────── Step 4 — acknowledge ─────────── */

  function step4CanAdvance(): boolean {
    return state.ackSaved && state.ackRemember && state.ackUnderstand;
  }

  /* ─────────── Transitions ─────────── */

  function goTo(step: SignupStep): void {
    setState("step", step);
  }

  return {
    state,
    setState,
    strength,
    passphraseValid,
    recordMintedAccount,
    markCopied,
    markDownloaded,
    step2CanAdvance,
    attemptVerify,
    step4CanAdvance,
    goTo,
  };
}

export type SignupController = ReturnType<typeof createSignupState>;
