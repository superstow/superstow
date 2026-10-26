/**
 * The branches of opening a web account's key that the transport suite does
 * not reach: two tabs racing to finish a signup, and a door upload that fails.
 */

import { describe, expect, it, vi } from "vitest";
import { ApiErrorResponse } from "@/lib/api/errors";
import type { CreateKeyWrapRequest, KdfParams, KeyWrap } from "@/lib/api/types";
import { deriveKek, generateContentKey, wrapContentKey } from "@/lib/crypto";
import { MissingKeyWrapError, openContentKey } from "@/lib/transport/web-key";

const KDF: KdfParams = {
  algorithm: "argon2id",
  v: 19,
  t: 2,
  m: 19456,
  p: 1,
  salt: "AAECAwQFBgcICQoLDA0ODw==",
};
const SECRET = { passphrase: "a passphrase", accountId: "ACRN-TEST-0001", kdfParams: KDF };

const conflict = () => new ApiErrorResponse(409, { code: "conflict", message: "has a door" });
const serverError = () => new ApiErrorResponse(500, { code: "server_error", message: "oops" });

async function doorFor(key: Uint8Array): Promise<KeyWrap> {
  const kek = await deriveKek(SECRET.passphrase, KDF);
  return {
    method: "passphrase",
    wrapped_key: wrapContentKey(key, kek, SECRET.accountId),
    kdf_params: KDF,
  };
}

describe("openContentKey", () => {
  it("opens the other tab's door when it finished the signup first", async () => {
    const winnerKey = generateContentKey();
    const winner = await doorFor(winnerKey);
    const listWraps = vi
      .fn<() => Promise<ReadonlyArray<KeyWrap>>>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([winner]);
    const key = await openContentKey(
      {
        listWraps,
        createPassphraseWrap: () => Promise.reject(conflict()),
        hasNotes: async () => false,
      },
      SECRET,
    );
    expect(Array.from(key)).toEqual(Array.from(winnerKey));
  });

  it("retries a door upload that fails on the server, then succeeds", async () => {
    const create = vi
      .fn<(b: CreateKeyWrapRequest) => Promise<void>>()
      .mockRejectedValueOnce(serverError())
      .mockResolvedValueOnce(undefined);
    const key = await openContentKey(
      { listWraps: async () => [], createPassphraseWrap: create, hasNotes: async () => false },
      SECRET,
    );
    expect(create).toHaveBeenCalledTimes(2);
    expect(key).toHaveLength(32);
  });

  it("gives up after a few failures, so the next sign-in can finish it", async () => {
    const create = vi.fn(() => Promise.reject(serverError()));
    await expect(
      openContentKey(
        { listWraps: async () => [], createPassphraseWrap: create, hasNotes: async () => false },
        SECRET,
      ),
    ).rejects.toBeInstanceOf(ApiErrorResponse);
    expect(create).toHaveBeenCalledTimes(3);
  });

  it("does not retry a refusal", async () => {
    const create = vi.fn(() =>
      Promise.reject(new ApiErrorResponse(400, { code: "invalid_input", message: "no" })),
    );
    await expect(
      openContentKey(
        { listWraps: async () => [], createPassphraseWrap: create, hasNotes: async () => false },
        SECRET,
      ),
    ).rejects.toBeInstanceOf(ApiErrorResponse);
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("refuses an account whose only doors it does not know", async () => {
    const create = vi.fn();
    await expect(
      openContentKey(
        {
          // A method this app has never made: the server is not trusted to
          // say there is no way in, so no fresh key is minted over it.
          listWraps: async () => [
            { method: "other" as unknown as "passphrase", wrapped_key: "x", kdf_params: KDF },
          ],
          createPassphraseWrap: create,
          hasNotes: async () => false,
        },
        SECRET,
      ),
    ).rejects.toBeInstanceOf(MissingKeyWrapError);
    expect(create).not.toHaveBeenCalled();
  });
});
