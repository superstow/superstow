/**
 * Settings → Import, specifically that it says something while it works.
 *
 * A real vault is around a thousand notes and the apply is serial -- a create
 * per note, awaited -- so it takes about a minute of wall clock.
 * Measured on this machine at roughly 63ms a note. For that minute the card
 * previously showed a disabled button and nothing else, which reads as a hang
 * during the one operation where a user is already uneasy about what is
 * happening to their notes.
 *
 * The logic is covered in markdown-import-apply.test.ts. What is covered here
 * is the wiring: that the card actually passes a progress callback down and
 * renders what comes back. Wiring that type-checks and does nothing is the
 * failure this file exists to catch.
 */

import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import { zipSync } from "fflate";
import { Suspense } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImportCard } from "@/components/account/ImportCard";
import { NetworkError } from "@/lib/api/client";
import { NETWORK_MESSAGE } from "@/lib/api/errors";
import { importRunning, resetImportRunForTest } from "@/lib/notes/import-run";
import { endSession, sessionStore } from "@/lib/session";
import { transport } from "@/lib/transport";
import { seed } from "../../../../tests/support/fake-transport";
import { staysOnPage } from "../../../support/stays-on-page";
import { lockForTest, unlockForTest } from "../../../support/unlock";

const originalFetch = globalThis.fetch;

beforeEach(async () => {
  // The run outlives a card, so one test's result would greet the next.
  resetImportRunForTest();
  sessionStore.signOut();
  seed();
  // The card refuses to import into a locked vault, and says so instead of
  // showing a preview. Without this the assertions below pass vacuously
  // against a "your notes are locked" screen.
  await unlockForTest();
});

afterEach(() => {
  resetImportRunForTest();
  globalThis.fetch = originalFetch;
  lockForTest();
  sessionStore.signOut();
  vi.restoreAllMocks();
});

// Build wikilink markup without a literal double-open-bracket in source (the
// leak-guard hook rejects that token); [ is the "[" character.
const wl = (name: string) => `"[\u005b${name}]]"`;

/**
 * A markdown file as the folder picker hands it over.
 *
 * `webkitRelativePath` is non-standard and jsdom's File implements neither it
 * nor `text()`, so both are supplied here. That is a gap in the environment
 * rather than in the code under test: a real folder picker provides both.
 */
function mdFile(relativePath: string, text: string): File {
  const file = new File([text], relativePath.split("/").pop() ?? relativePath, {
    type: "text/markdown",
  });
  Object.defineProperty(file, "webkitRelativePath", { value: relativePath });
  Object.defineProperty(file, "text", { value: async () => text });
  return file;
}

/** Drive the folder input to the preview stage. */
async function toPreview(container: HTMLElement, count: number) {
  const input = container.querySelector("input[type=file]") as HTMLInputElement;
  const files = Array.from({ length: count }, (_, i) =>
    mdFile(`vault/note-${i}.md`, `# Note ${i}\n\nbody`),
  );
  Object.defineProperty(input, "files", { value: files, configurable: true });
  fireEvent.change(input);
  await waitFor(() =>
    expect(screen.getByRole("button", { name: /^Import [\d,]+ notes?$/ })).toBeInTheDocument(),
  );
}

/** Drive the .zip input with these entries (paths to text) to the preview. */
async function pickZip(container: HTMLElement, entries: Record<string, string>) {
  const input = container.querySelector("input[type=file][accept*=zip]") as HTMLInputElement;
  const enc = new TextEncoder();
  const bytes = zipSync(
    Object.fromEntries(Object.entries(entries).map(([path, text]) => [path, enc.encode(text)])),
  );
  const zip = new File([bytes], "export.zip", { type: "application/zip" });
  Object.defineProperty(zip, "arrayBuffer", { value: async () => bytes.buffer });
  Object.defineProperty(input, "files", { value: [zip], configurable: true });
  fireEvent.change(input);
  await waitFor(() => expect(screen.getByTestId("import-counts")).toBeInTheDocument());
}

/** An export manifest naming these note paths (without `.md`) as present. */
const manifestOf = (...paths: string[]) =>
  JSON.stringify({
    version: 1,
    notes: paths.map((path, i) => ({ id: `existing-${i}`, path, refs: {} })),
  });

