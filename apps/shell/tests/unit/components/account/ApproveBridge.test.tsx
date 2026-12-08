/**
 * The approval page: it finds the waiting bridge by a code the person
 * confirms (a code in the address is only a pre-fill), shows when and where
 * the request came from, and approves or denies it. The key checks live in
 * the transport (covered there); this is the screen around them.
 */

import { Route } from "@solidjs/router";
import { fireEvent, screen, waitFor } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeRequest } from "@/lib/api/types";
import { renderRoutes } from "../../../support/router";

const request: BridgeRequest = {
  request_id: "breq_1",
  public_key: "pk",
  fingerprint: "KG48S-00QZX",
  label: "bridge on laptop",
  created_at: new Date(Date.now() - 3 * 60_000).toISOString(),
  expires_at: new Date(Date.now() + 7 * 60_000).toISOString(),
  source_ip: "203.0.113.0/24",
  from_this_address: false,
};

const bridges = {
  find: vi.fn(async (_code: string): Promise<BridgeRequest | null> => request),
  approve: vi.fn(async (_request: BridgeRequest, _secret: string, label?: string) => ({
    bridge_id: "pair_1",
    label: label ?? request.label,
    public_key: "pk",
    fingerprint: request.fingerprint,
    shared_key_version: 1,
    created_at: "",
    last_used_at: null,
    revoked_at: null,
  })),
  deny: vi.fn(async () => undefined),
  list: vi.fn(async () => []),
  revoke: vi.fn(async () => undefined),
};

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>();
  return { ...actual, transport: { ...actual.transport, bridges } };
});

const { ApproveBridge } = await import("@/components/account/ApproveBridge");
const { approvalSecretFor, captureApprovalLink } = await import("@/lib/bridge-approval");

const SECRET = "7K3QZM9XWD4TPV2R";

/** The page was opened by a bridge's link, and its entry took the secret out. */
function openedByLink(code: string) {
  window.history.replaceState(null, "", `/connect?code=${code}#s=${SECRET}`);
  captureApprovalLink();
  window.history.replaceState(null, "", "/");
}

function renderAt(url: string) {
  return renderRoutes(url, () => <Route path="/connect" component={ApproveBridge} />);
}

beforeEach(() => {
  for (const f of Object.values(bridges)) f.mockClear();
  window.sessionStorage.clear();
  localStorage.clear();
});

/** Confirm a code from the address by typing its last five characters. */
function confirmCode(lastFive: string) {
  fireEvent.input(screen.getByTestId("bridge-code-confirm"), { target: { value: lastFive } });
  fireEvent.click(screen.getByRole("button", { name: "Find" }));
}

