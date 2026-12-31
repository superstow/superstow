/**
 * The bridges gateway: finding, approving, denying and disconnecting the
 * bridges a person runs for their agents.
 */

import {
  ApiErrorResponse,
  apiDetail,
  errorText,
  isApiStatus,
  personRefusal,
} from "@/lib/api/errors";
import type { Bridge, BridgeRequest } from "@/lib/api/types";
import { isApprovalSecret, normaliseCode } from "@/lib/bridge-approval";
import { canonicalPublicKey, decodePublicKey, fingerprintOf } from "@/lib/crypto";
import type { ApiClient, SealedVault, SessionState } from "./context";
import { TransportLockedError } from "./errors";
import { alreadyConnected, asApiError, disconnectUnfinished, isListed } from "./sealed-vault";
import type { BridgesGateway } from "./types";

/** A bridge request the server no longer holds as waiting: approved elsewhere,
 *  or expired. Its own words ("no such request") say none of that. */
const REQUEST_GONE =
  "This bridge is no longer waiting to be approved: it was approved already, here or in another tab, or its code expired.";
const isRequestGone = (err: unknown) => isApiStatus(err, 404);

/** The server refused: the bridge was connected to another account before. */
const setUpForAnother = () =>
  personRefusal(
    "This bridge was set up for another superstow account, so it was not connected to this one. To use it with this account, ask your AI app again: it gives the command to run first. If you did not start this bridge, close this page.",
  );

interface BridgesContext {
  readonly api: ApiClient;
  readonly vault: SealedVault;
  readonly state: Pick<SessionState, "unanswered">;
}