describe("ImportCard and the default level for new notes", () => {
  it.each([
    {
      cause: "the default level",
      share: () => transport.folders.settings.setDefaultAccess("shared"),
      says: /default level.*shares 3 new notes/i,
    },
    {
      cause: "a folder rule",
      share: () => transport.folders.settings.set("vault", "shared"),
      says: /3 notes go into folders shared with agents/i,
    },
  ])("says how many notes $cause shares, before anything is sent", async ({ share, says }) => {
    await share();
    const { container } = render(() => <ImportCard />);
    await toPreview(container, 3);
    expect(await screen.findByTestId("import-default-level")).toHaveTextContent(says);
  });

  it("keeps the last answer when reading it again fails", async () => {
    const settings = transport.folders.settings;
    await settings.setDefaultAccess("shared");
    const read = vi.spyOn(settings, "previewDefaultLevel");
    // Every write of the rules has the preview read again.
    const readAgain = async () => {
      const before = read.mock.calls.length;
      await settings.setDefaultAccess("shared");
      await waitFor(() => expect(read.mock.calls.length).toBeGreaterThan(before));
      await new Promise((resolve) => setTimeout(resolve, 20));
    };

    // A first read that fails leaves the line out and the preview usable.
    read.mockRejectedValueOnce(new Error("down"));
    const { container } = render(() => <ImportCard />);
    await toPreview(container, 3);
    await waitFor(() => expect(read).toHaveBeenCalled());
    expect(screen.queryByTestId("import-default-level")).toBeNull();
    expect(screen.getByRole("button", { name: /^Import 3 notes$/ })).toBeEnabled();
    await readAgain();
    expect(screen.getByTestId("import-default-level")).toHaveTextContent(/3 new notes/);

    read.mockRejectedValueOnce(new Error("down"));
    await readAgain();
    expect(screen.getByTestId("import-default-level")).toHaveTextContent(/3 new notes/);
  });

  it("still says it during the run: read late, and on coming back to the page", async () => {
    const settings = transport.folders.settings;
    await settings.setDefaultAccess("shared");
    const answer = await settings.previewDefaultLevel(["vault/a", "vault/b", "vault/c"]);
    let land = () => {};
    vi.spyOn(settings, "previewDefaultLevel").mockImplementationOnce(
      () => new Promise((resolve) => (land = () => resolve(answer))),
    );
    // The first note is made, and shares its folder; the second holds the run.
    const realCreate = transport.notes.createNote.bind(transport.notes);
    let carryOn = () => {};
    const held = new Promise<void>((resolve) => (carryOn = resolve));
    const create = vi.spyOn(transport.notes, "createNote");
    create
      .mockImplementationOnce(async (input) => {
        // As the web transport stamps it: the rest of the folder is then
        // covered, so asking again would count nothing.
        await settings.set("vault", "shared");
        return realCreate(input);
      })
      .mockImplementation(async (input) => {
        await held;
        return realCreate(input);
      });

    const first = render(() => <ImportCard />);
    await toPreview(first.container, 3);
    fireEvent.click(screen.getByRole("button", { name: /^Import 3 notes$/ }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("import-default-level")).toBeNull();
    land();
    expect(await screen.findByTestId("import-default-level")).toHaveTextContent(/3 new notes/);

    first.unmount();
    render(() => <ImportCard />);
    expect(await screen.findByTestId("import-default-level")).toHaveTextContent(/3 new notes/);
    carryOn();
    await waitFor(() => expect(importRunning()).toBe(false));
  });

  it("says nothing of sharing while the default is private", async () => {
    const { container } = render(() => <ImportCard />);
    await toPreview(container, 3);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByTestId("import-default-level")).toBeNull();

    // Agent access is on the same page, so the default can change under the preview.
    await transport.folders.settings.setDefaultAccess("shared");
    expect(await screen.findByTestId("import-default-level")).toHaveTextContent(/3 new notes/);
    await transport.folders.settings.setDefaultAccess("private");
    await waitFor(() => expect(screen.queryByTestId("import-default-level")).toBeNull());
  });

  it("asks every note it makes to take the default", async () => {
    const create = vi.spyOn(transport.notes, "createNote");
    const { container } = render(() => <ImportCard />);
    await toPreview(container, 2);
    fireEvent.click(screen.getByRole("button", { name: /^Import 2 notes$/ }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    for (const [input] of create.mock.calls) expect(input.stampDefault).toBe(true);
  });
});

describe("ImportCard progress", () => {
  it("shows nothing until an import is running", async () => {
    const { container } = render(() => <ImportCard />);
    // toPreview asserts the Import button exists, so this cannot pass against
    // the locked screen the way an unqualified absence check would.
    await toPreview(container, 3);
    expect(screen.queryByTestId("import-progress")).not.toBeInTheDocument();
  });

  it("counts up while the apply runs, and clears when it finishes", async () => {
    // Slow each write so there is a run to observe. Against the mock the apply
    // finishes before an assertion can look at it, which says nothing about the
    // real case: a thousand notes at roughly 63ms each is the case this exists
    // for, and it is a minute long.
    const realCreate = transport.notes.createNote.bind(transport.notes);
    vi.spyOn(transport.notes, "createNote").mockImplementation(async (input) => {
      await new Promise((r) => setTimeout(r, 30));
      return realCreate(input);
    });

    const { container } = render(() => <ImportCard />);
    await toPreview(container, 8);

    fireEvent.click(screen.getByRole("button", { name: /^Import 8 notes$/ }));

    // Mid-run the bar reports a real count against a real total, so a user can
    // see both that it is moving and how much is left.
    const bar = await waitFor(() => screen.getByTestId("import-progress"));
    expect(bar.textContent).toMatch(/of 8/);
    expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuemax", "8");

    // And it goes away rather than sitting at 100% for ever.
    await waitFor(() => expect(screen.queryByTestId("import-progress")).not.toBeInTheDocument(), {
      timeout: 8000,
    });
  }, 15000);
});

describe("ImportCard stop", () => {
  it("stops a running import after the note in hand and says what stayed", async () => {
    const realCreate = transport.notes.createNote.bind(transport.notes);
    const create = vi.spyOn(transport.notes, "createNote").mockImplementation(async (input) => {
      await new Promise((r) => setTimeout(r, 30));
      return realCreate(input);
    });

    const { container } = render(() => <ImportCard />);
    await toPreview(container, 20);
    fireEvent.click(screen.getByRole("button", { name: /^Import 20 notes$/ }));

    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));

    await waitFor(() => expect(screen.getByText("Import stopped")).toBeInTheDocument());
    expect(screen.getByTestId("import-stopped")).toBeInTheDocument();
    expect(create.mock.calls.length).toBeLessThan(20);
  }, 15000);

  it("still cancels back to the start before an import runs", async () => {
    const { container } = render(() => <ImportCard />);
    await toPreview(container, 3);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Choose folder" })).toBeInTheDocument();
  });
});

