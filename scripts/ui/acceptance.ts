/**
 * The Phase 3 acceptance, driven against the running app.
 *
 * This is the gate no other test reaches. The Rust tests assert Rust values,
 * the vitest suite stubs `invoke`, and `journey.rs` proves the command chain on
 * one vault — but none of them render anything. The defects that actually
 * stopped this app were invisible to all three: a wire whose casing nobody
 * checked, and eagerly-read domains that were stubbed as hosted-only and took
 * three surfaces down at boot.
 *
 * Where a step drives the UI it says so; where it seeds state through IPC it
 * says that too, because a proposal cannot yet be created from the interface —
 * pairing is later-phase work.
 */

import {
  check,
  click,
  crashText,
  evaluate,
  invoke,
  report,
  type as typeInto,
  visibleText,
  waitFor,
  waitForBoot,
  waitForRoute,
  waitForText,
  waitHittable,
} from "./webdriver";

const VAULT = process.env.REMSTOW_UI_VAULT_DIR ?? "(unknown)";

// Wait for the condition, not the clock: a fixed sleep passes on an idle
// machine and fails under load, and the failure reads as a broken app.
await waitForBoot();

console.log(`\nvault: ${VAULT}\n`);

/* ── the frictionless first run ─────────────────────────────────────────── */
console.log("first run");

const boot = await invoke<{
  hasAccount: boolean;
  isUnlocked: boolean;
  accountId: string | null;
  hasPassphrase: boolean;
}>("vault_status");
check("a vault exists after first launch", boot.hasAccount);
check("it opened without being asked for anything", boot.isUnlocked);
check("the account id reached the webview", !!boot.accountId, JSON.stringify(boot));

const passwordFields = await evaluate<number>(
  'document.querySelectorAll("input[type=password]").length',
);
check("no passphrase was demanded", passwordFields === 0, `${passwordFields} password fields`);

/* ── locking, on a vault that cannot meaningfully be locked ─────────────── */
// This run creates a keyring vault, which re-opens on the next click with no
// secret asked. So there is no lock control to offer and no idle timer to run.
// Only the real app can show this: the unit suites stub `invoke`, so they
// cannot see what Rust actually decided for the vault on disk.
check("the first-run vault has no passphrase door", boot.hasPassphrase === false);

const lockControls = await evaluate<number>(
  'document.querySelectorAll("[data-testid=lock-vault]").length',
);
check(
  "no lock control is offered on a keyring vault",
  lockControls === 0,
  `${lockControls} lock controls`,
);

const idleRefusal = await invoke<unknown>("set_idle_timeout", { minutes: 15 })
  .then(() => null)
  .catch((e: unknown) => e);
check(
  "an idle period is refused on a keyring vault",
  idleRefusal !== null,
  "setting one was accepted, so the app would interrupt a user it cannot protect",
);

/* ── the shell ──────────────────────────────────────────────────────────── */
console.log("\nshell");

const text = await visibleText();
check(
  "the sidebar rendered",
  text.includes("Trash") && text.includes("Settings"),
  text.slice(0, 160),
);
check("the review queue rendered", /To review \d/.test(text));
// A local vault is the free default: there is nothing to top up, and telling
// this audience otherwise is the worst possible first impression.
check(
  "no billing prompt greets a local vault",
  !/top up|preview mode/i.test(text),
  text.slice(0, 200),
);

/* ── the explorer shows real data ───────────────────────────────────────── */
console.log("\nexplorer");

await invoke("create_note", {
  input: {
    body: "written by the acceptance run",
    path: "inbox/acceptance",
    frontmatter: null,
  },
});
// The tree is driven by a resource; it refetches on the realtime event.
await waitForText("acceptance");
check("a new note appears in the explorer", (await visibleText()).includes("acceptance"));

/* ── the notes are files ────────────────────────────────────────────────── */
console.log("\nfiles");

