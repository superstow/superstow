import { render } from "@solidjs/testing-library";
import { describe, expect, it } from "vitest";
import { EncryptionCue } from "@/components/auth/EncryptionCue";

describe("EncryptionCue", () => {
  it("renders the phrasing verbatim", () => {
    const { container } = render(() => <EncryptionCue />);
    // Normalise whitespace (JSX wraps the text across lines).
    const text = container.textContent?.replace(/\s+/g, " ").trim();
    expect(text).toBe(
      "note text is encrypted on this device before upload, so the server can't read it. titles, folder names and frontmatter are not encrypted yet. your passphrase unlocks the key here, where it lives in memory, and it can't be reset.",
    );
  });

  it("does not claim the server holds only ciphertext", () => {
    // Paths and frontmatter are stored readable until they are sealed too.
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
