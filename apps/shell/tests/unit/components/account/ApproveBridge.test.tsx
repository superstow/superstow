/**
 * The approval page: it finds the waiting bridge by a code the person
 * confirms (a code in the address is only a pre-fill), shows when and where
 * the request came from, and approves or denies it. The key checks live in
 * the transport (covered there); this is the screen around them.
 */

import { Route } from "@solidjs/router";
import { fireEvent, screen, waitFor, within } from "@solidjs/testing-library";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BillingSummary, BridgeRequest } from "@/lib/api/types";
import { renderRoutes } from "../../../support/router";

const request: BridgeRequest = {
  request_id: "breq_1",
  public_key: "pk",
  fingerprint: "KG48S-00QZX",
  label: "bridge on laptop",
  created_at: new Date(Date.now() - 3 * 60_000).toISOString(),
  expires_at: new Date(Date.now() + 7 * 60_000).toISOString(),
  source_ip: "203.0.113.0/24",
  from_this_address: true,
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

const freePlan: BillingSummary = {
  enabled: false,
  limits: true,
  plan: "free",
  paid_through_at: null,
  storage_used: 0,
  storage_limit: 1,
  bridges_used: 0,
  bridge_limit: 1,
  payments: [],
};
const billing = { summary: vi.fn(async () => freePlan) };

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>();
  return { ...actual, transport: { ...actual.transport, bridges, billing } };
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
  bridges.find.mockImplementation(async () => request);
  billing.summary.mockClear();
  window.sessionStorage.clear();
  localStorage.clear();
});

/** Confirm a code from the address by typing its last five characters. */
function confirmCode(lastFive: string) {
  fireEvent.input(screen.getByTestId("bridge-code-confirm"), { target: { value: lastFive } });
  fireEvent.click(screen.getByRole("button", { name: "Find" }));
}

