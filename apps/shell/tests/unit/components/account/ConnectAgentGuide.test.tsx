/**
 * "Connect an agent" has to say what the setup needs and that agents only see
 * what is shared: with nothing shared, a connected agent sees an empty vault,
 * which looks broken rather than private.
 */

import { render, screen, within } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { ConnectAgentGuide } from "@/components/account/ConnectAgentGuide";
import { BRIDGE_PUBLISHED } from "@/lib/bridges/setup";

describe("ConnectAgentGuide", () => {
  it("states what the bridge needs, including that chat in a web browser can't use it", () => {
    render(() => <ConnectAgentGuide />);
    const needs = screen.getByTestId("connect-agent-needs");
    expect(needs).toHaveTextContent(/Node\.js 18/);
    expect(needs).toHaveTextContent(
      /AI chat in a web browser, such as Claude or ChatGPT on the web, can't connect yet/,
    );
    expect(within(needs).getByRole("link", { name: "why not" })).toHaveAttribute(
      "href",
      "/security#web-browser",
    );
  });

  it("starts on Claude Desktop, the app most people already have", () => {
    render(() => <ConnectAgentGuide />);
    expect(screen.getByTestId("connect-agent-snippet")).toHaveTextContent(/"mcpServers"/);
    expect(screen.getByText(/claude_desktop_config\.json/)).toBeInTheDocument();
  });

  it("mentions sharing quietly when it is not known whether anything is shared", () => {
    render(() => <ConnectAgentGuide />);
    const share = screen.getByTestId("connect-agent-share-first");
    expect(share).toHaveTextContent(/Agents see only what you share/);
    expect(share).not.toHaveAttribute("role", "note");
  });

  it("raises the share-first step when nothing is shared yet", () => {
    render(() => <ConnectAgentGuide nothingShared />);
    const share = screen.getByTestId("connect-agent-share-first");
    expect(share).toHaveAttribute("role", "note");
    expect(share).toHaveTextContent(/Nothing is shared yet/);
  });

  it("says how to build the bridge while the package is unpublished", () => {
    render(() => <ConnectAgentGuide />);
    const note = screen.queryByTestId("connect-agent-from-source");
    if (BRIDGE_PUBLISHED) expect(note).toBeNull();
    else expect(note).toHaveTextContent(/cargo build --release -p superstow-bridge/);
  });
});