// The whole point. Not "exports to markdown" or "can be backed up" -- the note
// the app just wrote is a markdown file on the disk, in a folder the user
// chose, readable by anything, with no export step in between. Asserted by
// reading the file directly rather than by asking the app, because asking the
// app would only prove the app agrees with itself.
const notesRoot = await invoke<{ path: string; chosen: boolean }>("notes_root");
const notePath = `${notesRoot.path}/inbox/acceptance.md`;
const onDisk = await Bun.file(notePath)
  .text()
  .catch(() => "");
check("the note the app wrote is a file on disk", onDisk.length > 0, notePath);
check(
  "and it is markdown with frontmatter, not a container format",
  onDisk.startsWith("---\n") && onDisk.includes("written by the acceptance run"),
  onDisk.slice(0, 120),
);

// A file put there by anything else is a note, with no import step. This is the
// adoption path: point the app at a folder that already has notes in it.
await Bun.write(
  `${notesRoot.path}/inbox/from another editor.md`,
  "---\ntype: capture\ntags:\n  - external\n---\nwritten without remstow\n",
);
const reindexed = await invoke<{ added: number; known: number }>("reindex_vault");
check(
  "a note written by another tool is picked up",
  reindexed.added === 1,
  JSON.stringify(reindexed),
);
const indexedNotes = await invoke<
  Array<{ note_id: string; path: string | null; frontmatter: Record<string, unknown> }>
>("list_notes", {
  includeDeleted: false,
});
const external = indexedNotes.find((n) => n.path === "inbox/from another editor");
check(
  "and keeps its frontmatter verbatim",
  external?.frontmatter.type === "capture" &&
    JSON.stringify(external?.frontmatter.tags) === JSON.stringify(["external"]),
  JSON.stringify(external),
);

// An edit made in another editor reaches the app, and the note keeps its
// identity rather than being tombstoned and reinvented.
const externalId = external?.note_id ?? "";
await Bun.write(
  `${notesRoot.path}/inbox/from another editor.md`,
  "---\ntype: capture\ntags:\n  - external\n---\nedited somewhere else\n",
);
const afterEdit = await invoke<{ changed: number }>("reindex_vault");
check(
  "an edit made in another editor is noticed",
  afterEdit.changed === 1,
  JSON.stringify(afterEdit),
);
const reread = await invoke<{ body: string }>("read_body", { noteId: externalId });
check(
  "and the app shows what the file says",
  reread.body.includes("edited somewhere else"),
  reread.body,
);

// The watcher: a file that appears while the app is running should reach the
// explorer WITHOUT an unlock or an explicit rescan — that is what makes
// sharing the folder with another editor feel live rather than stale.
await Bun.write(
  `${notesRoot.path}/inbox/watched live.md`,
  "---\ntype: capture\n---\nwritten while the app was open\n",
);
let watched = null;
for (let waited = 0; waited < 10_000; waited += 500) {
  await new Promise((r) => setTimeout(r, 500));
  const notes = await invoke<Array<{ path: string | null }>>("list_notes", {
    includeDeleted: false,
  });
  if (notes.some((n) => n.path === "inbox/watched live")) {
    watched = waited + 500;
    break;
  }
}
check(
  "a file that appears while the app runs is noticed live",
  watched !== null,
  `waited ${watched}ms`,
);

// Moving the file in a file manager moves the note, history and all.
await Bun.write(
  `${notesRoot.path}/inbox/renamed elsewhere.md`,
  "---\ntype: capture\ntags:\n  - external\n---\nedited somewhere else\n",
);
await Bun.file(`${notesRoot.path}/inbox/from another editor.md`).delete();
const afterFileMove = await invoke<{ moved: number }>("reindex_vault");
check(
  "a file moved outside the app moves the note",
  afterFileMove.moved === 1,
  JSON.stringify(afterFileMove),
);
const movedNote = (
  await invoke<Array<{ note_id: string; path: string | null }>>("list_notes", {
    includeDeleted: false,
  })
).find((n) => n.note_id === externalId);
check(
  "and the note keeps its identity rather than being replaced",
  movedNote?.path === "inbox/renamed elsewhere",
  JSON.stringify(movedNote),
);

