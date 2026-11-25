/**
 * Every Settings card's content spans the card's inner width. jsdom cannot
 * measure layout, so this checks the cause instead: no element in a card's
 * content carries a max-width class. Only the card's description line keeps
 * a reading measure.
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

/** The card's parts other than its title block: what the card holds. */
function contentOf(card: Element): Element[] {
  return Array.from(card.children).filter((part) => part.querySelector("h3") === null);
}

function cappedIn(part: Element): string[] {
  return [part, ...Array.from(part.querySelectorAll("*"))]
    .map((el) => el.getAttribute("class") ?? "")
    .filter((cls) => /(^|\s)max-w-/.test(cls));
}

describe("Settings card width", () => {
  it("caps nothing inside any card's content", async () => {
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
      contentOf(card).flatMap((part) =>
        cappedIn(part).map((cls) => `${card.querySelector("h3")?.textContent}: ${cls}`),
      ),
    );
    expect(capped).toEqual([]);
  });
});
