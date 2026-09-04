/**
 * A minimal W3C WebDriver client.
 *
 * Deliberately dependency-free: the protocol is JSON over HTTP, the surface we
 * need is small, and a driver library would be a build dependency carried for
 * a handful of calls. `scripts/ui/drive.sh` owns the session lifecycle and
 * passes the session URL in, so this only speaks to an already-open session.
 */

const base = process.env.MONDVIEW_UI_SESSION;
if (!base) throw new Error("MONDVIEW_UI_SESSION is not set — run via scripts/ui/drive.sh");

async function send(method: string, path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await res.json()) as { value?: unknown };
  const value = json.value;
  // WebDriver reports failures in the body, not the status line.
  if (value && typeof value === "object" && "error" in value) {
    const err = value as { error: string; message?: string };
    throw new Error(`webdriver ${err.error}: ${err.message ?? ""}`);
  }
  return value;
}

/** Run JS inside the app and return its value. The script body is `return`ed. */
export async function evaluate<T>(script: string): Promise<T> {
  return (await send("POST", "/execute/sync", { script: `return ${script}`, args: [] })) as T;
}

/**
 * Run JS that returns a promise, and get what it resolves to.
 *
 * WebKit's synchronous execute does not await: a promise serialises as `null`,
 * so an async expression appears to succeed and yields nothing. Marshalling
 * through JSON makes the resolution explicit and carries rejections back as
 * errors instead of silence.
 */
export async function evaluateAsync<T>(expression: string): Promise<T> {
  const raw = await evaluate<string>(
    `Promise.resolve(${expression})
       .then((v) => JSON.stringify({ ok: v === undefined ? null : v }))
       .catch((e) => JSON.stringify({ err: String((e && e.message) || e) }))`,
  );
  const parsed = JSON.parse(raw) as { ok?: T; err?: string };
  if (parsed.err !== undefined) throw new Error(`async evaluate failed: ${parsed.err}`);
  return parsed.ok as T;
}

/** Element handle, or null when nothing matches. Does not wait. */
async function findNow(xpath: string): Promise<string | null> {
  try {
    const value = (await send("POST", "/element", { using: "xpath", value: xpath })) as Record<
      string,
      string
    >;
    return Object.values(value)[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * Wait for an element and return its handle.
 *
 * Polls rather than using an implicit timeout: the app is a reactive SPA whose
 * DOM settles asynchronously after IPC calls, and a poll makes the failure
 * message say what was being waited for.
 */
export async function waitFor(xpath: string, timeoutMs = 15_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const handle = await findNow(xpath);
    if (handle) return handle;
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${xpath}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

export async function click(xpath: string): Promise<void> {
  await send("POST", `/element/${await waitFor(xpath)}/click`, {});
}

export async function type(xpath: string, text: string): Promise<void> {
  await send("POST", `/element/${await waitFor(xpath)}/value`, { text });
}

/** The visible text of the whole app, whitespace-collapsed. */
export async function visibleText(): Promise<string> {
  return evaluate<string>('document.body.innerText.replace(/\\s+/g," ").trim()');
}

/**
 * Whatever the app has crashed with, or null.
 *
 * The dev overlay renders a stack into the page, so a crash otherwise surfaces
 * as "timed out waiting for text" — a symptom that points at the wrong thing.
 * A run that fails should say the app died, not that a word never appeared.
 */
export async function crashText(): Promise<string | null> {
  const text = await visibleText();
  const looksLikeACrash =
    /\b(TypeError|ReferenceError|SyntaxError|RangeError)\b/.test(text) || text.includes("Uncaught");
  if (!looksLikeACrash) return null;
  const match = text.match(
    /(TypeError|ReferenceError|SyntaxError|RangeError|Uncaught)[\s\S]{0,220}/,
  );
  return match ? match[0] : text.slice(0, 240);
}

/** Wait until the app's visible text contains `needle`. */
/**
 * Wait until an element is the thing a click at its centre would actually hit.
 *
 * Being present and visible is not the same as being clickable: the shell peels
 * its panes open with a transition, and a click during it lands on whatever is
 * still sliding over the target. WebDriver reports that as "element click
 * intercepted", which reads like a broken selector rather than a race.
 */
export async function waitHittable(selector: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hittable = await evaluate<boolean>(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return false;
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return !!top && (top === el || el.contains(top));
    })()`);
    if (hittable) return;
    if (Date.now() > deadline) {
      throw new Error(`never became clickable within ${timeoutMs}ms: ${selector}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
}

export async function waitForText(needle: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if ((await visibleText()).includes(needle)) return;
    if (Date.now() > deadline) {
      const crash = await crashText();
      if (crash) throw new Error(`the app crashed while waiting for "${needle}":\n${crash}`);
      throw new Error(`timed out waiting for text: ${needle}\nsaw: ${await visibleText()}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

/**
 * Wait until the app has finished booting.
 *
 * A fixed sleep was here, and it was wrong in the way fixed sleeps always are:
 * long enough on an idle machine, too short under load, and the failure looks
 * like the app is broken rather than like the harness was impatient. That
 * misread cost a real debugging session. This waits for the condition instead —
 * the boot probe resolved and the shell painted something.
 */
export async function waitForBoot(timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const crash = await crashText();
    if (crash) throw new Error(`the app crashed while booting:\n${crash}`);
    // The real condition is an *open* vault, not merely painted pixels: the
    // entry screen shows "preparing your vault…" while the key is still being
    // derived, and Argon2id is deliberately slow. Treating any text as "booted"
    // measured the harness's patience rather than the app's readiness.
    const status = await evaluateAsync<{ isUnlocked?: boolean } | null>(
      'window.__TAURI_INTERNALS__ ? window.__TAURI_INTERNALS__.invoke("vault_status") : null',
    ).catch(() => null);
    // Both halves: the vault is open *and* the entry screen has handed over.
    // An open vault behind "preparing your vault…" is a real intermediate state,
    // and checking only the first raced it as soon as opening got slower.
    if (status?.isUnlocked && !(await visibleText()).includes("preparing your vault")) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`the app never finished booting\nsaw: ${await visibleText()}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Wait until the SPA router has landed on `path`. */
export async function waitForRoute(path: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const at = await evaluate<string>("location.pathname");
    if (at === path) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for route ${path}, at ${at}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

/**
 * Call a Tauri command directly, for setting up state the UI cannot yet create.
 *
 * Marshalled as a JSON string rather than returned raw: a command that resolves
 * to `undefined` (any `-> ()` command) makes WebKit's serialiser fail the whole
 * script with "Could not parse script result", which reads as a driver fault
 * rather than a void return. Stringifying also pins the exact wire shape, which
 * is the thing most likely to drift.
 */
export async function invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  return evaluateAsync<T>(
    `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(command)}, ${JSON.stringify(args)})`,
  );
}

/* ── assertions ─────────────────────────────────────────────────────────── */

let failures = 0;
let checks = 0;

export function check(what: string, condition: boolean, detail = ""): void {
  checks += 1;
  if (condition) {
    console.log(`  ok    ${what}`);
  } else {
    failures += 1;
    console.log(`  FAIL  ${what}${detail ? ` — ${detail}` : ""}`);
  }
}

export function report(): never {
  console.log(`\n${checks - failures}/${checks} checks passed`);
  process.exit(failures === 0 ? 0 : 1);
}
