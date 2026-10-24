/**
 * When the strength check fails to load, Continue stays disabled; the step
 * must say why, and the next keystroke must try again rather than leave the
 * step stuck for the life of the page.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { describe, expect, it, vi } from "vitest";
import { StepPassphrase } from "@/components/signup/StepPassphrase";
import { createSignupState } from "@/lib/signup/state";

const rate = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/passphrase-strength", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/passphrase-strength")>()),
  ratePassphrase: rate,
}));

const STRONG = "tangerine orbit wallpaper kettle";

describe("StepPassphrase strength check", () => {
  it("explains a failed load and recovers on the next keystroke", async () => {
    rate.mockRejectedValueOnce(new Error("chunk failed")).mockResolvedValue("strong");
    render(() => <StepPassphrase controller={createSignupState()} />);
    const input = screen.getByLabelText("Passphrase");

    fireEvent.input(input, { target: { value: STRONG.slice(0, -1) } });
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/strength check/));

    fireEvent.input(input, { target: { value: STRONG } });
    fireEvent.input(screen.getByLabelText("Confirm passphrase"), { target: { value: STRONG } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled());
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