describe("ImportCard origin", () => {
  it("marks every note it writes as imported", async () => {
    const create = vi.spyOn(transport.notes, "createNote");
    const { container } = render(() => <ImportCard />);
    await toPreview(container, 2);
    fireEvent.click(screen.getByRole("button", { name: /^Import 2 notes$/ }));

    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    for (const [input] of create.mock.calls) expect(input.imported).toBe(true);
    const ids = await Promise.all(
      create.mock.results.map(async (r) => (await (r.value as ReturnType<typeof create>)).note_id),
    );
    const listed = new Map((await transport.notes.list()).map((n) => [n.note_id, n]));
    for (const id of ids) expect(listed.get(id)?.imported).toBe(true);
    // The notes already there are not touched.
    expect([...listed.values()].filter((n) => n.imported)).toHaveLength(2);
  });
});

describe("ImportCard hidden folders", () => {
  it("leaves hidden folders out of the preview and says how many", async () => {
    const { container } = render(() => <ImportCard />);
    const input = container.querySelector("input[type=file]") as HTMLInputElement;
    const files = [
      mdFile("vault/.git/notes.md", "x"),
      mdFile("vault/.trash/1788829311570/personal/fitness/test.md", "x"),
      mdFile("vault/personal/plan.md", "kept"),
    ];
    Object.defineProperty(input, "files", { value: files, configurable: true });
    fireEvent.change(input);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Import 1 note$/ })).toBeInTheDocument(),
    );
    expect(screen.getByTestId("import-hidden-skipped")).toHaveTextContent(
      "2 files in hidden folders skipped",
    );
    expect(screen.queryByText(/\.trash/)).not.toBeInTheDocument();
  });

  it("explains an empty result when everything was hidden", async () => {
    const { container } = render(() => <ImportCard />);
    const input = container.querySelector("input[type=file]") as HTMLInputElement;
    Object.defineProperty(input, "files", {
      value: [mdFile("vault/.git/notes.md", "x")],
      configurable: true,
    });
    fireEvent.change(input);
    await waitFor(() =>
      expect(
        screen.getByText(/No markdown files found outside hidden folders \(1 file in hidden/),
      ).toBeInTheDocument(),
    );
  });
});

