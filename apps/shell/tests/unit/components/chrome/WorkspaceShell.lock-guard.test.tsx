/**
 * The lock guard builds `/unlock?return=<here>` from the location, and a `?return=`
 * is sent to the server with whatever the unlock page requests. A bridge's approval
 * secret must not be in it, even if the location still held one.
 */

import { createMemoryHistory, MemoryRouter, Route } from "@solidjs/router";
import { render, waitFor } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { WorkspaceShell } from "@/components/chrome/WorkspaceShell";

const Locked = () => <WorkspaceShell sidebar={null} onLockVault={() => {}} />;

async function guardFrom(url: string): Promise<string> {
  const history = createMemoryHistory();
  history.set({ value: url });
  render(() => (
    <MemoryRouter history={history}>
      <Route path="/connect" component={Locked} />
      <Route path="/settings" component={Locked} />
      <Route path="/unlock" component={() => null} />
    </MemoryRouter>
  ));
  await waitFor(() => expect(history.get()).toContain("/unlock?return="));
  return decodeURIComponent(history.get());
}

describe("the lock guard's return address", () => {
  it("leaves out a bridge's secret", async () => {
    const landed = await guardFrom("/connect?code=KG48S-00QZX#s=7K3QZM9XWD4TPV2R");
    expect(landed).toBe("/unlock?return=/connect?code=KG48S-00QZX");
  });

  it("keeps a link to a section", async () => {
    expect(await guardFrom("/settings#plan")).toBe("/unlock?return=/settings#plan");
  });
});
