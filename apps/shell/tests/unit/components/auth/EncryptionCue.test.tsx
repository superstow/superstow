import { render } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { EncryptionCue } from "@/components/auth/EncryptionCue";

describe("EncryptionCue", () => {
  it("renders the phrasing verbatim", () => {
    const { container } = render(() => <EncryptionCue />);
    // Normalise whitespace (JSX wraps the text across lines).
    const text = container.textContent?.replace(/\s+/g, " ").trim();
    expect(text).toBe(
      "Your notes, their titles, folder names and frontmatter are encrypted on this device before upload, so the server can't read them. Your passphrase unlocks the key here. It stays on this device, encrypted, until you lock or sign out, or your lock time passes with Superstow not in use. Then an open Superstow page removes it soon after, or if none is open, the next one to open does. Anyone with a copy of this browser's profile before then could reach it, so lock or sign out on a shared computer. Your passphrase can't be reset.",
    );
  });

  it("does not claim the server holds only ciphertext", () => {
    // It is not: the server sees sizes, times, counts and access levels.
    const { container } = render(() => <EncryptionCue />);
    expect((container.textContent ?? "").toLowerCase()).not.toContain("only ciphertext");
  });

  it("does not claim the passphrase never leaves the device", () => {
    // That stronger claim is unavailable: login verifies the passphrase
    // server-side against an Argon2id hash, so it is transmitted.
    const { container } = render(() => <EncryptionCue />);
    const text = (container.textContent ?? "").toLowerCase();
    expect(text).not.toContain("never leaves");
    expect(text).not.toContain("passphrase stays");
  });
});
