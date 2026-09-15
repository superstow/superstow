/**
 * Integration test for the Add MCP client pairing flow.
 *
 * The desktop flow has no passphrase step: Rust holds the content key and
 * mints the pairing itself, so Continue submits straight to the reveal. The
 * flow still gained a sharing step, shown only when the vault shares nothing
 * with agents. That is the moment opt-in gets explained, and it is worth
 * interrupting for exactly once: pairing a second agent asks nothing, because
 * every pairing sees the same shared set.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AddPairingModal } from "@/components/account/AddPairingModal";
import { _resetFolderSettingsStoreForTests } from "@/lib/folders/settings-store";
import { _resetNotesStoreForTests } from "@/lib/notes/store";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { install } from "../../../support/fake-engine";
import { failCommand } from "../../../support/invoke-stub";
import { unlockForTest } from "../../../support/unlock";

vi.hoisted(() => {
  // The modal reads import.meta.env.VITE_DESKTOP at module-load to skip the
  // passphrase step on desktop. Stub it before imports so this suite walks
  // the desktop flow — the only flow the IPC transport can complete (its
  // wrapContentKey refuses on principle).
  vi.stubEnv("VITE_DESKTOP", "true");
});

beforeEach(async () => {
  sessionStore.signOut();
  install();
  _resetNotesStoreForTests();
  _resetFolderSettingsStoreForTests();
  // Creating a pairing requires the vault open (the engine wraps keys on mint).
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
  vi.unstubAllEnvs();
});

function renderModal() {
  const onClose = vi.fn();
  const onCreated = vi.fn();
  const utils = render(() => <AddPairingModal open onClose={onClose} onCreated={onCreated} />);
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

  it("advances name → reveal and surfaces the bearer token", async () => {
    // Something already shared, so the sharing step is not shown: it exists to
    // explain a decision this vault has already made.
    await transport.folders.settings.setAgentReadable("captures", true);
    const { onCreated } = renderModal();

    const labelInput = screen.getByPlaceholderText(/Claude Code on laptop/) as HTMLInputElement;
    fireEvent.input(labelInput, { target: { value: "Test client" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));

    // desktop wire: no passphrase step — the engine holds the content key and
    // wraps it in Rust, so Continue submits straight to the reveal.
    const tokenField = await waitFor(
      () => screen.getByTestId("bearer-token-field") as HTMLInputElement,
      { timeout: 8000 },
    );
    expect(screen.queryByPlaceholderText(/Your account passphrase/)).not.toBeInTheDocument();
    // desktop wire: the engine mints `<pairing_id>.<base32>`, not mcp-tok-*.
    expect(tokenField.value).toMatch(/^pair_.+\./);
    expect(onCreated).toHaveBeenCalledOnce();
    // The pairing landed in the engine, not just on screen.
    const listed = await transport.pairings.list();
    expect(listed.some((p) => p.label === "Test client")).toBe(true);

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
      const listed = await transport.folders.settings.list();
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
      const listed = await transport.folders.settings.list();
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

    // desktop wire: no passphrase step — the pairing mints straight away,
    // even though nothing was shared.
    await waitFor(() => expect(screen.getByTestId("bearer-token-field")).toBeInTheDocument(), {
      timeout: 8000,
    });
    expect(await transport.folders.settings.list()).toEqual([]);
  }, 15000);

  it("stays put when the pairing request rejects, without minting", async () => {
    // Already sharing, so this exercises the mint path rather than onboarding.
    await transport.folders.settings.setAgentReadable("captures", true);
    failCommand("create_pairing", "Synthetic backend failure");

    const { onCreated } = renderModal();

    const labelInput = screen.getByPlaceholderText(/Claude Code on laptop/) as HTMLInputElement;
    fireEvent.input(labelInput, { target: { value: "Failing client" } });
    await waitFor(() => expect(screen.getByRole("button", { name: /Continue/ })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }));

    await waitFor(async () => {
      const listed = await transport.pairings.list();
      expect(listed.some((p) => p.label === "Failing client")).toBe(false);
    });
    // Nothing mints, nothing reveals, the modal stays put — and the failure is
    // VISIBLE: the alert renders on the step the mint was launched from.
    expect(screen.queryByTestId("bearer-token-field")).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Claude Code on laptop/)).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/Synthetic backend failure/);
    expect(onCreated).not.toHaveBeenCalled();
  }, 15000);
});
