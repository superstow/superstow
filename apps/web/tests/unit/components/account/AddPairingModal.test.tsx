/**
 * Integration test for the Add MCP client pairing flow.
 *
 * Argon2id runs against hash-wasm — same pattern as the signup tests.
 * The mock accepts any base64 wrapped_content_key, so any non-empty
 * passphrase advances the flow.
 *
 * The flow gained a sharing step, shown only when the vault shares nothing
 * with agents. That is the moment opt-in gets explained, and it is worth
 * interrupting for exactly once: pairing a second agent asks nothing, because
 * every pairing sees the same shared set.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddPairingModal } from "@/components/account/AddPairingModal";
import { api } from "@/lib/api/client";
import { install } from "@/lib/api/mock/install";
import { SEED_ACCOUNT_NUMBER } from "@/lib/api/mock/seed";
import { _resetNotesStoreForTests, enableNotesOnClient, refetchNotes } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  (globalThis as { window?: object }).window ??= {};
  (window as unknown as Record<string, unknown>).__mvMockLatency = false;
  sessionStore.signOut();
  await install();
  // The sharing step lists the vault's folders, which come from the notes
  // store rather than from the pairing API.
  _resetNotesStoreForTests();
  enableNotesOnClient();
  refetchNotes();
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
    // Something already shared, so the sharing step is not shown: it exists to
    // explain a decision this vault has already made.
    await api.folders.settings.setAgentReadable("captures", true);
    const { onCreated } = renderModal();

    const labelInput = screen.getByPlaceholderText(/Claude Code on laptop/) as HTMLInputElement;
    fireEvent.input(labelInput, { target: { value: "Test client" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled());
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

  it("explains sharing before the first agent is paired", async () => {
    renderModal();
    const labelInput = screen.getByPlaceholderText(/Claude Code on laptop/) as HTMLInputElement;
    fireEvent.input(labelInput, { target: { value: "Test client" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));

    // The two facts a user needs before deciding: what agents can see, and
    // that they are useful anyway if the answer is nothing.
    const body = await waitFor(() => screen.getByText(/Agents can read the folders you share/i), {
      timeout: 5000,
    });
    expect(body).toBeInTheDocument();
    expect(screen.getByText(/lands in your review queue/i)).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId("sharing-summary").textContent).toMatch(/Nothing shared/i),
    );
  }, 15000);

  it("lets a folder be shared from the pairing flow", async () => {
    renderModal();
    fireEvent.input(screen.getByPlaceholderText(/Claude Code on laptop/), {
      target: { value: "Test client" },
    });
    // Continue waits for the answer to "is anything shared?" before it knows
    // which step comes next.
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));

    const box = await waitFor(() => screen.getByLabelText("captures") as HTMLInputElement, {
      timeout: 5000,
    });
    fireEvent.click(box);

    await waitFor(async () => {
      const listed = await api.folders.settings.list();
      expect(listed.find((s) => s.folder_path === "captures")?.agent_readable).toBe(true);
    });
    await waitFor(() =>
      expect(screen.getByTestId("sharing-summary").textContent).toMatch(/1 folder shared/i),
    );
  }, 15000);

  it("makes a folder for agents without leaving the flow", async () => {
    renderModal();
    fireEvent.input(screen.getByPlaceholderText(/Claude Code on laptop/), {
      target: { value: "Test client" },
    });
    // Continue waits for the answer to "is anything shared?" before it knows
    // which step comes next.
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));

    const input = await waitFor(() => screen.getByPlaceholderText(/agent-inbox/), {
      timeout: 5000,
    });
    fireEvent.input(input, { target: { value: "agent-inbox" } });
    fireEvent.click(screen.getByRole("button", { name: /Create and share/ }));

    await waitFor(async () => {
      const listed = await api.folders.settings.list();
      expect(listed.find((s) => s.folder_path === "agent-inbox")?.agent_readable).toBe(true);
    });
  }, 15000);

  /**
   * Skipping is a first-class outcome. Someone trying the app before deciding
   * has to be able to finish, and an agent that reads nothing can still write.
   */
  it("can be finished without sharing anything", async () => {
    renderModal();
    fireEvent.input(screen.getByPlaceholderText(/Claude Code on laptop/), {
      target: { value: "Test client" },
    });
    // Continue waits for the answer to "is anything shared?" before it knows
    // which step comes next.
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));

    const skip = await waitFor(
      () => screen.getByRole("button", { name: /Continue without sharing/ }),
      { timeout: 5000 },
    );
    fireEvent.click(skip);

    await waitFor(() =>
      expect(screen.getByPlaceholderText(/Your account passphrase/)).toBeInTheDocument(),
    );
    expect(await api.folders.settings.list()).toEqual([]);
  }, 15000);

  it("surfaces an error message when the pairing request rejects", async () => {
    // Already sharing, so this exercises the mint path rather than onboarding.
    await api.folders.settings.setAgentReadable("captures", true);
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
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled());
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
