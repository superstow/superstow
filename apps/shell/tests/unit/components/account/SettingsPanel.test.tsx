/**
 * The Settings page: agents connect through a bridge, and the idle lock is
 * always offered because a web account always has a passphrase.
 */

import { screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsPanel } from "@/components/account/SettingsPanel";
import { sessionStore } from "@/lib/session";
import { seed } from "../../../support/fake-transport";
import { renderRouted } from "../../../support/router";
import { unlockForTest } from "../../../support/unlock";

// The account panel is covered by its own suite.
vi.mock("@/components/account/AccountPanel", () => ({ AccountPanel: () => null }));

// Settings is only reachable with the vault open.
beforeEach(async () => {
  sessionStore.signOut();
  seed();
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
});

describe("SettingsPanel", () => {
  it("offers agent access and the bridge set-up", async () => {
    renderRouted(() => <SettingsPanel />);
    await waitFor(() => expect(screen.getByTestId("connect-agent-guide")).toBeInTheDocument());
    expect(screen.getAllByText("Agent access").length).toBeGreaterThan(0);
    expect(screen.getByTestId("connect-agent-snippet").textContent).toContain("@superstow/bridge");
  });

  it("offers Forget this device", async () => {
    renderRouted(() => <SettingsPanel />);
    await waitFor(() => expect(screen.getByTestId("forget-device")).toBeInTheDocument());
  });

  it("offers the idle lock", async () => {
    renderRouted(() => <SettingsPanel />);
    await waitFor(() => expect(screen.getByText("Locking")).toBeInTheDocument());
    expect(screen.getByText(/setting for this browser/)).toBeInTheDocument();
  });
});