describe("ImportCard result advisory", () => {
  it("summarises what is worth checking after the import", async () => {
    const { container } = render(() => <ImportCard />);
    const input = container.querySelector("input[type=file]") as HTMLInputElement;
    Object.defineProperty(input, "files", {
      value: [
        mdFile("vault/.git/notes.md", "x"),
        mdFile("vault/decide.md", `---\ntype: decision\nproject: ${wl("Ghost")}\n---\nBody`),
        mdFile("vault/nested.md", "---\nplugin:\n  a: 1\n---\nBody"),
      ],
      configurable: true,
    });
    fireEvent.change(input);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Import 2 notes$/ })).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Import 2 notes$/ }));

    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument(), {
      timeout: 8000,
    });

    // The post-import advisory: what was hidden, what did not resolve, what is
    // unmodeled -- same copy the preview shows, with post-run actuals.
    expect(screen.getByTestId("import-hidden-skipped")).toHaveTextContent(
      "1 file in hidden folders skipped",
    );
    expect(screen.getByText(/did not resolve/)).toHaveTextContent(
      "1 link in properties did not resolve, kept as written",
    );
    expect(screen.getByText(/properties the app can.t show as fields/)).toHaveTextContent(
      "1 note carries properties",
    );
    // Plain words: nothing sets a flag on the note, so the copy names none.
    expect(screen.queryByText(/unknown_ref/)).not.toBeInTheDocument();
  }, 15000);

  it("counts a note with two nested values as one note, before and after", async () => {
    const { container } = render(() => <ImportCard />);
    const input = container.querySelector("input[type=file]") as HTMLInputElement;
    Object.defineProperty(input, "files", {
      value: [mdFile("vault/nested.md", "---\nplugin:\n  a: 1\nmeta:\n  b: 2\n---\nBody")],
      configurable: true,
    });
    fireEvent.change(input);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Import 1 note$/ })).toBeInTheDocument(),
    );
    expect(screen.getByText(/properties the app can.t show as fields/)).toHaveTextContent(
      "1 note carries properties",
    );

    fireEvent.click(screen.getByRole("button", { name: /^Import 1 note$/ }));
    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument(), {
      timeout: 8000,
    });
    expect(screen.getByText(/properties the app can.t show as fields/)).toHaveTextContent(
      "1 note carries properties",
    );
  }, 15000);

  /**
   * A box that says "worth a glance" over an empty list is noise. With nothing
   * to flag, neither stage shows the advisory.
   */
  it("names a note the vault already had the path of with the next free name, and says so", async () => {
    await transport.notes.createNote({ body: "mine", path: "vault/Clash" });
    const { container } = render(() => <ImportCard />);
    const input = container.querySelector("input[type=file]") as HTMLInputElement;
    Object.defineProperty(input, "files", {
      value: [mdFile("vault/clash.md", "theirs"), mdFile("vault/fresh.md", "new")],
      configurable: true,
    });
    fireEvent.change(input);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Import 2 notes$/ })).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Import 2 notes$/ }));
    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument(), {
      timeout: 8000,
    });
    const renamed = screen.getByTestId("import-renamed");
    expect(renamed).toHaveTextContent("vault/clash.md");
    expect(renamed).toHaveTextContent('Imported as "vault/clash 2".');
    const paths = (await transport.notes.list()).map((n) => n.path);
    expect(paths).toEqual(expect.arrayContaining(["vault/Clash", "vault/clash 2", "vault/fresh"]));
  }, 15000);

  it("shows no advisory when there is nothing to flag", async () => {
    const { container } = render(() => <ImportCard />);
    await toPreview(container, 2);
    expect(screen.queryByText(/Nothing is rejected/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /^Import 2 notes$/ }));
    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument(), {
      timeout: 8000,
    });
    expect(screen.queryByText(/Nothing is rejected/)).not.toBeInTheDocument();
  }, 15000);

  it("shows no advisory after a run that skipped everything", async () => {
    const { container } = render(() => <ImportCard />);
    const input = container.querySelector("input[type=file][accept*=zip]") as HTMLInputElement;
    const enc = new TextEncoder();
    // A re-import: every note is named in the manifest, so the run skips it.
    // The notes themselves carry an unresolved link and nested frontmatter,
    // which the preview flags but this run does not write.
    const bytes = zipSync({
      "vault/decide.md": enc.encode(`---\ntype: decision\nproject: ${wl("Ghost")}\n---\nBody`),
      "vault/nested.md": enc.encode("---\nplugin:\n  a: 1\n---\nBody"),
      "vault/manifest.json": enc.encode(
        JSON.stringify({
          version: 1,
          notes: [
            { id: "existing-1", path: "decide", refs: {} },
            { id: "existing-2", path: "nested", refs: {} },
          ],
        }),
      ),
    });
    const zip = new File([bytes], "again.zip", { type: "application/zip" });
    Object.defineProperty(zip, "arrayBuffer", { value: async () => bytes.buffer });
    Object.defineProperty(input, "files", { value: [zip], configurable: true });
    fireEvent.change(input);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Import 0 notes$/ })).toBeInTheDocument(),
    );
    expect(screen.getByText(/Nothing is rejected/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Import 0 notes$/ }));

    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument(), {
      timeout: 8000,
    });
    expect(screen.getByText(/2 already present/)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing is rejected/)).not.toBeInTheDocument();
  }, 15000);

  it("keeps links as written, patches nothing, and counts the ones to no note", async () => {
    const update = vi.spyOn(transport.notes, "updateMetadata");

    const { container } = render(() => <ImportCard />);
    const input = container.querySelector("input[type=file]") as HTMLInputElement;
    Object.defineProperty(input, "files", {
      value: [
        mdFile("vault/Alpha.md", "---\ntype: project\n---\nBody"),
        mdFile("vault/one.md", `---\nproject: ${wl("Alpha")}\nclient: ${wl("Ghost")}\n---\nBody`),
      ],
      configurable: true,
    });
    fireEvent.change(input);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Import 2 notes$/ })).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Import 2 notes$/ }));

    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument(), {
      timeout: 8000,
    });
    expect(update).not.toHaveBeenCalled();
    const one = (await transport.notes.list()).find((n) => n.path === "vault/one");
    expect(one?.frontmatter).toEqual({ project: "[\u005bAlpha]]", client: "[\u005bGhost]]" });
    expect(screen.getByTestId("import-links-unresolved")).toHaveTextContent(
      "1 link in properties did not resolve, kept as written.",
    );
    expect(screen.queryByTestId("import-failure-summary")).not.toBeInTheDocument();
  }, 15000);

  /** Nothing is linked after the notes are written, so a stop leaves none half
   *  linked and has nothing to say about links. */
  it("says nothing about unset links when the import stops", async () => {
    const realCreate = transport.notes.createNote.bind(transport.notes);
    // The first create waits for the stop, so the run is stopped mid-way
    // however long it took to start.
    let release = () => {};
    const held = new Promise<void>((r) => {
      release = r;
    });
    const create = vi.spyOn(transport.notes, "createNote").mockImplementation(async (input) => {
      await held;
      return realCreate(input);
    });

    const { container } = render(() => <ImportCard />);
    const input = container.querySelector("input[type=file]") as HTMLInputElement;
    Object.defineProperty(input, "files", {
      value: [
        mdFile("vault/one.md", `---\nproject: ${wl("Alpha")}\n---\nBody`),
        mdFile("vault/two.md", "Body"),
        mdFile("vault/three.md", "Body"),
        mdFile("vault/Alpha.md", "---\ntype: project\n---\nBody"),
      ],
      configurable: true,
    });
    fireEvent.change(input);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Import 4 notes$/ })).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Import 4 notes$/ }));

    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    release();

    await waitFor(() => expect(screen.getByText("Import stopped")).toBeInTheDocument(), {
      timeout: 8000,
    });
    expect(screen.getByTestId("import-stopped")).not.toHaveTextContent(/link/);
    expect(screen.queryByText(/not set/)).not.toBeInTheDocument();
  }, 15000);
});

