/**
 * The bulk bar floats at the bottom centre, where a toast can also be. A toast
 * over Discard would take the tap, so the bar rises above the room the toast
 * stack claims (`--toast-room`, unset and so zero when no toast shows).
 */

import { render, screen } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { BulkActionBar } from "@/components/reviewing/BulkActionBar";

describe("BulkActionBar", () => {
  it("sits above any toast at the bottom of the screen", () => {
    render(() => <BulkActionBar count={2} onDiscard={() => {}} onClear={() => {}} />);
    expect(screen.getByTestId("bulk-action-bar").style.bottom).toBe(
      "calc(1.5rem + var(--toast-room, 0px))",
    );
  });
});