describe("ApproveBridge", () => {
  it("does not look up a code from a link until the person confirms it", async () => {
    openedByLink("ABCDE-FGHJK");
    renderAt("/connect?code=ABCDE-FGHJK");
    expect(screen.getByTestId("bridge-code")).toHaveValue("ABCDE-FGHJK");
    await new Promise((r) => setTimeout(r, 0));
    expect(bridges.find).not.toHaveBeenCalled();

    // A wrong confirmation still does not look anything up.
    confirmCode("ZZZZZ");
    expect(bridges.find).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(/last five/);

    confirmCode("fghjk");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    expect(bridges.find).toHaveBeenCalledWith("ABCDE-FGHJK");

    // Age and source sit next to the label, which is the bridge's own claim.
    const found = screen.getByTestId("bridge-found");
    expect(found).toHaveTextContent(/The bridge calls itself .bridge on laptop./);
    expect(screen.getByTestId("bridge-source")).toHaveTextContent(/3 minutes ago/);
    expect(screen.getByTestId("bridge-source")).toHaveTextContent("the network 203.0.113.0/24");
    expect(screen.getByTestId("bridge-source-warning")).toHaveTextContent(/different address/);
  });

  it("says nothing about the address when the request came from this one", async () => {
    bridges.find.mockResolvedValueOnce({ ...request, from_this_address: true });
    openedByLink("KG48S-00QZX");
    renderAt("/connect?code=KG48S-00QZX");
    confirmCode("00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    expect(screen.queryByTestId("bridge-source-warning")).toBeNull();
  });

  it("finds a confirmed code and approves on request", async () => {
    openedByLink("KG48S-00QZX");
    renderAt("/connect?code=KG48S-00QZX");
    confirmCode("00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    expect(bridges.find).toHaveBeenCalledWith("KG48S-00QZX");
    expect(screen.getByText("KG48S-00QZX")).toBeInTheDocument();
    expect(screen.getByText(/private notes stay unreadable/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByTestId("bridge-approved")).toBeInTheDocument());
    expect(bridges.approve).toHaveBeenCalledWith(request, SECRET, "bridge on laptop");
    expect(approvalSecretFor("KG48S-00QZX")).toBeNull();
  });

  // The page that approves is not always the tab the link opened: the address bar
  // keeps the address without its secret, and that copy gets moved to another
  // tab, or into the installed app's window, before anyone presses Find.
  it("approves from another tab or window of this browser than the one the link opened", async () => {
    openedByLink("KG48S-00QZX");
    window.sessionStorage.clear();

    renderAt("/connect?code=KG48S-00QZX");
    confirmCode("00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    await waitFor(() => expect(screen.getByTestId("bridge-approved")).toBeInTheDocument());
    expect(bridges.approve).toHaveBeenCalledWith(request, SECRET, "bridge on laptop");
  });

  it("a confirmation folds look-alikes as the code does: a typed O is a 0", async () => {
    openedByLink("KG48S-00QZX");
    renderAt("/connect?code=KG48S-00QZX");
    confirmCode("ooqzx");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    expect(bridges.find).toHaveBeenCalledWith("KG48S-00QZX");
  });

  it("after an approve, says the bridge is connected by its name and what to do next", async () => {
    openedByLink("KG48S-00QZX");
    renderAt("/connect?code=KG48S-00QZX");
    confirmCode("00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    fireEvent.input(screen.getByLabelText("Name it"), { target: { value: "work laptop" } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    const done = await screen.findByTestId("bridge-approved");
    // The pressed button has gone, so focus moves to the heading, which is what
    // announces the panel: it sits outside the live region, so it is not read twice.
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Bridge connected" }));
    expect(done.closest("[aria-live]")).toBeNull();
    // Named as it is now listed, with the next step and where to find it.
    expect(done).toHaveTextContent(/"work laptop" is connected/);
    expect(done).toHaveTextContent(/Go back to your agent/);
    expect(screen.getByRole("link", { name: /Settings, Bridges/ })).toHaveAttribute(
      "href",
      "/settings#bridges",
    );
    // The form is done with: nothing on the page asks for a code any more.
    expect(screen.queryByTestId("bridge-code")).toBeNull();
    expect(screen.queryByTestId("bridge-code-confirm")).toBeNull();
    expect(screen.queryByRole("button", { name: "Find" })).toBeNull();
  });

  it("names the bridge as the person chooses, starting from the label it asked with", async () => {
    openedByLink("KG48S-00QZX");
    renderAt("/connect?code=KG48S-00QZX");
    confirmCode("00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());

    const name = screen.getByLabelText("Name it");
    expect(name).toHaveValue("bridge on laptop");
    fireEvent.input(name, { target: { value: "  work laptop " } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    await waitFor(() => expect(screen.getByTestId("bridge-approved")).toBeInTheDocument());
    expect(bridges.approve).toHaveBeenCalledWith(request, SECRET, "work laptop");
  });

  it("will not approve under a name the server would refuse, and says why", async () => {
    openedByLink("KG48S-00QZX");
    renderAt("/connect?code=KG48S-00QZX");
    confirmCode("00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());

    fireEvent.input(screen.getByLabelText("Name it"), { target: { value: "   " } });

    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByTestId("bridge-name-problem")).toHaveTextContent("Give the bridge a name.");
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(bridges.approve).not.toHaveBeenCalled();
  });

  it("the name field is described by its hint, or by why the name will not do", async () => {
    openedByLink("KG48S-00QZX");
    renderAt("/connect?code=KG48S-00QZX");
    confirmCode("00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());

    const name = screen.getByLabelText("Name it");
    expect(name).not.toHaveAttribute("aria-invalid", "true");
    expect(name).toHaveAccessibleDescription(/How it is listed in Settings/);

    fireEvent.input(name, { target: { value: "x".repeat(65) } });
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(name).toHaveAccessibleDescription(/64 characters/);
  });

  it("a whole typed code: only the fingerprint is looked up, and the secret goes to the approve", async () => {
    renderAt("/connect");
    fireEvent.input(screen.getByTestId("bridge-code"), {
      target: { value: "kg48s-00qzx-7k3q-zm9x-wd4t-pv2r" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());

    expect(bridges.find).toHaveBeenCalledWith("KG48S-00QZX");
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByTestId("bridge-approved")).toBeInTheDocument());
    expect(bridges.approve).toHaveBeenCalledWith(request, SECRET, "bridge on laptop");
  });

  it("a code from a link that lost its secret looks nothing up, and says to open the address again", async () => {
    renderAt("/connect?code=KG48S-00QZX");
    confirmCode("00QZX");

    // The person did open an address, so they are not told to open it.
    expect(screen.getByRole("alert")).toHaveTextContent(/did not get the end of the address/);
    expect(bridges.find).not.toHaveBeenCalled();
  });

  it("a code from a link reads as whole, and the last five as a check against the person's own bridge", () => {
    openedByLink("KG48S-00QZX");
    renderAt("/connect?code=KG48S-00QZX");

    // Not "the whole code" with a longer pattern beside it: that read as a code
    // missing its end, and the confirm box as the place to finish it.
    const code = screen.getByLabelText("Code from the link");
    expect(code).toHaveValue("KG48S-00QZX");
    expect(code).toHaveAttribute("placeholder", "XXXXX-XXXXX");
    expect(screen.queryByText(/whole code/)).toBeNull();

    // Which of the two codes the bridge printed to take the last five of, and why.
    const confirm = screen.getByLabelText(
      "Last five characters of the short code your bridge printed",
    );
    expect(confirm).toHaveAttribute("data-testid", "bridge-code-confirm");
    expect(confirm).toHaveAccessibleDescription(/your own bridge/);
    expect(confirm).toHaveAccessibleDescription(/did not start a bridge, close this page/);
  });

  it("a page opened with no link still asks for the whole code, and for nothing else", () => {
    renderAt("/connect");
    const code = screen.getByLabelText("The whole code the bridge shows");
    expect(code).toHaveAttribute("placeholder", "XXXXX-XXXXX-XXXX-XXXX-XXXX-XXXX");
    expect(screen.queryByTestId("bridge-code-confirm")).toBeNull();
  });

  it("a deny forgets the secret", async () => {
    openedByLink("KG48S-00QZX");
    renderAt("/connect?code=KG48S-00QZX");
    confirmCode("00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));

    await waitFor(() => expect(screen.getByText(/Denied/)).toBeInTheDocument());
    expect(approvalSecretFor("KG48S-00QZX")).toBeNull();
  });

  it("218: a deny that had to disconnect an earlier try says so, not that nothing was connected", async () => {
    bridges.deny.mockResolvedValueOnce("disconnected" as never);
    openedByLink("KG48S-00QZX");
    renderAt("/connect?code=KG48S-00QZX");
    confirmCode("00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));

    await waitFor(() => expect(screen.getByText(/did connect it/)).toBeInTheDocument());
    expect(screen.queryByText(/Nothing was connected/)).toBeNull();
  });

  it("a link's secret goes only with its own code", async () => {
    openedByLink("ABCDE-FGHJK");
    renderAt("/connect");
    fireEvent.input(screen.getByTestId("bridge-code"), { target: { value: "KG48S-00QZX" } });
    fireEvent.click(screen.getByRole("button", { name: "Find" }));

    expect(screen.getByRole("alert")).toHaveTextContent(/only the first part/);
    expect(bridges.find).not.toHaveBeenCalled();
  });

  it("says so when no bridge waits with that code, and shows a refusal plainly", async () => {
    bridges.find.mockResolvedValueOnce(null);
    renderAt("/connect");
    fireEvent.input(screen.getByTestId("bridge-code"), {
      target: { value: "AAAAA-AAAAA-7K3Q-ZM9X-WD4T-PV2R" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    await waitFor(() => expect(screen.getByText(/No bridge is waiting/)).toBeInTheDocument());

    bridges.approve.mockRejectedValueOnce(new Error("This bridge's key does not match its code."));
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/does not match/));
  });
});
