/**
 * The approval secret a bridge gives this browser, and the code that carries it.
 *
 * A bridge opens `/connect?code=<first half of its code>#s=<secret>`. What follows the `#` is
 * never sent to any server, and the secret authenticates every wrap this browser
 * makes for that bridge, so that the server cannot make one of its own. It stays
 * out of every request: it is taken out of the address before the router starts
 * (the lock guard carries a location's hash into a `?return=` query, and a page's
 * address goes out as a `Referer`), and it is kept in this browser's own storage
 * until the approve, for as long as a request lasts at most.
 *
 * No wasm here: the page's entry runs this before anything else.
 */

const STORAGE_KEY = "superstow-bridge-approval";
/** How long a link's secret is kept: as long as the request it came with lasts. */
const KEPT_MS = 10 * 60_000;
const FINGERPRINT_CHARS = 10;
const SECRET_CHARS = 16;
const CROCKFORD = /^[0-9A-HJKMNP-TV-Z]+$/;

/** A code as typed: case-insensitive, spaces and dashes optional, and the Crockford
 *  look-alikes (I, L as 1; O as 0) folded. */
export function foldCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, "").replace(/[IL]/g, "1").replace(/O/g, "0");
}

export const isApprovalSecret = (secret: string): boolean =>
  secret.length === SECRET_CHARS && CROCKFORD.test(secret);

/** A bridge code alone, as `XXXXX-XXXXX`, or null. The only part ever looked up. */
export function normaliseCode(code: string): string | null {
  const raw = foldCode(code);
  if (raw.length !== FINGERPRINT_CHARS || !CROCKFORD.test(raw)) return null;
  return `${raw.slice(0, 5)}-${raw.slice(5)}`;
}

/** The first half of a bridge code, as `XXXXX`, or null. */
export function normaliseHalf(code: string): string | null {
  const raw = foldCode(code);
  return raw.length === FINGERPRINT_CHARS / 2 && CROCKFORD.test(raw) ? raw : null;
}

/**
 * What a link's `?code=` names, as a link's secret is kept under it: the code's
 * first half, which is all a bridge links, or null.
 *
 * Also the whole code, which bridges from 0.1.0 put in their links, so that
 * those can still be approved. Such a link carries everything the page asks to
 * confirm, so it gets none of the first half's protection: the person types back
 * characters the page already shows. Drop this, and that form of the page, once
 * 0.1.0 is retired.
 */
export function linkKey(code: string): string | null {
  return normaliseHalf(code) ?? normaliseCode(code);
}

/** What a person typed or a link gave: the code, and the secret if it carried one. */
export function parseApprovalCode(
  code: string,
): { readonly fingerprint: string; readonly secret: string | null } | null {
  const raw = foldCode(code);
  const fingerprint = normaliseCode(raw.slice(0, FINGERPRINT_CHARS));
  if (fingerprint === null) return null;
  if (raw.length === FINGERPRINT_CHARS) return { fingerprint, secret: null };
  const secret = raw.slice(FINGERPRINT_CHARS);
  return isApprovalSecret(secret) ? { fingerprint, secret } : null;
}

/** Whether a fragment holds a secret. Any other is a link to a section. */
const holdsSecret = (hash: string) => new URLSearchParams(hash.replace(/^#/, "")).has("s");

/** The secrets links gave, by code, with when each came. */
type Kept = Record<string, { readonly secret: string; readonly at: number }>;

/** What is kept, less anything older than a request lasts; null when the
 *  storage cannot be read at all. */
function readKept(): Kept | null {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "{}");
    const kept: Kept = {};
    if (typeof raw !== "object" || raw === null) return kept;
    const now = Date.now();
    for (const [code, entry] of Object.entries(raw)) {
      const { secret, at } = (entry ?? {}) as { secret?: unknown; at?: unknown };
      if (typeof secret !== "string" || !isApprovalSecret(secret)) continue;
      if (typeof at !== "number" || at > now || now - at > KEPT_MS) continue;
      kept[code] = { secret, at };
    }
    return kept;
  } catch {
    return null;
  }
}

function writeKept(kept: Kept): void {
  try {
    if (Object.keys(kept).length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(kept));
  } catch {
    // Storage refused: the person types the whole code instead.
  }
}

/**
 * Take the secret out of the address, before anything can read it. This tab's
 * history and whatever is built from the location no longer hold it from here on.
 * The browser's own record of visited addresses does, which no page can change.
 *
 * Kept for the whole browser, not for this tab alone. The address left behind
 * still reads as the whole link, so it gets moved on: copied into a tab that is
 * already signed in, or opened in the installed app's window. Those start with
 * none of this tab's session storage, and the approve failed there. Kept only as
 * long as a request lasts, and forgotten at the approve or the deny.
 */
export function captureApprovalLink(): void {
  if (!holdsSecret(window.location.hash)) return;
  const secret = new URLSearchParams(window.location.hash.slice(1)).get("s") ?? "";
  window.history.replaceState(
    window.history.state,
    "",
    window.location.pathname + window.location.search,
  );
  const code = linkKey(new URLSearchParams(window.location.search).get("code") ?? "");
  if (code === null || !isApprovalSecret(secret)) return;
  const kept = readKept();
  if (kept !== null) writeKept({ ...kept, [code]: { secret, at: Date.now() } });
}

/**
 * Now, and at every change of the address that does not load the page: a link pasted
 * into a page already on it changes only the fragment. The browser says so with
 * `popstate` and then `hashchange`. These listeners are added before the router's,
 * so they run first and it never sees the secret.
 */
export function watchApprovalLinks(): void {
  captureApprovalLink();
  window.addEventListener("popstate", captureApprovalLink);
  window.addEventListener("hashchange", captureApprovalLink);
}

/** An address to carry somewhere, without the fragment if it holds a secret. */
export function withoutApprovalSecret(address: string): string {
  const at = address.indexOf("#");
  return at !== -1 && holdsSecret(address.slice(at)) ? address.slice(0, at) : address;
}

/** The secret a link gave for this code, if one did and it is still kept. */
export function approvalSecretFor(fingerprint: string): string | null {
  return readKept()?.[fingerprint]?.secret ?? null;
}

/** Forget the secret a link gave for this code, and any kept too long. */
export function forgetApprovalSecret(fingerprint: string): void {
  const kept = readKept();
  if (kept === null) return;
  const { [fingerprint]: _forgotten, ...rest } = kept;
  writeKept(rest);
}