describe("ApproveBridge", () => {
  // The link holds the code's first half only. The other half is the check that
  // the link came from the person's own bridge: nothing on the page or in the
  // link can supply it, so a link someone else sent finds nothing.
  it("looks up a linked code only with the five characters the person types from their AI app or terminal", async () => {
    openedByLink("ABCDE");
    renderAt("/connect?code=ABCDE");
    expect(document.body).not.toHaveTextContent(/FGHJK/);
    await new Promise((r) => setTimeout(r, 0));
    expect(bridges.find).not.toHaveBeenCalled();

    // Anything but five characters does not look anything up.
    confirmCode("FGHJ");
    expect(bridges.find).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(/the five characters your AI app shows/);

    confirmCode("fghjk");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    expect(bridges.find).toHaveBeenCalledWith("ABCDE-FGHJK");

    // Age and source sit next to the label, which is the bridge's own claim.
    const found = screen.getByTestId("bridge-found");
    expect(found).toHaveTextContent(/The bridge calls itself .bridge on laptop./);
    expect(screen.getByTestId("bridge-source")).toHaveTextContent(/3 minutes ago/);
    expect(screen.getByTestId("bridge-source")).toHaveTextContent("the network 203.0.113.0/24");
    // It came from this address, so there is nothing more to confirm.
    expect(screen.queryByTestId("bridge-source-warning")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("a request from another address is approved only once the person says they started the bridge", async () => {
    const elsewhere = { ...request, from_this_address: false };
    bridges.find.mockResolvedValue(elsewhere);
    openedByLink("KG48S");
    renderAt("/connect?code=KG48S");
    confirmCode("00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    expect(screen.getByTestId("bridge-source-warning")).toHaveTextContent(/different address/);

    const mine = () => screen.getByRole("checkbox", { name: /I started this bridge myself/ });
    expect(mine()).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
    fireEvent.click(mine());
    expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled();

    // The answer was for that request: a new look asks again.
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    await waitFor(() => expect(mine()).not.toBeChecked());
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(bridges.approve).not.toHaveBeenCalled();

    fireEvent.click(mine());
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByTestId("bridge-approved")).toBeInTheDocument());
    expect(bridges.approve).toHaveBeenCalledWith(elsewhere, SECRET, "bridge on laptop");
  });

  it("finds a confirmed code and approves on request", async () => {
    openedByLink("KG48S");
    renderAt("/connect?code=KG48S");
    confirmCode("00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    expect(bridges.find).toHaveBeenCalledWith("KG48S-00QZX");
    expect(screen.getByText("KG48S-00QZX")).toBeInTheDocument();
    expect(screen.getByText(/private notes stay unreadable/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByTestId("bridge-approved")).toBeInTheDocument());
    expect(bridges.approve).toHaveBeenCalledWith(request, SECRET, "bridge on laptop");
    expect(approvalSecretFor("KG48S")).toBeNull();
  });

  // The page that approves is not always the tab the link opened: the address bar
  // keeps the address without its secret, and that copy gets moved to another
  // tab, or into the installed app's window, before anyone presses Find.
  it("approves from another tab or window of this browser than the one the link opened", async () => {
    openedByLink("KG48S");
    window.sessionStorage.clear();

    renderAt("/connect?code=KG48S");
    confirmCode("00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    await waitFor(() => expect(screen.getByTestId("bridge-approved")).toBeInTheDocument());
    expect(bridges.approve).toHaveBeenCalledWith(request, SECRET, "bridge on laptop");
  });

  it("a confirmation folds look-alikes as the code does: a typed O is a 0", async () => {
    openedByLink("KG48S");
    renderAt("/connect?code=KG48S");
    confirmCode("ooqzx");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    expect(bridges.find).toHaveBeenCalledWith("KG48S-00QZX");
  });

  it("after an approve, says the bridge is connected by its name and what to do next", async () => {
    openedByLink("KG48S");
    renderAt("/connect?code=KG48S");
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
    openedByLink("KG48S");
    renderAt("/connect?code=KG48S");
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
    openedByLink("KG48S");
    renderAt("/connect?code=KG48S");
    confirmCode("00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());

    fireEvent.input(screen.getByLabelText("Name it"), { target: { value: "   " } });

    expect(screen.getByRole("button", { name: "Approve" })).toBeDisabled();
    expect(screen.getByTestId("bridge-name-problem")).toHaveTextContent("Give the bridge a name.");
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(bridges.approve).not.toHaveBeenCalled();
  });

  it("the name field is described by its hint, or by why the name will not do", async () => {
    openedByLink("KG48S");
    renderAt("/connect?code=KG48S");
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

  it("a code from a link that lost its secret looks nothing up, and says how to get the address again", async () => {
    renderAt("/connect?code=KG48S");
    confirmCode("00QZX");

    // The person did open an address, so they are not told to open it.
    expect(screen.getByRole("alert")).toHaveTextContent(/did not get the end of the address/);
    // An agent's bridge printed nothing they can see: their AI app gives it again.
    expect(screen.getByRole("alert")).toHaveTextContent(/ask your AI app again/i);
    expect(bridges.find).not.toHaveBeenCalled();
  });

  // The terminal says "Then type these five characters on the page" and "If the
  // address will not open, type the whole code instead". The page names them the
  // same way, so the person can tell which line goes where.
  it("a page from a link asks for the five characters in the terminal's words, and offers the whole code", () => {
    openedByLink("KG48S");
    renderAt("/connect?code=KG48S");

    const five = screen.getByLabelText("Type the five characters your AI app shows");
    expect(five).toHaveAttribute("data-testid", "bridge-code-confirm");
    expect(five).toHaveAccessibleDescription(/Your AI app shows them in its chat/);
    expect(five).toHaveAccessibleDescription(/type these five characters on the page/);
    expect(five).toHaveAccessibleDescription(/did not start a bridge, close this page/);
    expect(screen.queryByTestId("bridge-code")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Type the whole code instead" }));
    expect(screen.getByLabelText("The whole code your bridge printed")).toHaveValue("");
    expect(screen.queryByTestId("bridge-code-confirm")).toBeNull();
  });

  it("an approve by the whole code typed on a link's page still forgets the link's secret", async () => {
    openedByLink("KG48S");
    renderAt("/connect?code=KG48S");
    fireEvent.click(screen.getByRole("button", { name: "Type the whole code instead" }));
    fireEvent.input(screen.getByTestId("bridge-code"), {
      target: { value: "KG48S-00QZX-7K3Q-ZM9X-WD4T-PV2R" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));

    await waitFor(() => expect(screen.getByTestId("bridge-approved")).toBeInTheDocument());
    expect(approvalSecretFor("KG48S")).toBeNull();
  });

  // Bridges from 0.1.0 link the whole code, but whoever sends a link picks its
  // form: a whole code must not hand the person the five characters to type.
  // It is taken as its first half, and a 0.1.0 terminal shows the rest.
  it("a link with the whole code asks for the last five all the same, and shows none of them", async () => {
    openedByLink("KG48S-00QZX");
    renderAt("/connect?code=KG48S-00QZX");

    expect(screen.getByLabelText("Type the five characters your AI app shows")).toHaveValue("");
    expect(screen.queryByTestId("bridge-code")).toBeNull();
    expect(document.body).not.toHaveTextContent(/00QZX/);
    for (const input of screen.getAllByRole("textbox")) {
      expect((input as HTMLInputElement).value).not.toContain("00QZX");
    }
    fireEvent.click(screen.getByRole("button", { name: "Find" }));
    expect(bridges.find).not.toHaveBeenCalled();

    confirmCode("00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());
    expect(bridges.find).toHaveBeenCalledWith("KG48S-00QZX");
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(screen.getByTestId("bridge-approved")).toBeInTheDocument());
    expect(bridges.approve).toHaveBeenCalledWith(request, SECRET, "bridge on laptop");
    expect(approvalSecretFor("KG48S")).toBeNull();
  });

  it("a page opened with no link still asks for the whole code, and for nothing else", () => {
    renderAt("/connect");
    const code = screen.getByLabelText("The whole code your bridge printed");
    expect(code).toHaveAttribute("placeholder", "XXXXX-XXXXX-XXXX-XXXX-XXXX-XXXX");
    expect(screen.queryByTestId("bridge-code-confirm")).toBeNull();
  });

  it("a deny forgets the secret", async () => {
    openedByLink("KG48S");
    renderAt("/connect?code=KG48S");
    confirmCode("00QZX");
    await waitFor(() => expect(screen.getByTestId("bridge-found")).toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: "Deny" }));

    await waitFor(() => expect(screen.getByText(/Denied/)).toBeInTheDocument());
    expect(approvalSecretFor("KG48S")).toBeNull();
  });

  it("218: a deny that had to disconnect an earlier try says so, not that nothing was connected", async () => {
    bridges.deny.mockResolvedValueOnce("disconnected" as never);
    openedByLink("KG48S");
    renderAt("/connect?code=KG48S");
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

  // The approve would be refused, so the page says so before asking for a code,
  // and where to disconnect the bridge that uses up the plan; room left, nothing.
  it.each([
    [0, 1, false],
    [1, 1, true],
    [3, null, false],
  ])("with %s of %s bridges connected, warns up front: %s", async (used, limit, warns) => {
    billing.summary.mockResolvedValueOnce({ ...freePlan, bridges_used: used, bridge_limit: limit });
    openedByLink("KG48S");
    renderAt("/connect?code=KG48S");
    await waitFor(() => expect(billing.summary).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    const note = screen.queryByTestId("bridge-limit");
    expect(note !== null).toBe(warns);
    if (note) {
      expect(note).toHaveTextContent(/The free plan connects one bridge/);
      expect(within(note).getByRole("link", { name: "Settings, Bridges" })).toHaveAttribute(
        "href",
        "/settings#bridges",
      );
    }
    expect(screen.getByTestId("bridge-code-confirm")).toBeInTheDocument();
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