/* ── the folder lifecycle ───────────────────────────────────────────────── */
console.log("\nfolders");

// Asserted through the app's own IPC bridge rather than the tree, for two
// reasons. The tree uses native HTML5 drag-and-drop, which WebDriver cannot
// synthesise faithfully; and folder operations emit no realtime event, so the
// sidebar only refreshes after a mutation it performed itself. Both clients
// behave that way, so waiting on the DOM here would assert a refresh that does
// not exist rather than the gateway this phase added.
type FolderRow = { folder_path: string; deleted_at: string | null };
const folderPaths = async (includeDeleted: boolean): Promise<string[]> =>
  (await invoke<FolderRow[]>("list_folders", { includeDeleted })).map((f) => f.folder_path);

await invoke("create_folder", { folderPath: "projects" });
await invoke("move_folder", { from: "projects", to: "archive" });
const afterMove = await folderPaths(false);
check(
  "a moved folder lands at its destination and leaves nothing behind",
  afterMove.includes("archive") && !afterMove.includes("projects"),
  JSON.stringify(afterMove),
);

// The conflict guard is a correctness property: merging into an occupied path
// would silently interleave two trees.
await invoke("create_folder", { folderPath: "notes" });
let conflicted = false;
try {
  await invoke("move_folder", { from: "notes", to: "archive" });
} catch {
  conflicted = true;
}
check("moving onto an occupied path is refused", conflicted);

await invoke("delete_folder", { folderPath: "archive" });
check("a deleted folder leaves the live list", !(await folderPaths(false)).includes("archive"));
await invoke("restore_folder", { folderPath: "archive" });
check("a trashed folder can be restored", (await folderPaths(false)).includes("archive"));

await invoke("delete_folder", { folderPath: "archive" });
await invoke("purge_folder", { folderPath: "archive" });
check("a purged folder is gone for good", !(await folderPaths(true)).includes("archive"));

/* ── search reaches inside encrypted bodies ─────────────────────────────── */
console.log("\nsearch");

// The word appears only in the body. The shared FTS index covers path, headings
// and frontmatter, so on the hosted app this note is unfindable by this term —
// the body is ciphertext there. Locally the key is present, which is the whole
// point of the local-first client.
await invoke("create_note", {
  input: {
    body: "a lone kingfisher over the weir",
    path: "inbox/river.md",
    frontmatter: null,
  },
});
const bodyHits = await invoke<Array<{ path: string | null }>>("search_notes", {
  query: "kingfisher",
  limit: 20,
});
check(
  "a word only in a note body is findable",
  bodyHits.some((n) => n.path === "inbox/river.md"),
  JSON.stringify(bodyHits),
);

/* ── settings, which used to die on a hosted-only stub ──────────────────── */
console.log("\nsettings");

// Open the explorer before reaching for anything inside it.
//
// It defaults to tucked, and only un-tucks from a stored preference. The peel
// skin covers the whole window while it is tucked, so the sidebar renders and
// is findable but nothing in it can be clicked -- which is a confusing way to
// fail, because the element is right there.
//
// This used to pass without the step, on a preference left in the developer's
// own profile by using the app. A fresh vault has no such preference, so the
// suite was quietly depending on ambient state outside the vault it creates.
// Discovered when that profile was cleared for unrelated reasons and eight
// checks that had never been exercised on a clean machine started failing.
const explorerWasTucked = await evaluate<boolean>(
  `!!document.querySelector("[aria-label='Show explorer']")`,
);
if (explorerWasTucked) await click("//button[@aria-label='Show explorer']");
// The peel is a transition, so the sidebar is still sliding out from under the
// skin for a moment after the toggle.
await waitHittable(
  "[data-testid=sidebar] [data-testid=nav-settings], [data-testid=sidebar] button",
);
check(
  "the explorer opens from the peel spine",
  await evaluate<boolean>(`!!document.querySelector("[aria-label='Hide explorer']")`),
  explorerWasTucked ? "(was tucked)" : "(already open)",
);

