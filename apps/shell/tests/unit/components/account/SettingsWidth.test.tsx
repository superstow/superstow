/**
 * Everything in a Settings card spans the card's inner width: the title's
 * description line, the actions and the content. jsdom cannot measure
 * layout, so this checks the cause instead: no element inside a card
 * carries a max-width class.
 */

import { MemoryRouter, Route } from "@solidjs/router";
import { render, screen, waitFor } from "@solidjs/testing-library";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsPanel } from "@/components/account/SettingsPanel";
import { sessionStore } from "@/lib/session";
import { seed } from "../../../support/fake-transport";
import { unlockForTest } from "../../../support/unlock";

beforeEach(async () => {
  sessionStore.signOut();
  seed();
  await unlockForTest();
});

afterEach(() => {
  sessionStore.signOut();
});

function cappedIn(card: Element): string[] {
  return Array.from(card.querySelectorAll("*"))
    .map((el) => el.getAttribute("class") ?? "")
    .filter((cls) => /(^|\s)max-w-/.test(cls));
}

describe("Settings card width", () => {
  it("caps nothing inside any card", async () => {
    render(() => (
      <MemoryRouter>
        <Route path="*" component={() => <SettingsPanel />} />
      </MemoryRouter>
    ));
    // The account cards load last; wait for the last of them.
    await waitFor(
      () => expect(screen.getByRole("heading", { name: "Delete account" })).toBeInTheDocument(),
      {
        timeout: 5000,
      },
    );
    await waitFor(() => expect(screen.getByTestId("connect-agent-guide")).toBeInTheDocument());

    const cards = Array.from(document.querySelectorAll("[data-elevation]"));
    const titled = cards.map((card) => card.querySelector("h3")?.textContent ?? "");
    for (const title of ["Locking", "Agent access", "Bridges", "Import", "Passphrase"]) {
      expect(titled).toContain(title);
    }

    const capped = cards.flatMap((card) =>
      cappedIn(card).map((cls) => `${card.querySelector("h3")?.textContent}: ${cls}`),
    );
    expect(capped).toEqual([]);
  });
});
