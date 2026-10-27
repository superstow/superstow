import type { AccessRule } from "@/lib/folders/sharing";

/**
 * The sample vaults the landing page's demo shows, one per step, each
 * belonging to a different kind of person. Made up, local, and never saved:
 * nothing here reaches the server, a store or the crypto.
 */

/** A note body as blocks, drawn as static markup styled like the editor. */
export type DemoBlock =
  | { readonly kind: "p"; readonly text: string }
  | { readonly kind: "h2"; readonly text: string }
  | { readonly kind: "ul"; readonly items: ReadonlyArray<string> }
  | {
      readonly kind: "tasks";
      readonly items: ReadonlyArray<{ readonly text: string; readonly done: boolean }>;
    };

/** Where an agent-written note came from, as its frontmatter column says. */
export type DemoOrigin = {
  readonly agent: string;
  readonly model: string;
  readonly hint?: string;
};

export type DemoNote = {
  readonly id: string;
  /** Folder and name, as in the app: the name is the last segment. */
  readonly path: string;
  readonly body: ReadonlyArray<DemoBlock>;
  /** The note's frontmatter as its column shows it; absent for none. */
  readonly yaml?: string;
  readonly origin?: DemoOrigin;
};

/** An agent's proposed change to one paragraph of one note. */
export type DemoProposal = {
  readonly noteId: string;
  /** Index of the paragraph it rewrites in the note's body. */
  readonly block: number;
  readonly after: string;
  readonly agent: string;
  readonly model: string;
  readonly when: string;
  readonly summary: string;
};

/** The steps the page walks through, in order. */
export type DemoScene = "private" | "shared" | "proposed" | "trusted";

export const DEMO_SCENES: ReadonlyArray<DemoScene> = ["private", "shared", "proposed", "trusted"];

/** One step's vault: whose it is, what is in it, and what is showing. A
 *  scene sets the whole picture, so the page can jump to any step in any
 *  order. */
export type DemoSetup = {
  /** Whose vault this is, as the page captions it. */
  readonly owner: string;
  readonly folders: ReadonlyArray<string>;
  readonly notes: ReadonlyArray<DemoNote>;
  readonly rules: ReadonlyArray<AccessRule>;
  readonly open: ReadonlyArray<string>;
  readonly tabs: ReadonlyArray<string>;
  readonly active: string;
  readonly proposal: DemoProposal | null;
  readonly frontmatter: boolean;
};

const folder = (folderPath: string, access: AccessRule["access"]): AccessRule => ({
  folderPath,
  kind: "folder",
  access,
});

/** Private: notes nobody else should read, agents included. */
const CFO: DemoSetup = {
  owner: "A CFO's vault",
  folders: ["board", "finance"],
  notes: [
    {
      id: "board-prep",
      path: "board/Q4 board prep",
      body: [
        {
          kind: "p",
          text: "Runway is 19 months at current burn, or 14 if the January hires land.",
        },
        {
          kind: "p",
          text: "Lead with gross margin, up from 61% to 68%, then the hiring plan. Keep the downside case out of the deck, but have it ready if asked.",
        },
        {
          kind: "tasks",
          items: [
            { text: "Reconcile deferred revenue with the auditors' figure", done: false },
            { text: "Send the cap table to legal", done: true },
          ],
        },
      ],
    },
    {
      id: "comp-bands",
      path: "board/Comp bands 2027",
      body: [
        {
          kind: "p",
          text: "Proposed bands go to the committee on 3 December. Two job families are still open.",
        },
        {
          kind: "ul",
          items: [
            "Engineering: survey data due mid-November",
            "Sales: agree the split between base and commission",
          ],
        },
      ],
    },
    {
      id: "close",
      path: "finance/Monthly close",
      body: [
        {
          kind: "tasks",
          items: [
            { text: "Accruals booked", done: true },
            { text: "Bank reconciliation", done: true },
            { text: "Variance commentary for the board pack", done: false },
          ],
        },
      ],
    },
  ],
  rules: [],
  open: ["board"],
  tabs: ["board-prep"],
  active: "board-prep",
  proposal: null,
  frontmatter: false,
};

