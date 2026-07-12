/**
 * Integration test for the 3-step Add MCP client pairing flow.
 *
 * Argon2id runs against hash-wasm — same pattern as the signup tests.
 * The mock accepts any base64 wrapped_content_key, so any non-empty
 * passphrase advances the flow.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddPairingModal } from "@/components/account/AddPairingModal";
import { install } from "@/lib/api/mock/install";
import { SEED_ACCOUNT_NUMBER } from "@/lib/api/mock/seed";
import { sessionStore } from "@/lib/session";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  sessionStore.signOut();
  await install();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  sessionStore.signOut();
});

function renderModal() {
  const onClose = vi.fn();
  const onCreated = vi.fn();
  const utils = render(() => (
    <AddPairingModal open accountId={SEED_ACCOUNT_NUMBER} onClose={onClose} onCreated={onCreated} />
  ));
  return { ...utils, onClose, onCreated };
}

describe("AddPairingModal", () => {
  it("starts at the name step with Continue disabled", () => {
    renderModal();
    expect(screen.getByText("Add MCP client")).toBeInTheDocument();
    expect(screen.getByText("Name this client")).toBeInTheDocument();
    const cont = screen.getByRole("button", { name: /Continue/ }) as HTMLButtonElement;
    expect(cont.disabled).toBe(true);
  });

  it("advances name → passphrase → reveal and surfaces the bearer token", async () => {
    const { onCreated } = renderModal();

    const labelInput = screen.getByPlaceholderText(/Claude Code on laptop/) as HTMLInputElement;
    fireEvent.input(labelInput, { target: { value: "Test client" } });
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));

    // Step 2
    await waitFor(() =>
      expect(screen.getByPlaceholderText(/Your account passphrase/)).toBeInTheDocument(),
    );
    const passInput = screen.getByPlaceholderText(/Your account passphrase/) as HTMLInputElement;
    fireEvent.input(passInput, { target: { value: "correcthorsebatterystaple" } });
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));

    // Step 3 — pairing call completes, bearer token visible.
    const tokenField = await waitFor(
      () => screen.getByTestId("bearer-token-field") as HTMLInputElement,
      { timeout: 8000 },
    );
    expect(tokenField.value).toMatch(/^mcp-tok-/);
    expect(onCreated).toHaveBeenCalledOnce();

    // Done is disabled until the gate is checked.
    const done = screen.getByRole("button", { name: /Done/ }) as HTMLButtonElement;
    expect(done.disabled).toBe(true);
    const gate = screen.getByRole("checkbox") as HTMLInputElement;
    fireEvent.click(gate);
    expect(done.disabled).toBe(false);
  }, 15000);

  it("closes via Cancel from the name step", () => {
    const { onClose } = renderModal();
    fireEvent.click(screen.getByRole("button", { name: /Cancel/ }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("surfaces an error message when the pairing request rejects", async () => {
    // Intercept fetch to fail the create-pairing call. Other endpoints
    // (e.g., login-params) still route through the installed mock.
    const installedFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/v1/mcp/pairings") && init?.method === "POST") {
        return new Response(
          JSON.stringify({ code: "server_error", message: "Synthetic backend failure" }),
          { status: 500, headers: { "content-type": "application/json" } },
        );
      }
      return installedFetch(input, init);
    });

    const { onCreated } = renderModal();

    const labelInput = screen.getByPlaceholderText(/Claude Code on laptop/) as HTMLInputElement;
    fireEvent.input(labelInput, { target: { value: "Failing client" } });
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));

    await waitFor(() =>
      expect(screen.getByPlaceholderText(/Your account passphrase/)).toBeInTheDocument(),
    );
    const passInput = screen.getByPlaceholderText(/Your account passphrase/) as HTMLInputElement;
    fireEvent.input(passInput, { target: { value: "correcthorsebatterystaple" } });
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));

    const errorAlert = await waitFor(() => screen.getByRole("alert"), { timeout: 8000 });
    expect(errorAlert).toHaveTextContent(/Synthetic backend failure/);

    // Modal stays on the passphrase step; no bearer-token reveal.
    expect(screen.queryByTestId("bearer-token-field")).not.toBeInTheDocument();
    expect(onCreated).not.toHaveBeenCalled();
  }, 15000);
});
