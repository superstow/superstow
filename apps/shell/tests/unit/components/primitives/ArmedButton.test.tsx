/**
 * The button for a two-click destructive action on one row: it says what it
 * does, turns red to ask for the second click, and says what is under way.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { ArmedButton } from "@/components/primitives/ArmedButton";
import { createArmedAction } from "@/lib/ui/armed-action";

function setup(idleVariant?: "secondary" | "ghost") {
  let finish: () => void = () => {};
  const ran: string[] = [];
  render(() => {
    const action = createArmedAction(
      (id) =>
        new Promise<void>((resolve) => {
          ran.push(id);
          finish = resolve;
        }),
      "Couldn't.",
    );
    return (
      <>
        <ArmedButton
          action={action}
          id="a"
          idleVariant={idleVariant}
          label="Revoke"
          armedLabel="Confirm"
          pendingLabel="Revoking…"
        />
        <button type="button" onClick={() => action.click("b")}>
          arm b
        </button>
      </>
    );
  });
  return { ran, finish: () => finish() };
}

describe("ArmedButton", () => {
  it("rests with its label in the idle variant, small", () => {
    setup();
    const button = screen.getByRole("button", { name: "Revoke" });
    expect(button).toHaveAttribute("data-variant", "secondary");
    expect(button).toHaveAttribute("data-size", "sm");
    expect(button).toBeEnabled();
  });

  it("takes the idle variant it is given", () => {
    setup("ghost");
    expect(screen.getByRole("button", { name: "Revoke" })).toHaveAttribute("data-variant", "ghost");
  });

  it("arms on the first click and runs on the second", async () => {
    const { ran, finish } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Revoke" }));
    const armed = screen.getByRole("button", { name: "Confirm" });
    expect(armed).toHaveAttribute("data-variant", "danger");
    expect(ran).toEqual([]);

    fireEvent.click(armed);
    expect(ran).toEqual(["a"]);
    const pending = screen.getByRole("button", { name: "Revoking…" });
    expect(pending).toBeDisabled();

    finish();
    await waitFor(() => expect(screen.getByRole("button", { name: "Revoke" })).toBeEnabled());
  });

  it("stays at rest while another row is armed", () => {
    setup();
    fireEvent.click(screen.getByRole("button", { name: "arm b" }));
    expect(screen.getByRole("button", { name: "Revoke" })).toHaveAttribute(
      "data-variant",
      "secondary",
    );
  });
});
