import { describe, expect, it } from "vitest";
import { createLoginState } from "@/lib/login/state";

describe("login state", () => {
  it("starts idle and disallows submit with empty fields", () => {
    const c = createLoginState();
    expect(c.state.status).toBe("idle");
    expect(c.canSubmit()).toBe(false);
  });

  it("allows submit once both fields have content", () => {
    const c = createLoginState();
    c.setAccount("ACRN-A3F2-7B7C-4D6E-2F2C");
    expect(c.canSubmit()).toBe(false);
    c.setPassphrase("correcthorsebatterystaple");
    expect(c.canSubmit()).toBe(true);
  });

  it("clears error state on input edit", () => {
    const c = createLoginState();
    c.failWith("not_authenticated");
    expect(c.state.status).toBe("error");
    c.setPassphrase("x");
    expect(c.state.status).toBe("idle");
    expect(c.state.errorCode).toBeNull();
  });

  it("increments failureCount on credential failures only", () => {
    const c = createLoginState();
    c.failWith("not_authenticated");
    c.failWith("not_found");
    expect(c.state.failureCount).toBe(2);
  });

  it("does not increment failureCount on client-side validation errors", () => {
    const c = createLoginState();
    c.failWith("invalid_input");
    c.failWith("invalid_input");
    expect(c.state.failureCount).toBe(0);
  });

  it("does not increment failureCount on server_error", () => {
    const c = createLoginState();
    c.failWith("server_error");
    expect(c.state.failureCount).toBe(0);
  });

  it("blocks submit while a request is in flight", () => {
    const c = createLoginState();
    c.setAccount("ACRN-A3F2-7B7C-4D6E-2F2C");
    c.setPassphrase("x");
    c.beginSubmit();
    expect(c.canSubmit()).toBe(false);
  });

  it("reset returns to initial state", () => {
    const c = createLoginState();
    c.setAccount("a");
    c.setPassphrase("b");
    c.failWith("not_authenticated");
    c.reset();
    expect(c.state.accountInput).toBe("");
    expect(c.state.passphrase).toBe("");
    expect(c.state.failureCount).toBe(0);
    expect(c.state.status).toBe("idle");
  });
});
