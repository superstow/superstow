/**
 * The strength check loads on demand and can be slow or fail. Until it rates
 * what is typed, a long enough passphrase reads as being checked, never as too
 * short, and Continue waits. When it fails to load, the step must say why, and
 * the next keystroke must try again rather than leave the step stuck for the
 * life of the page.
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
  it("never calls a long passphrase too short while it waits for the rating", async () => {
    let answer!: (level: "good") => void;
    rate.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    render(() => <StepPassphrase controller={createSignupState()} />);
    const long = "a".repeat(33);
    fireEvent.input(screen.getByLabelText("Passphrase"), { target: { value: long } });
    fireEvent.input(screen.getByLabelText("Confirm passphrase"), { target: { value: long } });

    const meter = screen.getByRole("img", { name: /Passphrase strength/ });
    expect(meter).not.toHaveAccessibleName(/Too short/);
    expect(meter).toHaveAccessibleName(/Checking/);
    const button = screen.getByRole("button", { name: "Continue" });
    expect(button).toBeDisabled();

    answer("good");
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.getByRole("img", { name: /Passphrase strength/ })).toHaveAccessibleName(/Good/);
  });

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