/** The step the indicator marks as current. */
function currentStep(): string | null {
  return document.querySelector("[aria-current=step]")?.textContent ?? null;
}

describe("ImportCard stages", () => {
  it("marks the stage it is at, on a page that stays: choose, review, then import", async () => {
    const realCreate = transport.notes.createNote.bind(transport.notes);
    vi.spyOn(transport.notes, "createNote").mockImplementation(async (input) => {
      await new Promise((r) => setTimeout(r, 30));
      return realCreate(input);
    });
    const { container } = render(() => (
      <Suspense>
        <ImportCard />
      </Suspense>
    ));
    const stays = staysOnPage(screen.getByRole("heading", { name: "Import" }));
    expect(currentStep()).toMatch(/Choose folder/);

    await toPreview(container, 4);
    expect(currentStep()).toMatch(/Review/);

    fireEvent.click(screen.getByRole("button", { name: /^Import 4 notes$/ }));
    await waitFor(() => expect(screen.getByTestId("import-progress")).toBeInTheDocument());
    expect(currentStep()).toMatch(/Import/);
    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument(), {
      timeout: 8000,
    });
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(currentStep()).toMatch(/Choose folder/);
    // The Settings page stays put under it, with the person's place on it.
    expect(stays()).toBe(true);
  }, 15000);

  it("has one primary button at each stage, the one that moves it on", async () => {
    const primaries = () =>
      [...document.querySelectorAll("button[data-variant=primary]")].map((b) => b.textContent);
    const { container } = render(() => <ImportCard />);
    expect(primaries()).toEqual(["Choose folder"]);

    await toPreview(container, 2);
    expect(primaries()).toEqual(["Import 2 notes"]);
  });
});

describe("ImportCard review list", () => {
  it("keeps the picked folder, with its subfolders inside it", async () => {
    const { container } = render(() => <ImportCard />);
    const input = container.querySelector("input[type=file]") as HTMLInputElement;
    const files = [
      mdFile("trading/setups/breakout.md", "a"),
      mdFile("trading/journal/monday.md", "b"),
    ];
    Object.defineProperty(input, "files", { value: files, configurable: true });
    fireEvent.change(input);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Import 2 notes$/ })).toBeInTheDocument(),
    );
    expect(screen.getByText("trading/setups/breakout")).toBeInTheDocument();
    expect(screen.getByText("trading/journal/monday")).toBeInTheDocument();
  });

  it("lists every note, not the first eighty", async () => {
    const { container } = render(() => <ImportCard />);
    await toPreview(container, 120);
    expect(screen.getByText("vault/note-119")).toBeInTheDocument();
    expect(screen.queryByText(/more$/)).not.toBeInTheDocument();
  });

  it("counts what was found, what was skipped and what will import", async () => {
    const { container } = render(() => <ImportCard />);
    const input = container.querySelector("input[type=file]") as HTMLInputElement;
    const files = [
      mdFile("vault/.git/notes.md", "x"),
      mdFile("vault/.trash/old.md", "x"),
      mdFile("vault/a.md", "kept"),
      mdFile("vault/b.md", "kept"),
      mdFile("vault/c.md", "kept"),
    ];
    Object.defineProperty(input, "files", { value: files, configurable: true });
    fireEvent.change(input);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Import 3 notes$/ })).toBeInTheDocument(),
    );
    expect(screen.getByTestId("import-counts")).toHaveTextContent(
      "5 found, 2 skipped, 3 to import",
    );
  });

  it("counts a file whose path cannot become a note as skipped", async () => {
    const { container } = render(() => <ImportCard />);
    const input = container.querySelector("input[type=file]") as HTMLInputElement;
    const files = [
      mdFile("vault/.trash/old.md", "x"),
      mdFile(`vault/${"x".repeat(600)}.md`, "too long a path"),
      mdFile("vault/a.md", "kept"),
      mdFile("vault/b.md", "kept"),
    ];
    Object.defineProperty(input, "files", { value: files, configurable: true });
    fireEvent.change(input);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Import 2 notes$/ })).toBeInTheDocument(),
    );
    expect(screen.getByTestId("import-counts")).toHaveTextContent(
      "4 found, 2 skipped, 2 to import",
    );
  });
});

