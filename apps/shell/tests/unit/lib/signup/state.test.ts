import { describe, expect, it } from "vitest";
import { createSignupState, inviteFromLocation } from "@/lib/signup/state";

describe("signup state machine", () => {
  it("starts in passphrase step with empty fields", () => {
    const c = createSignupState();
    expect(c.state.step).toBe("passphrase");
    expect(c.passphraseValid()).toBe(false);
  });

  it("passphraseValid requires length, matching confirm, and strength fair+", () => {
    const c = createSignupState();
    c.setState({ passphrase: "short", confirm: "short", strength: "weak" });
    expect(c.passphraseValid()).toBe(false);

    c.setState({
      passphrase: "correcthorsebatterystaple",
      confirm: "different",
      strength: "strong",
    });
    expect(c.passphraseValid()).toBe(false);

    c.setState({
      passphrase: "correcthorsebatterystaple",
      confirm: "correcthorsebatterystaple",
      strength: "fair",
    });
    expect(c.passphraseValid()).toBe(true);
  });

  it("step 2 → 3 gate unlocks after copy or download", () => {
    const c = createSignupState();
    c.recordMintedAccount("ACRN-A3F2-7B7C-4D6E-2F2C");
    expect(c.step2CanAdvance()).toBe(false);
    c.markCopied();
    expect(c.step2CanAdvance()).toBe(true);
  });

  it("step 2 → 3 also unlocks after only download", () => {
    const c = createSignupState();
    c.recordMintedAccount("ACRN-A3F2-7B7C-4D6E-2F2C");
    c.markDownloaded();
    expect(c.step2CanAdvance()).toBe(true);
  });

  it("attemptVerify returns true on match and increments counter", () => {
    const c = createSignupState();
    c.recordMintedAccount("ACRN-A3F2-7B7C-4D6E-2F2C");
    expect(c.attemptVerify("wrong")).toBe(false);
    expect(c.state.verifyAttempts).toBe(1);
    expect(c.attemptVerify("ACRN-A3F2-7B7C-4D6E-2F2C")).toBe(true);
    expect(c.state.verifyAttempts).toBe(2);
  });

  it("step 4 gate requires all three acknowledgements", () => {
    const c = createSignupState();
    expect(c.step4CanAdvance()).toBe(false);
    c.setState({ ackSaved: true, ackRemember: true });
    expect(c.step4CanAdvance()).toBe(false);
    c.setState({ ackUnderstand: true });
    expect(c.step4CanAdvance()).toBe(true);
  });

  it("recordMintedAccount transitions to account-number step", () => {
    const c = createSignupState();
    c.recordMintedAccount("ACRN-A3F2-7B7C-4D6E-2F2C");
    expect(c.state.step).toBe("account-number");
    expect(c.state.accountNumber).toBe("ACRN-A3F2-7B7C-4D6E-2F2C");
  });

  it("going back from account-number preserves the minted account", () => {
    const c = createSignupState();
    c.recordMintedAccount("ACRN-A3F2-7B7C-4D6E-2F2C");
    c.goTo("passphrase");
    expect(c.state.accountNumber).toBe("ACRN-A3F2-7B7C-4D6E-2F2C");
  });

  it("reset() returns to initial state", () => {
    const c = createSignupState();
    c.recordMintedAccount("ACRN-A3F2-7B7C-4D6E-2F2C");
    c.markCopied();
    c.reset();
    expect(c.state.step).toBe("passphrase");
    expect(c.state.accountNumber).toBeNull();
    expect(c.state.copied).toBe(false);
  });
});

describe("inviteFromLocation", () => {
  it("reads the invite code and takes it out of the address bar", () => {
    window.history.replaceState(null, "", "/signup?invite=%20let-me-in%20&ref=x");
    expect(inviteFromLocation()).toBe("let-me-in");
    expect(window.location.pathname).toBe("/signup");
    expect(window.location.search).toBe("?ref=x");
  });

  it("is empty without one, and leaves the address alone", () => {
    window.history.replaceState(null, "", "/signup");
    expect(inviteFromLocation()).toBe("");
    expect(window.location.href).toMatch(/\/signup$/);
  });

  it("survives a reset of the flow", () => {
    const c = createSignupState("let-me-in");
    c.reset();
    expect(c.state.inviteCode).toBe("let-me-in");
  });
});
