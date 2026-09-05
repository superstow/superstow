import { fireEvent, render, screen, waitFor } from "@solidjs/testing-library";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NotesFolderCard } from "@/components/account/NotesFolderCard";
import { transport } from "@/lib/transport";

const REPORT = {
  added: 0,
  changed: 0,
  moved: 0,
  removed: 0,
  known: 0,
  skipped: 0,
  removalsWithheld: false,
};

describe("NotesFolderCard", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  /// The card exists to answer one question, so it has to answer it.
  it("shows the folder the notes are in", async () => {
    vi.spyOn(transport.vaultLocation, "root").mockResolvedValue({
      path: "/vault/notes",
      chosen: true,
    });

    render(() => <NotesFolderCard />);

    await waitFor(() => expect(screen.getByTestId("notes-root")).toHaveTextContent("/vault/notes"));
  });

  /// Pointing at a folder that already has notes in it is the way in, so the
  /// default case says so rather than leaving the user to guess.
  it("says the default is a default, and that an existing folder can be used", async () => {
    vi.spyOn(transport.vaultLocation, "root").mockResolvedValue({
      path: "/var/lib/mondview/notes",
      chosen: false,
    });

    render(() => <NotesFolderCard />);

    await waitFor(() => expect(screen.getByText(/This is the default/)).toBeInTheDocument());
    expect(screen.getByText(/no import step/)).toBeInTheDocument();
  });

  /// Changing the folder is not instant, and pretending otherwise would leave
  /// the user staring at the old vault wondering what happened.
  it("saves a new folder and says it applies on the next start", async () => {
    vi.spyOn(transport.vaultLocation, "root").mockResolvedValue({ path: "/old", chosen: true });
    const setRoot = vi.spyOn(transport.vaultLocation, "setRoot").mockResolvedValue();

    render(() => <NotesFolderCard />);
    await userEvent.type(screen.getByPlaceholderText("/path/to/your/notes"), "/new/place");
    await userEvent.click(screen.getByRole("button", { name: /use this folder/i }));

    await waitFor(() => expect(setRoot).toHaveBeenCalledWith("/new/place"));
    expect(await screen.findByTestId("notes-root-status")).toHaveTextContent(
      /next time it starts/i,
    );
  });

  it("reports what a rescan found", async () => {
    vi.spyOn(transport.vaultLocation, "root").mockResolvedValue({ path: "/n", chosen: true });
    vi.spyOn(transport.vaultLocation, "reindex").mockResolvedValue({
      ...REPORT,
      added: 3,
      changed: 1,
      moved: 2,
      removed: 4,
    });

    render(() => <NotesFolderCard />);
    await userEvent.click(screen.getByRole("button", { name: /rescan folder/i }));

    expect(await screen.findByTestId("rescan-report")).toHaveTextContent(
      "3 new, 1 changed, 2 moved, 4 gone",
    );
  });

  /// The withheld case must not read as a clean scan: nothing was removed, and
  /// the reason matters more than the counts.
  it("explains when removals were withheld rather than reporting a clean scan", async () => {
    vi.spyOn(transport.vaultLocation, "root").mockResolvedValue({ path: "/n", chosen: true });
    vi.spyOn(transport.vaultLocation, "reindex").mockResolvedValue({
      ...REPORT,
      removalsWithheld: true,
    });

    render(() => <NotesFolderCard />);
    await userEvent.click(screen.getByRole("button", { name: /rescan folder/i }));

    const warning = await screen.findByTestId("removals-withheld");
    expect(warning).toHaveTextContent(/Nothing was removed/);
  });

  /// The promise the card is making, in the card. If this copy goes, the user
  /// has no way to know the app will not rewrite their folder.
  it("states what the app will and will not do to the folder", async () => {
    vi.spyOn(transport.vaultLocation, "root").mockResolvedValue({ path: "/n", chosen: true });

    render(() => <NotesFolderCard />);

    expect(screen.getByText(/only writes files you asked it to write/i)).toBeInTheDocument();
    expect(screen.getByText(/never deletes one/i)).toBeInTheDocument();
  });

  /// A note the index refused is reported, not swallowed: the count tells the
  /// user the import was incomplete rather than silently clean.
  it("reports skipped notes when the rescan could not index everything", async () => {
    vi.spyOn(transport.vaultLocation, "reindex").mockResolvedValue({
      added: 982,
      changed: 0,
      moved: 0,
      removed: 0,
      known: 0,
      skipped: 1,
      removalsWithheld: false,
    });
    vi.spyOn(transport.vaultLocation, "root").mockResolvedValue({
      path: "/vault/notes",
      chosen: true,
    });

    render(() => <NotesFolderCard />);
    await waitFor(() => expect(screen.getByTestId("notes-root")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /Rescan folder/i }));

    await waitFor(() =>
      expect(screen.getByTestId("rescan-report").textContent).toContain("1 skipped"),
    );
  });
});
