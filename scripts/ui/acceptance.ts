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
  evaluate,
  invoke,
  report,
  visibleText,
  waitForRoute,
  waitForText,
} from "./webdriver";

const VAULT = process.env.MONDVIEW_UI_VAULT_DIR ?? "(unknown)";

/** Give the boot probe and the first render time to settle. */
await new Promise((r) => setTimeout(r, 5_000));

console.log(`\nvault: ${VAULT}\n`);

/* ── the frictionless first run ─────────────────────────────────────────── */
console.log("first run");

const boot = await invoke<{ hasAccount: boolean; isUnlocked: boolean; accountId: string | null }>(
  "vault_status",
);
check("a vault exists after first launch", boot.hasAccount);
check("it opened without being asked for anything", boot.isUnlocked);
check("the account id reached the webview", !!boot.accountId, JSON.stringify(boot));

const passwordFields = await evaluate<number>(
  'document.querySelectorAll("input[type=password]").length',
);
check("no passphrase was demanded", passwordFields === 0, `${passwordFields} password fields`);

/* ── the shell ──────────────────────────────────────────────────────────── */
console.log("\nshell");

const text = await visibleText();
check(
  "the sidebar rendered",
  text.includes("Trash") && text.includes("Settings"),
  text.slice(0, 160),
);
check("the review queue rendered", /To review \d/.test(text));

/* ── the explorer shows real data ───────────────────────────────────────── */
console.log("\nexplorer");

await invoke("create_note", {
  input: {
    type: "note",
    body: "written by the acceptance run",
    path: "inbox/acceptance.md",
    frontmatter: null,
  },
});
// The tree is driven by a resource; it refetches on the realtime event.
await waitForText("acceptance");
check("a new note appears in the explorer", (await visibleText()).includes("acceptance"));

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

/* ── settings, which used to die on a hosted-only stub ──────────────────── */
console.log("\nsettings");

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

report();