await click("//button[contains(., 'Settings')]");
await waitForRoute("/settings");
await waitForText("Appearance");
const settings = await visibleText();
check(
  "the settings page renders instead of throwing",
  !settings.includes("is not available on the desktop app"),
  settings.slice(0, 200),
);
// The account card resolves over IPC, so it lands after the shell.
await waitForText("ACRN");
check("it shows the local account", (await visibleText()).includes("ACRN"));

/* ── backup ─────────────────────────────────────────────────────────────── */
console.log("\nbackup");

// Exercises the whole local backup path: decrypt every note, build the zip in
// the page, hand it to the webview to save. Silent failure here loses the user's
// only escape route from the app, so it is worth a live check.
//
// NB this writes ~/Downloads/remstow-export.zip, the same file the app itself
// would write. The status line is what is asserted; the file is a side effect.
await click("//button[contains(., 'Download my notes')]");
await waitForText("Exported", 20_000);
check(
  "the vault exports without the server",
  /Exported \d+ note/.test(await visibleText()),
  (await visibleText()).slice(0, 160),
);

/* ── the review loop ────────────────────────────────────────────────────── */
console.log("\nreviewing");

// Seeded through IPC: minting a pairing is later-phase work, so the UI has no
// way to produce a proposal yet. Everything after this is driven.
await invoke<string>("seed_proposal", { body: "what the agent suggests" });

await click("//button[contains(., 'To review')]");
await waitForText("what the agent suggests", 20_000);
const reviewing = await visibleText();
check(
  "the proposal decrypts and renders",
  reviewing.includes("what the agent suggests"),
  reviewing.slice(0, 200),
);

/* ── an agent reaches the vault ─────────────────────────────────────────── */
console.log("\nagents");

const mcpUrl = await invoke<string | null>("mcp_endpoint");
check("the local MCP endpoint is listening", !!mcpUrl, String(mcpUrl));
check("and only on loopback", !!mcpUrl && /^http:\/\/127\.0\.0\.1:/.test(mcpUrl), String(mcpUrl));

// Driven through the UI, not the command: pairing from the app is the path a
// user actually takes, and the Rust command being right says nothing about
// whether the button reaches it. The review queue is on screen by now, so go
// back to where the control lives.
await click("//button[contains(., 'Settings')]");
await waitForRoute("/settings");
await waitForText("MCP CLIENTS", 15_000);
await click("//button[contains(., 'Add MCP client')]");
await waitForText("NAME THIS CLIENT", 10_000);
await typeInto("//input[@id='add-pairing-label']", "acceptance agent");
await click("//button[contains(., 'Continue')]");

// Enabling agents is where opt-in sharing gets explained. Nothing is shared on
// a fresh vault, so this step must appear, and it must be possible to finish
// without sharing: someone trying the app before deciding still has to be able
// to pair, and an agent that reads nothing can still write to the queue.
await waitForText("Agents can read the folders you share", 15_000);
const onboarding = await visibleText();
check(
  "enabling agents explains what they can and cannot see",
  onboarding.includes("lands in your review queue") && onboarding.includes("Nothing shared"),
  onboarding.slice(0, 160),
);
await click("//button[contains(., 'Continue without sharing')]");

await waitForText("shown once", 20_000);
// The token lives in a readonly input's *value*, which never appears in
// innerText — reading the page text finds nothing even when it is on screen.
const bearerFromUi = await evaluate<string>(
  '(document.querySelector("[data-testid=bearer-token-field]") || {}).value || ""',
);
check(
  "a pairing can be minted from the app, and shows its token once",
  /^pair_[A-Za-z0-9]+\.[A-Za-z0-9_-]+$/.test(bearerFromUi),
  bearerFromUi ? "(token present)" : "(no token in the field)",
);
// Dismissing it is a checkbox then Done, not one button: the token is shown
// once, so the UI makes you confirm you have it before letting go.
await click("//input[@type='checkbox']");
await click("//button[contains(., 'Done')]");