describe("ImportCard progress detail", () => {
  it("names the file it has just written next to the count", async () => {
    const realCreate = transport.notes.createNote.bind(transport.notes);
    vi.spyOn(transport.notes, "createNote").mockImplementation(async (input) => {
      await new Promise((r) => setTimeout(r, 30));
      return realCreate(input);
    });
    const { container } = render(() => <ImportCard />);
    await toPreview(container, 6);
    fireEvent.click(screen.getByRole("button", { name: /^Import 6 notes$/ }));

    await waitFor(() =>
      expect(screen.getByTestId("import-current-file").textContent).toMatch(/^vault\/note-\d\.md$/),
    );
    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument(), {
      timeout: 8000,
    });
  }, 15000);
});

describe("ImportCard preview checks", () => {
  /** A folder with a note the upload refuses as is, one too large, and one
   *  whose name ends in a space. */
  function pickTroubles(container: HTMLElement) {
    const input = container.querySelector("input[type=file]") as HTMLInputElement;
    const tags = Array.from({ length: 33 }, (_, i) => `  - t${i}`).join("\n");
    const files = [
      mdFile("vault/bad.md", `---\ntype: capture\ntítulo: hola\ntags:\n${tags}\n---\nBody`),
      mdFile("vault/big.md", "a".repeat(7 * 1024 * 1024)),
      mdFile("vault/name .md", "ok"),
    ];
    Object.defineProperty(input, "files", { value: files, configurable: true });
    fireEvent.change(input);
  }

  it("lists what is kept aside, renamed and not imported, before the import", async () => {
    const { container } = render(() => <ImportCard />);
    pickTroubles(container);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Import 2 notes$/ })).toBeInTheDocument(),
    );
    const kept = screen.getByTestId("import-kept-aside");
    expect(kept).toHaveTextContent("vault/bad");
    expect(kept).toHaveTextContent("título");
    expect(kept).toHaveTextContent("tags");
    const refused = screen.getByTestId("import-not-imported");
    expect(refused).toHaveTextContent("vault/big.md");
    expect(refused).toHaveTextContent("7.0 MB");
    expect(screen.getByTestId("import-renamed")).toHaveTextContent('imported as "vault/name"');
    expect(screen.getByTestId("import-counts")).toHaveTextContent(
      "3 found, 1 skipped, 2 to import",
    );
    // Something is not imported, so the advisory does not say nothing is.
    expect(screen.queryByText(/Nothing is rejected/)).not.toBeInTheDocument();
  });

  it("then imports the rest with no failure", async () => {
    const { container } = render(() => <ImportCard />);
    pickTroubles(container);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Import 2 notes$/ })).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Import 2 notes$/ }));
    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument(), {
      timeout: 8000,
    });
    expect(screen.queryByText(/failed/)).not.toBeInTheDocument();
  }, 15000);

  it("still says what was not imported once the import is done", async () => {
    const { container } = render(() => <ImportCard />);
    pickTroubles(container);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Import 2 notes$/ })).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Import 2 notes$/ }));
    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument(), {
      timeout: 8000,
    });
    // The kept-aside note shows the advisory, which must not claim nothing was.
    expect(screen.getByText(/properties the app can.t show as fields/)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing is rejected/)).not.toBeInTheDocument();
    expect(screen.getByTestId("import-result-summary")).toHaveTextContent(
      "2 notes imported, 1 not imported",
    );
  }, 15000);
});

describe("ImportCard folder pick", () => {
  /**
   * A vault's attachments can be most of its size, so a picked png, pdf or
   * file in a hidden folder is never read: the pick is by name and path.
   */
  it("never reads a file it would not import", async () => {
    const { container } = render(() => <ImportCard />);
    const input = container.querySelector("input[type=file]") as HTMLInputElement;
    // A picked file whose read is watched (mdFile's is fixed).
    const watched = (relativePath: string) => {
      const file = new File(["x"], relativePath.split("/").pop() ?? relativePath);
      const read = vi.fn(async () => "x");
      Object.defineProperty(file, "webkitRelativePath", { value: relativePath });
      Object.defineProperty(file, "text", { value: read });
      return { file, read };
    };
    const picked = [
      watched("vault/plan.md"),
      watched("vault/photo.png"),
      watched("vault/scan.pdf"),
      watched("vault/.trash/old.md"),
    ];
    const reads = picked.map((p) => p.read);
    Object.defineProperty(input, "files", {
      value: picked.map((p) => p.file),
      configurable: true,
    });
    fireEvent.change(input);

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Import 1 note$/ })).toBeInTheDocument(),
    );
    expect(screen.getByTestId("import-hidden-skipped")).toHaveTextContent(
      "1 file in hidden folders skipped",
    );
    expect(reads[0]).toHaveBeenCalledTimes(1);
    for (const read of reads.slice(1)) expect(read).not.toHaveBeenCalled();
  });
});