export function createBridgesGateway({ api, vault, state }: BridgesContext): BridgesGateway {
  const { unanswered } = state;

  /**
   * Bridges. Approval and revocation both hinge on keys this tab holds: the
   * shared key is sealed to the bridge here, and after a revoke the next one
   * is derived and re-wrapped here, so the server never handles either.
   */
  const bridges: BridgesGateway = {
    // A row the person disconnected, with no DELETE seen to land, says so, for its
    // Retry: it stays that way however long ago the click was.
    list: async () =>
      (await api.bridges.list()).map((b) =>
        vault.gate.isDisconnectUnconfirmed(b.bridge_id)
          ? { ...b, revoke_unconfirmed: true as const }
          : b,
      ),

    async find(code: string): Promise<BridgeRequest | null> {
      const wanted = normaliseCode(code);
      if (wanted === null) return null;
      const found = await api.bridges.find(wanted);
      // Only a request whose public key really has this fingerprint. The
      // server relays the key; if it swapped in its own, the code differs.
      return (
        found.find((r) => {
          const pk = decodePublicKey(r.public_key);
          return pk !== null && fingerprintOf(pk) === wanted;
        }) ?? null
      );
    },

    async approve(request: BridgeRequest, approvalSecret: string, label?: string): Promise<Bridge> {
      const pk = decodePublicKey(request.public_key);
      if (pk === null || fingerprintOf(pk) !== request.fingerprint) {
        throw new Error("This bridge's key does not match its code. Nothing was shared.");
      }
      if (!isApprovalSecret(approvalSecret)) {
        throw new Error("This bridge's approval code is not complete. Nothing was shared.");
      }
      return vault.writing(async (w) => {
        // Chosen here so the pin can name the bridge before the approve is sent.
        const pin = {
          bridge_id: `pair_${crypto.randomUUID().replaceAll("-", "")}`,
          key: canonicalPublicKey(request.public_key),
          auth: approvalSecret,
        };
        // The last POST was answered with a refusal, so it did not land. A failure
        // from here on, on the way to another try or not, leaves it pinned for no
        // bridge. An answer of 5xx or none may land yet, so that pin stays.
        let refused = false;
        try {
          for (let attempt = 1; ; attempt++) {
            // An owed rotation comes before the pin: a rotation drops a pin the
            // server does not list, which it will not until the approve lands. And
            // nothing is pinned if the key may not be wrapped at all.
            await w.readyToWrap();
            // Pinned before the key is sealed to it: a rotation only ever wraps
            // for pins recorded here, under the content key. Pins and versions
            // are not read again before the POST: a rotation from another device
            // gets this a 409, and the next time round reads them both.
            if (!w.isPinned(pin.bridge_id)) await w.pin(pin);
            const sealed = w.wrap(pin);
            refused = false;
            try {
              return await api.bridges.approve(
                request.request_id,
                pin.bridge_id,
                sealed.wrapped,
                sealed.version,
                label,
              );
            } catch (err) {
              refused = err instanceof ApiErrorResponse && err.status < 500;
              if (refused && apiDetail(err, "already_connected") === true) {
                throw alreadyConnected();
              }
              if (refused && apiDetail(err, "other_account") === true) throw setUpForAnother();
              // The key rotated in between: read again and wrap the current one.
              if (!isApiStatus(err, 409) || attempt >= 3) throw err;
              await w.refresh();
            }
          }
        } catch (err) {
          // W2: a refused approve does not stay on the list. A server that lists
          // it after all would get the next wrap, for a key that may be one the
          // person disconnected.
          if (refused) await w.takeBack(pin.bridge_id);
          else if (w.isPinned(pin.bridge_id)) {
            const left = unanswered.get(request.request_id) ?? [];
            unanswered.set(request.request_id, [...left, pin.bridge_id]);
          }
          if (!isRequestGone(err)) throw err;
          // 246: an earlier try from this page that got no answer may be what
          // approved it. Its pin is still on, so the list says which.
          const earlier = unanswered.get(request.request_id) ?? [];
          const listed = earlier.length > 0 ? await api.bridges.list().catch(() => null) : [];
          const connected = listed?.find(
            (b) => b.revoked_at === null && earlier.includes(b.bridge_id),
          );
          if (connected) {
            unanswered.delete(request.request_id);
            return connected;
          }
          throw new Error(
            listed === null
              ? `${REQUEST_GONE} An earlier try from this page got no answer and may have connected it. If it is listed in Settings, Agents, it is connected: disconnect it there if you did not mean to.`
              : `${REQUEST_GONE} Nothing was shared from here. If it is not listed in Settings, Agents, start the bridge again for a new code.`,
          );
        }
      });
    },

    async deny(requestId: string): Promise<"denied" | "disconnected"> {
      // W2: the person refused this bridge. A pin an earlier approve left on comes
      // off: a server that lists it would otherwise get the next wrap. Taking a pin
      // back only reduces sharing, so a document that will not open does not stop
      // it. The server is not told (see the interface).
      const pins = unanswered.get(requestId) ?? [];
      if (pins.length === 0) return "denied";
      await vault.writing(
        async (w) => {
          for (const id of pins) await w.takeBack(id);
        },
        { reduces: true },
      );
      // 218: one of those tries may have landed, and that bridge holds the current
      // shared key. The list says which; each is disconnected, which moves the key.
      const listed = await api.bridges.list().catch(() => null);
      if (listed === null) {
        throw new Error(
          "Denied, but an earlier try to approve this bridge got no answer, and the list of bridges could not be read to check whether it connected. If it is listed in Settings, Agents, disconnect it there.",
        );
      }
      unanswered.delete(requestId);
      const landed = pins.filter((id) => isListed(listed, id));
      for (const id of landed) {
        await bridges.revoke(id).catch((err: unknown) => {
          if (err instanceof TransportLockedError) throw err;
          const why = errorText(err, "");
          throw new Error(
            `Denied, but an earlier try to approve this bridge did connect it.${why ? ` ${why}` : ""}`,
          );
        });
      }
      return landed.length > 0 ? "disconnected" : "denied";
    },

    rename: (bridgeId, label) => api.bridges.rename(bridgeId, label),

    resecureChoices: () => vault.resecureChoices(),

    resecure: (keep) => vault.writing((w) => w.resecure(new Set(keep)), { reduces: true }),

    sharingBlocked: () => vault.sharingBlocked(),

    keyChangeOwed: () => vault.rotationOwed(),

    finishKeyChange: (opts) => vault.finishRotation(opts),

    revoke(bridgeId: string): Promise<void> {
      const owner = vault.gate.owner();
      // A rotation ahead of this in the lock must not wrap for it. Recorded as
      // revoked only once this write holds the lock, so that writes already
      // running do not see it half done. Other tabs learn of it from the record.
      owner.disconnectClicked(bridgeId);
      void vault.syncRecord();
      return vault
        .writing(
          async (w) => {
            // The pin comes off first, rather than trusting the server to stop
            // listing the bridge: the key on the pin is the one this page approved,
            // and a row with no pin never had one. Pins that will not open, or
            // that the day's limit keeps from being written, do not stop the DELETE;
            // the rotation waits for them instead.
            await w.beginRevoke();
            try {
              await api.bridges.revoke(bridgeId);
              w.revokeLanded(bridgeId);
            } catch {
              // A revoke the server says failed may have landed, and one with no
              // answer may land yet. The list can say it went. Anything else leaves
              // it pending: nothing new is shared until a try of the person's lands.
              w.settleRevokes(await api.bridges.list());
            }
            // The revoked bridge holds the current key. Move every shared note to
            // the next one, wrapped for the bridges that remain. Until that lands
            // this page seals nothing under a shared key, and the next write that
            // needs one retries the rotation first.
            try {
              await w.rotateOwed();
            } catch (err) {
              const why = errorText(err, "");
              throw new Error(
                `Disconnected. Moving your shared notes to a new key did not finish${why ? ` (${why})` : ""}; it is retried before anything new is shared.`,
              );
            }
          },
          {
            reduces: true,
            // W5, before any request: no answer from the server, and no document it
            // serves, can undo what the person asked for.
            granted: () => owner.revoke(bridgeId),
          },
        )
        .catch((err: unknown) => {
          // Whatever stopped it, the one thing the person can do is the same.
          if (err instanceof TransportLockedError) throw err;
          if (!owner.pendingRevokes().includes(bridgeId)) throw err;
          throw asApiError(disconnectUnfinished(vault.bridgeName(bridgeId)));
        });
    },
  };

  return bridges;
}