const paired = { bearer_token: bearerFromUi ?? "" };

// From this process, which is what an agent is: a separate program on the same
// machine, holding a bearer.
const rpc = async (body: unknown, bearer?: string) => {
  const res = await fetch(mcpUrl as string, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return (await res.json()) as { result?: unknown; error?: { message: string } };
};

const anon = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
check("an unpaired caller is refused", !!anon.error, JSON.stringify(anon).slice(0, 120));

const before = (await invoke<unknown[]>("list_proposals", { status: "pending" })).length;

const proposeInto = (path: string | null) =>
  rpc(
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "propose_note_create",
        arguments: {
          ...(path === null ? {} : { path }),
          body: "proposed by an agent over local MCP",
        },
      },
    },
    paired.bearer_token,
  );

// Nothing is shared on a fresh vault, so proposing into a named folder is
// refused. This is the whole opt-in model reaching the real app, and it is the
// check that caught the tool layer being wired past the boundary.
await proposeInto("inbox/from-an-agent.md");
const afterRefused = await invoke<unknown[]>("list_proposals", { status: "pending" });
check(
  "an agent cannot propose into a folder it was not given",
  afterRefused.length === before,
  `${before} -> ${afterRefused.length}`,
);

// An unfiled proposal is always allowed: it sits in no folder, and a proposal
// is not a read. This is the capture-from-a-phone flow, and it has to work on a
// vault where nothing has been shared.
await proposeInto(null);
const afterUnfiled = await invoke<unknown[]>("list_proposals", { status: "pending" });
check(
  "an agent can still capture into the review queue with nothing shared",
  afterUnfiled.length === before + 1,
  `${before} -> ${afterUnfiled.length}`,
);

// And once the folder is shared, the filed proposal lands.
await invoke("set_folder_agent_readable", { folderPath: "inbox", agentReadable: true });
await proposeInto("inbox/from-an-agent.md");
const after = await invoke<unknown[]>("list_proposals", { status: "pending" });
check(
  "an agent's proposal lands in the review queue once the folder is shared",
  after.length === before + 2,
  `${before} -> ${after.length}`,
);

// A bearer lives in the client's config file in plaintext, so it needs a way to
// stop working and a way to be replaced. Both are driven here because the unit
// tests either assert Rust values or stub the command: only this reaches the
// real engine through the real command and then tries the real endpoint.
const listed =
  await invoke<Array<{ pairing_id: string; expires_at: string | null }>>("list_pairings");
const minted = listed.find((p) => paired.bearer_token.startsWith(`${p.pairing_id}.`));
check(
  "a minted pairing carries an expiry by default",
  !!minted && typeof minted.expires_at === "string",
  JSON.stringify(minted?.expires_at),
);

const rotated = await invoke<{ bearer_token: string }>("remint_pairing", {
  pairingId: minted?.pairing_id,
  ttlDays: 30,
});
check(
  "re-minting returns a different bearer",
  !!rotated.bearer_token && rotated.bearer_token !== paired.bearer_token,
  "(rotated)",
);

const withOld = await rpc(
  { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} },
  paired.bearer_token,
);
check(
  "the old bearer stops working the moment it is rotated",
  !!withOld.error,
  JSON.stringify(withOld).slice(0, 120),
);

const withNew = await rpc(
  { jsonrpc: "2.0", id: 6, method: "tools/list", params: {} },
  rotated.bearer_token,
);
check(
  "the new bearer reaches the same vault",
  !withNew.error && !!withNew.result,
  JSON.stringify(withNew).slice(0, 120),
);

/* ── drafts survive at rest ─────────────────────────────────────────────── */
console.log("\ndrafts");