/** Shared: research an agent may read and help with, beside plans it may not. */
const PRODUCT_MANAGER: DemoSetup = {
  owner: "A product manager's vault",
  folders: ["discovery", "planning"],
  notes: [
    {
      id: "interviews",
      path: "discovery/Onboarding interviews",
      body: [
        { kind: "p", text: "Six customers, 40 minutes each, over the first week of October." },
        { kind: "h2", text: "What we heard" },
        {
          kind: "ul",
          items: [
            "Four of six couldn't find import on first run.",
            "Two expected their old folder layout to carry over.",
            "Nobody read the empty state.",
          ],
        },
        { kind: "h2", text: "Open question" },
        { kind: "p", text: "Is import a first-run step, or a prompt after the first note?" },
      ],
    },
    {
      id: "churn",
      path: "discovery/Churn survey",
      body: [
        {
          kind: "p",
          text: "31 responses. The top reason for leaving was setup time, not price.",
        },
      ],
    },
    {
      id: "q1-bets",
      path: "planning/Q1 bets (draft)",
      body: [
        {
          kind: "ul",
          items: ["Guided import", "Team spaces, once pricing has an answer"],
        },
      ],
    },
  ],
  rules: [folder("discovery", "shared")],
  open: ["discovery", "planning"],
  tabs: ["q1-bets", "interviews"],
  active: "interviews",
  proposal: null,
  frontmatter: false,
};

/** Proposed: an agent checks a protocol against a source in the same folder. */
const SCIENTIST: DemoSetup = {
  owner: "A research scientist's vault",
  folders: ["protocols", "grant"],
  notes: [
    {
      id: "assay",
      path: "protocols/Assay protocol v3",
      body: [
        { kind: "p", text: "Coat the plate overnight at 4 °C, then block for an hour." },
        { kind: "p", text: "Incubate at 37 °C for 30 minutes, then read at 450 nm." },
        { kind: "h2", text: "Controls" },
        { kind: "ul", items: ["A blank, and a standard curve in duplicate on every plate."] },
      ],
    },
    {
      id: "insert",
      path: "protocols/Kit insert v3",
      body: [
        {
          kind: "p",
          text: "Changes from v2: substrate incubation is now 60 minutes at 37 °C. The stop solution volume is unchanged.",
        },
      ],
    },
    {
      id: "renewal",
      path: "grant/Renewal draft",
      body: [
        {
          kind: "p",
          text: "Aim 2 needs the pilot data from the November runs. Reviewers flagged sample size last round, so answer it in the first paragraph.",
        },
      ],
    },
  ],
  rules: [folder("protocols", "shared")],
  open: ["protocols"],
  tabs: ["renewal", "assay"],
  active: "assay",
  proposal: {
    noteId: "assay",
    block: 1,
    after:
      "Incubate at 37 °C for 60 minutes, then read at 450 nm. The v3 kit changed this from 30 minutes.",
    agent: "Claude Desktop",
    model: "claude-sonnet-5-5",
    when: "4 min ago",
    summary: "Checked against the kit insert in protocols.",
  },
  frontmatter: false,
};

/** Trusted: an agent's own scratch space, written to without review. */
const ENGINEER: DemoSetup = {
  owner: "An engineer's vault",
  folders: ["ingest", "scratch"],
  notes: [
    {
      id: "design",
      path: "ingest/Ingest v2 design",
      body: [
        { kind: "p", text: "Bulk imports block the app for minutes at a time." },
        {
          kind: "p",
          text: "Move to SQLite in WAL mode, so readers keep going while the importer writes.",
        },
        { kind: "h2", text: "Open questions" },
        { kind: "ul", items: ["How large does the log get during a 2 GB import?"] },
      ],
    },
    {
      id: "postmortem",
      path: "ingest/Webhook postmortem",
      body: [
        {
          kind: "p",
          text: "A retry storm on 14 October processed 312 payments twice. The handler acknowledged each webhook after the database write instead of before.",
        },
        { kind: "p", text: "Fix: idempotency keys on the order id." },
      ],
    },
    {
      id: "todo",
      path: "scratch/Ingest to do",
      body: [
        {
          kind: "tasks",
          items: [
            { text: "Retry failed uploads with backoff", done: true },
            { text: "Benchmark insert batch sizes", done: true },
          ],
        },
      ],
    },
    {
      id: "benchmark",
      path: "scratch/Ingest batch benchmark",
      body: [
        { kind: "p", text: "On the March export (1.2 M rows), by batch size:" },
        {
          kind: "ul",
          items: [
            "One at a time: 41 s",
            "100: 6.8 s",
            "500: 2.3 s",
            "1,000: 2.1 s",
            "5,000: 2.2 s",
          ],
        },
        { kind: "p", text: "Use 1,000. Past that, memory climbs with no gain." },
      ],
      yaml: "tags: [ingest, benchmark]",
      origin: {
        agent: "Claude Code",
        model: "claude-opus-5-5",
        hint: "Benchmark insert batch sizes on the March export",
      },
    },
  ],
  rules: [folder("ingest", "shared"), folder("scratch", "trusted")],
  open: ["ingest", "scratch"],
  tabs: ["design", "benchmark"],
  active: "benchmark",
  proposal: null,
  frontmatter: true,
};

export const SCENES: Readonly<Record<DemoScene, DemoSetup>> = {
  private: CFO,
  shared: PRODUCT_MANAGER,
  proposed: SCIENTIST,
  trusted: ENGINEER,
};
