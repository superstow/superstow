/**
 * Settings, Account, Passphrase. The transport does the key work (pinned in
 * the web transport suite); this pins the form: it only submits a new
 * passphrase that clears the signup bar and is confirmed, it says how many
 * sessions were signed out, and a wrong current passphrase is named plainly.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ChangePassphraseCard } from "@/components/account/ChangePassphraseCard";
import { ApiErrorResponse } from "@/lib/api/errors";
import { sessionStore } from "@/lib/session";
import { createTabChannel, type TabSignal } from "@/lib/session/other-tabs";
import { transport } from "@/lib/transport";

const STRONG = "tangerine orbit wallpaper kettle";

function type(label: RegExp, value: string) {
  fireEvent.input(screen.getByLabelText(label), { target: { value } });
}

const submit = () => screen.getByRole("button", { name: "Change passphrase" });

afterEach(() => vi.restoreAllMocks());

describe("ChangePassphraseCard", () => {
  it("stays disabled until the new passphrase is strong enough and confirmed", async () => {
    render(() => <ChangePassphraseCard />);
    type(/^Current passphrase/, "the old one here");
    type(/^New passphrase/, "short");
    type(/^Confirm new passphrase/, "short");
    expect(submit()).toBeDisabled();

    type(/^New passphrase/, STRONG);
    type(/^Confirm new passphrase/, `${STRONG}x`);
    expect(screen.getByText("Passphrases don't match.")).toBeInTheDocument();
    expect(submit()).toBeDisabled();

    type(/^Confirm new passphrase/, STRONG);
    await waitFor(() => expect(submit()).toBeEnabled());
  });

  it("refuses a new passphrase equal to the current one", async () => {
    render(() => <ChangePassphraseCard />);
    type(/^Current passphrase/, STRONG);
    type(/^New passphrase/, STRONG);
    type(/^Confirm new passphrase/, STRONG);
    expect(screen.getByText(/same as the current one/)).toBeInTheDocument();
    expect(submit()).toBeDisabled();
  });

  /** The other tabs on this account lock, saying why: their sessions were
   *  signed out, and the key kept for a reload has gone. */
  it("changes it, says how many other sessions were signed out, and locks the other tabs", async () => {
    sessionStore.signIn(null, "ACRN-A");
    onTestFinished(() => sessionStore.signOut());
    const otherTab = createTabChannel();
    onTestFinished(() => otherTab.close());
    const heard: TabSignal[] = [];
    otherTab.hear((signal) => heard.push(signal));
    const change = vi
      .spyOn(transport, "changePassphrase")
      .mockResolvedValue({ revokedSessions: 2 });
    render(() => <ChangePassphraseCard />);
    type(/^Current passphrase/, "the old one here");
    type(/^New passphrase/, STRONG);
    type(/^Confirm new passphrase/, STRONG);
    await waitFor(() => expect(submit()).toBeEnabled());
    fireEvent.click(submit());

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "Passphrase changed. 2 other sessions were signed out.",
      ),
    );
    expect(change).toHaveBeenCalledWith({ current: "the old one here", next: STRONG });
    // The fields are cleared, so the passphrase does not linger on screen.
    expect(screen.getByLabelText(/^New passphrase/)).toHaveValue("");
    await waitFor(() =>
      expect(heard).toEqual([{ kind: "locked", reason: "passphrase", accountId: "ACRN-A" }]),
    );
  });

  it("names a wrong current passphrase", async () => {
    vi.spyOn(transport, "changePassphrase").mockRejectedValue(
      new ApiErrorResponse(401, { code: "not_authenticated", message: "no" }),
    );
    render(() => <ChangePassphraseCard />);
    type(/^Current passphrase/, "not the right one");
    type(/^New passphrase/, STRONG);
    type(/^Confirm new passphrase/, STRONG);
    await waitFor(() => expect(submit()).toBeEnabled());
    fireEvent.click(submit());

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Your current passphrase didn't match."),
    );
  });
});
