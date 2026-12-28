/**
 * The Settings page: agents connect through a bridge, and the idle lock is
 * always offered because a web account always has a passphrase.
 */

import { screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsPanel } from "@/components/account/SettingsPanel";
import { sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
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
  vi.restoreAllMocks();
  sessionStore.signOut();
});

describe("SettingsPanel", () => {
  it("offers agent access and the bridge set-up", async () => {
    renderRouted(() => <SettingsPanel />);
    await waitFor(() => expect(screen.getByTestId("connect-agent-guide")).toBeInTheDocument());
    expect(screen.getAllByText("Agent access").length).toBeGreaterThan(0);
    expect(screen.getByTestId("connect-agent-snippet").textContent).toContain("@superstow/bridge");
  });

  const COMMIT = "0123456789abcdef0123456789abcdef01234567";
  const REPO = "https://github.com/superstow/superstow";
  it.each([
    ["the commit the server runs", async () => COMMIT, `${REPO}/tree/${COMMIT}`],
    ["the repository when the build names no commit", async () => null, REPO],
    ["the repository when the server does not answer", () => Promise.reject(new Error()), REPO],
  ])("offers the source: %s", async (_name, commit, href) => {
    vi.spyOn(transport.server, "commit").mockImplementation(commit);
    renderRouted(() => <SettingsPanel />);
    await waitFor(() =>
      expect(screen.getByRole("link", { name: "Source code" })).toHaveAttribute("href", href),
    );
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
