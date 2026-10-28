import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * The page's Content-Security-Policy, written into the built `index.html`.
 *
 * Notes are sealed and opened by the JavaScript this page runs, so the main
 * defence for them is that no other script can run here. The policy allows
 * scripts from this origin only, plus the page's own inline scripts by hash
 * (the theme bootstrap and the route manifest), and WebAssembly for the
 * crypto. No inline script someone manages to inject has a matching hash.
 *
 * It ships in the page as a `<meta>` tag rather than as a server header
 * because the hashes change with every build: the page carries the policy
 * that fits it, wherever it is served. A meta policy cannot set
 * `frame-ancestors`, so framing is refused by the server's headers instead.
 *
 * Styles allow `'unsafe-inline'`: components set inline style attributes, and
 * a style cannot run code. Images allow `data:` (the icon set is CSS data
 * URIs) and `blob:`.
 */

const PAGE = "index.html";
const INLINE_SCRIPT = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
const HEAD_OPEN = /<head[^>]*>/i;

/** `'sha256-...'` sources for every inline script in `html`. */
export function inlineScriptHashes(html: string): string[] {
  const hashes = new Set<string>();
  for (const match of html.matchAll(INLINE_SCRIPT)) {
    const body = match[1] ?? "";
    if (body.trim() === "") continue;
    hashes.add(`'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`);
  }
  return [...hashes];
}

/** The policy for a page with these inline-script hashes. `wsOrigin` is the
 *  realtime origin when the build points it somewhere other than the page's
 *  own origin (which `'self'` already covers). */
export function policyFor(scriptHashes: ReadonlyArray<string>, wsOrigin?: string): string {
  const connect = ["'self'", ...(wsOrigin ? [wsOrigin] : [])];
  return [
    "default-src 'self'",
    `script-src 'self' 'wasm-unsafe-eval' ${scriptHashes.join(" ")}`.trimEnd(),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src ${connect.join(" ")}`,
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
}

/** `html` with the policy as the first thing in `<head>`, so it is in force
 *  before any script in the page is parsed. Throws if there is no `<head>`
 *  or the page already has a policy: neither should ship silently. */
export function withPolicy(html: string, policy: string): string {
  if (/http-equiv=["']?Content-Security-Policy/i.test(html)) {
    throw new Error(`${PAGE} already has a Content-Security-Policy`);
  }
  const head = HEAD_OPEN.exec(html);
  if (!head) throw new Error(`${PAGE} has no <head> to put the policy in`);
  const at = head.index + head[0].length;
  const meta = `<meta http-equiv="Content-Security-Policy" content="${policy.replaceAll('"', "&quot;")}">`;
  return html.slice(0, at) + meta + html.slice(at);
}

/** Write the policy into `<publicDir>/index.html`. Run once the output is
 *  complete and before the service worker is stamped, which hashes the page. */
export async function writePagePolicy(publicDir: string, wsOrigin?: string): Promise<string> {
  const pagePath = join(publicDir, PAGE);
  // The build has already compressed the page without the policy; a stale
  // copy would be served in its place. The server compresses it on the fly.
  await Promise.all([`${pagePath}.gz`, `${pagePath}.br`].map((p) => rm(p, { force: true })));
  const html = await readFile(pagePath, "utf8");
  const policy = policyFor(inlineScriptHashes(html), wsOrigin || undefined);
  await writeFile(pagePath, withPolicy(html, policy));
  return policy;
}