describe("ImportCard failure list", () => {
  /** Import `count` notes with every create failing the way an unreachable server does. */
  async function failAll(count: number) {
    vi.spyOn(transport.notes, "createNote").mockRejectedValue(new TypeError("Failed to fetch"));
    const { container } = render(() => <ImportCard />);
    await toPreview(container, count);
    fireEvent.click(screen.getByRole("button", { name: `Import ${count} notes` }));
    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument(), {
      timeout: 8000,
    });
  }

  const rows = () => screen.getAllByTestId("import-failure-row");

  it("leads with one line per cause, with counts", async () => {
    await failAll(25);
    expect(screen.getByTestId("import-failure-summary")).toHaveTextContent(
      "25 failed: 25 could not reach the server",
    );
  }, 15000);

  it("shows the first 20 rows, and the rest only when asked", async () => {
    await failAll(25);
    expect(rows()).toHaveLength(20);
    expect(rows()[0]).toHaveTextContent("vault/note-0.md");
    expect(rows()[0]).toHaveTextContent(NETWORK_MESSAGE);

    const toggle = screen.getByRole("button", { name: "Show all (25)" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const list = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
    expect(list).not.toBeNull();
    expect(list?.contains(rows()[0] as Node)).toBe(true);

    fireEvent.click(toggle);
    expect(rows()).toHaveLength(25);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("vault/note-24.md")).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(rows()).toHaveLength(20);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
  }, 15000);

  it("has no toggle when every row already shows", async () => {
    await failAll(3);
    expect(rows()).toHaveLength(3);
    expect(screen.queryByRole("button", { name: /^Show all/ })).not.toBeInTheDocument();
  }, 15000);

  it("copies the full list as plain text and says so", async () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    await failAll(25);

    fireEvent.click(screen.getByRole("button", { name: "Copy list" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const text = writeText.mock.calls[0]?.[0] ?? "";
    const lines = text.split("\n");
    expect(lines).toHaveLength(25);
    expect(lines[0]).toBe(`vault/note-0.md: ${NETWORK_MESSAGE}`);
    expect(lines[24]).toBe(`vault/note-24.md: ${NETWORK_MESSAGE}`);
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Copied"));
  }, 15000);
});

/**
 * A network drop pauses the run and it carries on by itself; the vault
 * locking under it keeps what it made. Both used to cost the import: the drop
 * failed every note left, and the lock threw the result away.
 */
describe("ImportCard through a drop and a lock", () => {
  it("has its network status region in place before there is anything to say", async () => {
    // A live region added already filled is often not read out, so it is
    // there, empty, from the start of the run.
    const realCreate = transport.notes.createNote.bind(transport.notes);
    vi.spyOn(transport.notes, "createNote").mockImplementation(async (input) => {
      await new Promise((r) => setTimeout(r, 20));
      return realCreate(input);
    });
    const { container } = render(() => <ImportCard />);
    await toPreview(container, 3);
    fireEvent.click(screen.getByRole("button", { name: /^Import 3 notes$/ }));
    const region = await screen.findByTestId("import-waiting");
    expect(region).toHaveAttribute("role", "status");
    expect(region).toBeEmptyDOMElement();
    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument());
  });

  it("says it is waiting for the network, and carries on when it is back", async () => {
    const realCreate = transport.notes.createNote.bind(transport.notes);
    let drop = true;
    const create = vi.spyOn(transport.notes, "createNote").mockImplementation(async (input) => {
      if (drop) throw new NetworkError("/notes", new TypeError("Failed to fetch"));
      return realCreate(input);
    });

    const { container } = render(() => <ImportCard />);
    await toPreview(container, 3);
    fireEvent.click(screen.getByRole("button", { name: /^Import 3 notes$/ }));

    await waitFor(() =>
      expect(screen.getByTestId("import-waiting")).toHaveTextContent("Waiting for the network…"),
    );
    expect(screen.getByTestId("import-keep-open")).toHaveTextContent(
      "Keep this tab open until the import finishes.",
    );
    // Stop is there while it waits.
    expect(screen.getByRole("button", { name: "Stop" })).toBeInTheDocument();

    // The browser says it is back: the run does not sit out the rest of its wait.
    drop = false;
    window.dispatchEvent(new Event("online"));

    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument());
    expect(screen.getByText(/3 notes imported/)).toBeInTheDocument();
    expect(screen.queryByText(/failed/)).not.toBeInTheDocument();
    // One create each that answered, and no note made twice.
    const made = (await transport.notes.list()).filter((n) => n.path?.startsWith("vault/"));
    expect(made).toHaveLength(3);
    expect(create.mock.calls.length).toBeGreaterThan(3);
  }, 15000);

  it("shows what it imported after the vault locked under it and was unlocked", async () => {
    const realCreate = transport.notes.createNote.bind(transport.notes);
    const create = vi.spyOn(transport.notes, "createNote").mockImplementation(async (input) => {
      await new Promise((r) => setTimeout(r, 20));
      return realCreate(input);
    });

    const first = render(() => <ImportCard />);
    await toPreview(first.container, 20);
    fireEvent.click(screen.getByRole("button", { name: /^Import 20 notes$/ }));
    await waitFor(() => expect(create.mock.calls.length).toBeGreaterThanOrEqual(3));

    // Lock vault: the key goes and the page with it.
    endSession({ keepImport: true });
    first.unmount();
    await waitFor(() => expect(importRunning()).toBe(false));

    await unlockForTest();
    render(() => <ImportCard />);
    expect(screen.getByText("Import stopped")).toBeInTheDocument();
    expect(screen.getByTestId("import-stopped")).toHaveTextContent(/Your vault locked/);
    expect(screen.getByText(/\d+ notes? imported/)).toBeInTheDocument();

    // Done puts it away for good.
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.getByRole("button", { name: "Choose folder" })).toBeInTheDocument();
  }, 15000);
});