const draft = {
  proposalId: "prop_acceptance",
  body: "a half-written review",
  frontmatter: { title: "wip" },
  path: null,
  updatedAt: 1_700_000_000_000,
};
await invoke("save_draft", { draft });

// A reload is the honest test of persistence: an in-memory gateway satisfies
// every type and every unit test, and loses the work exactly here.
await evaluate<unknown>("(location.reload(), true)");
await new Promise((r) => setTimeout(r, 7_000));

const reloaded = await invoke<typeof draft | null>("load_draft", {
  proposalId: "prop_acceptance",
});
check(
  "a draft survives a reload",
  reloaded?.body === "a half-written review",
  JSON.stringify(reloaded),
);

// That the file is sealed rather than merely stored is asserted in Rust
// (`what_lands_on_disk_is_not_plaintext`), which can read the vault directory
// directly. Reaching it from here would need a command that exists only to
// expose plaintext, which is not a thing to ship.
await invoke("delete_draft", { proposalId: "prop_acceptance" });
check(
  "a deleted draft is gone",
  (await invoke<unknown>("load_draft", { proposalId: "prop_acceptance" })) === null,
);

/* ── importing a markdown vault ─────────────────────────────────────────── */
console.log("\nimport");

// The path most people arrive by, and the one place a silent failure is worst:
// it touches every note a user owns. It shipped broken -- notes landed unfiled
// and titled by their raw ids -- and every layer below was green, because the
// unit tests' fake store adopted whatever id the caller handed it while the
// real store mints its own. Only driving the real thing sees that.
const importZip = process.env.REMSTOW_UI_IMPORT_ZIP ?? "";
check("an import fixture was built", !!importZip, "REMSTOW_UI_IMPORT_ZIP unset");

await click("//button[contains(., 'Settings')]");
await waitForRoute("/settings");
// Matched by XPath, not by rendered text: these headings are uppercased in CSS,
// so the text on screen and the text in the DOM are not the same string.
await waitFor("//button[contains(., 'Choose .zip')]");

// The picker sits hidden behind a styled button. A native file dialog cannot be
// driven, but handing the input a path is precisely what the dialog does; the
// class is cleared first because a driver will not send keys to a hidden field.
await evaluate<boolean>(`(document.querySelector('input[accept*="zip"]').className = "", true)`);
await typeInto('//input[contains(@accept, "zip")]', importZip);
await click("//button[contains(., 'Import 3 notes')]");
await waitFor("//p[contains(., 'Import complete')]", 30_000);
check(
  "the vault imports",
  await evaluate<boolean>(
    `Array.from(document.querySelectorAll("p")).some((p) => p.textContent.includes("3 notes imported"))`,
  ),
  (await visibleText()).slice(-200),
);

// Read the notes back out of the store, because what the result screen counts
// and what actually landed are different claims.
const imported = await invoke<
  Array<{ note_id: string; path: string | null; frontmatter: Record<string, unknown> }>
>("list_notes", { includeDeleted: false });
const importedPaths = imported.map((n) => n.path);
check(
  "every imported note keeps its folder and filename",
  ["notes/Alpha", "decisions/Pick a db", "inbox/A loose thought"].every((p) =>
    importedPaths.includes(p),
  ),
  JSON.stringify(importedPaths),
);
check(
  "no note arrives unfiled",
  imported.every((n) => n.path !== null),
  JSON.stringify(importedPaths),
);

// The ref has to name a note that exists. Pointing at an id nothing holds is
// exactly the failure that made the whole import unfiled.
const decision = imported.find((n) => n.path === "decisions/Pick a db");
const refId = decision?.frontmatter.project;
check(
  "a wikilink between notes resolves to a real note",
  typeof refId === "string" && imported.some((n) => n.note_id === refId),
  JSON.stringify(decision?.frontmatter),
);

// A crash anywhere along the way can leave earlier checks looking green, so
// the last word is whether the app is still standing.
const crash = await crashText();
check("the app did not crash during the run", crash === null, crash ?? "");

report();
