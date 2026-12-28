/**
 * "Connect an agent" has to say what the setup needs and that agents only see
 * what is shared: with nothing shared, a connected agent sees an empty vault,
 * which looks broken rather than private.
 */

import { fireEvent, render, screen, within } from "@solidjs/testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectAgentGuide } from "@/components/account/ConnectAgentGuide";

afterEach(() => vi.unstubAllGlobals());

describe("ConnectAgentGuide", () => {
  it("states what the bridge needs, including that chat in a web browser can't use it", () => {
    render(() => <ConnectAgentGuide />);
    const needs = screen.getByTestId("connect-agent-needs");
    expect(needs).toHaveTextContent(/Node\.js 18/);
    expect(needs).toHaveTextContent(/AI chat in a web browser can't connect yet/);
    expect(within(needs).getByRole("link", { name: "why not" })).toHaveAttribute(
      "href",
      "/security#web-browser",
    );
  });

  it("copies the prompt for any agent, or the setup of the app picked", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    render(() => <ConnectAgentGuide />);

    fireEvent.click(screen.getByRole("button", { name: "Copy prompt" }));
    expect(writeText).toHaveBeenLastCalledWith(
      expect.stringMatching(
        /^Add Superstow as a local [\s\S]*@superstow\/bridge@\d+\.\d+\.\d+ --server /,
      ),
    );

    for (const [app, starts] of [
      ["Claude Code", "claude mcp add "],
      ["Codex", "codex mcp add "],
      ["Claude Desktop", "{"],
    ] as const) {
      fireEvent.click(screen.getByRole("radio", { name: app }));
      fireEvent.click(screen.getByRole("button", { name: /^Cop(y|ied)$/ }));
      expect(writeText.mock.lastCall?.[0].startsWith(starts)).toBe(true);
    }
  });

  it("raises the share-first step only when nothing is known to be shared", () => {
    const { unmount } = render(() => <ConnectAgentGuide />);
    expect(screen.getByText(/Agents see only what you share/)).toBeInTheDocument();
    expect(screen.queryByRole("note")).toBeNull();
    unmount();
    render(() => <ConnectAgentGuide nothingShared />);
    expect(screen.getByRole("note")).toHaveTextContent(/Nothing is shared yet/);
  });
});