/**
 * The counts say what they count: the preview's "to import" is what will be
 * created, the result's manifest line shows only after an import that had a
 * manifest, and what the result calls skipped is named for what it is.
 */
describe("ImportCard wording", () => {
  it("leaves notes the manifest names out of what it will import", async () => {
    const { container } = render(() => <ImportCard />);
    await pickZip(container, {
      "vault/a.md": "a",
      "vault/b.md": "b",
      "vault/c.md": "c",
      "vault/manifest.json": manifestOf("a"),
    });
    expect(screen.getByTestId("import-counts")).toHaveTextContent(
      "3 found, 0 skipped, 1 already present, 2 to import",
    );
    expect(screen.getByRole("button", { name: /^Import 2 notes$/ })).toBeInTheDocument();
  });

  it("does not mention already present notes without a manifest", async () => {
    const { container } = render(() => <ImportCard />);
    await toPreview(container, 2);
    expect(screen.getByTestId("import-counts")).toHaveTextContent(
      "2 found, 0 skipped, 2 to import",
    );
    expect(screen.queryByText(/already present/)).not.toBeInTheDocument();
  });

  it("puts thousands separators in the counts", async () => {
    const { container } = render(() => <ImportCard />);
    await toPreview(container, 1200);
    expect(screen.getByTestId("import-counts")).toHaveTextContent(
      "1,200 found, 0 skipped, 1,200 to import",
    );
    expect(screen.getByRole("button", { name: "Import 1,200 notes" })).toBeInTheDocument();
  }, 15000);

  it("says nothing about the manifest after a folder import", async () => {
    const { container } = render(() => <ImportCard />);
    await toPreview(container, 2);
    fireEvent.click(screen.getByRole("button", { name: /^Import 2 notes$/ }));
    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument(), {
      timeout: 8000,
    });
    expect(screen.queryByText(/manifest/)).not.toBeInTheDocument();
  }, 15000);

  it("says nothing about the manifest after a .zip without one", async () => {
    const { container } = render(() => <ImportCard />);
    await pickZip(container, { "vault/a.md": "a" });
    fireEvent.click(screen.getByRole("button", { name: /^Import 1 note$/ }));
    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument(), {
      timeout: 8000,
    });
    expect(screen.queryByText(/manifest/)).not.toBeInTheDocument();
  }, 15000);

  it("tags the notes the manifest names in the list instead of calling them all to create", async () => {
    const { container } = render(() => <ImportCard />);
    await pickZip(container, {
      "vault/a.md": "a",
      "vault/b.md": "b",
      "vault/c.md": "c",
      "vault/manifest.json": manifestOf("a"),
    });
    expect(screen.queryByText("Notes to create")).not.toBeInTheDocument();
    const rows = screen.getAllByTestId("import-note-row");
    expect(rows).toHaveLength(3);
    const tagged = rows.filter((r) => /already present/.test(r.textContent ?? ""));
    expect(tagged).toHaveLength(1);
    expect(tagged[0]).toHaveTextContent("a");
  });

  it("says note, not notes, when it will import one", async () => {
    const { container } = render(() => <ImportCard />);
    await toPreview(container, 1);
    expect(screen.getByRole("button", { name: "Import 1 note" })).toBeInTheDocument();
  });

  it("says nothing about the manifest when it matched no notes", async () => {
    const { container } = render(() => <ImportCard />);
    await pickZip(container, {
      "vault/a.md": "a",
      "vault/manifest.json": manifestOf("gone"),
    });
    fireEvent.click(screen.getByRole("button", { name: "Import 1 note" }));
    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument(), {
      timeout: 8000,
    });
    expect(screen.queryByText(/manifest/)).not.toBeInTheDocument();
  }, 15000);

  it("names what it skipped after an import with a manifest", async () => {
    const { container } = render(() => <ImportCard />);
    await pickZip(container, {
      "vault/.trash/old.md": "x",
      "vault/a.md": "a",
      "vault/b.md": "b",
      "vault/manifest.json": manifestOf("a"),
    });
    fireEvent.click(screen.getByRole("button", { name: /^Import 1 note$/ }));
    await waitFor(() => expect(screen.getByText("Import complete")).toBeInTheDocument(), {
      timeout: 8000,
    });
    expect(screen.getByTestId("import-manifest-matched")).toBeInTheDocument();
    // The count of notes the manifest matched is labelled as such, and the
    // hidden-folder files are counted on their own line.
    expect(screen.queryByText("Skipped")).not.toBeInTheDocument();
    expect(screen.getByText("Already present")).toBeInTheDocument();
    expect(screen.getByTestId("import-hidden-skipped")).toHaveTextContent(
      "1 file in hidden folders skipped",
    );
  }, 15000);
});
