import type { AccessRule } from "@/lib/folders/sharing";

/**
 * The sample vault the landing page's demo shows. Made up, local, and never
 * saved: nothing here reaches the server, a store or the crypto.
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

export const DEMO_AGENT = "Claude Code";
export const DEMO_MODEL = "claude-sonnet-5-5";

export const DEMO_FOLDERS: ReadonlyArray<string> = ["journal", "research", "scratch"];

export const DEMO_NOTES: ReadonlyArray<DemoNote> = [
  {
    id: "friday",
    path: "journal/Friday",
    body: [
      {
        kind: "p",
        text: "Talked to Priya about moving off the platform team. Not ready to say it out loud yet.",
      },
      {
        kind: "tasks",
        items: [
          { text: "Write the pros and cons properly", done: false },
          { text: "Ask about the March reorg", done: true },
        ],
      },
    ],
  },
  {
    id: "reading",
    path: "journal/Reading list",
    body: [
      { kind: "ul", items: ["Designing Data-Intensive Applications", "The Pragmatic Programmer"] },
    ],
  },
  {
    id: "sqlite-wal",
    path: "research/SQLite WAL",
    body: [
      {
        kind: "p",
        text: "Readers keep going while a writer commits, so a save never blocks the app.",
      },
      { kind: "p", text: "A checkpoint runs after every commit." },
      { kind: "h2", text: "Open questions" },
      { kind: "ul", items: ["How big does the log get under bulk import?"] },
    ],
  },
  {
    id: "vacuum",
    path: "research/Postgres vacuum",
    body: [
      {
        kind: "p",
        text: "Autovacuum falls behind on tables with heavy updates. Tune the scale factor per table.",
      },
    ],
  },
  {
    id: "ingest",
    path: "scratch/Ingest to do",
    body: [
      {
        kind: "tasks",
        items: [
          { text: "Retry failed uploads with backoff", done: true },
          { text: "Batch the inserts", done: false },
        ],
      },
    ],
  },
];

/** The note an agent writes straight into the trusted folder. */
export const DEMO_AGENT_NOTE: DemoNote = {
  id: "ingest-findings",
  path: "scratch/Ingest findings",
  body: [
    {
      kind: "p",
      text: "Inserting rows one at a time took 41 s on the March export. Batches of 500 took 2.3 s.",
    },
    { kind: "ul", items: ["Batch size above 1,000 gave no further gain."] },
  ],
  yaml: "tags: [ingest, performance]",
  origin: { agent: DEMO_AGENT, model: DEMO_MODEL, hint: "Time the ingest batching" },
};

export const DEMO_PROPOSAL: DemoProposal = {
  noteId: "sqlite-wal",
  block: 1,
  after: "A checkpoint runs after every 1,000 pages of log.",
  agent: DEMO_AGENT,
  model: DEMO_MODEL,
  when: "2 min ago",
  summary: "Correct when a checkpoint runs.",
};

/** The steps the page walks through, in order. */
export type DemoScene = "private" | "shared" | "proposed" | "trusted";

export const DEMO_SCENES: ReadonlyArray<DemoScene> = ["private", "shared", "proposed", "trusted"];

const SHARE_RESEARCH: AccessRule = { folderPath: "research", kind: "folder", access: "shared" };
const TRUST_SCRATCH: AccessRule = { folderPath: "scratch", kind: "folder", access: "trusted" };

/** What each scene shows. A scene sets the whole picture, so the page can
 *  jump to any step in any order. */
export const SCENE_SETUP: Readonly<
  Record<
    DemoScene,
    {
      readonly rules: ReadonlyArray<AccessRule>;
      readonly open: ReadonlyArray<string>;
      readonly tabs: ReadonlyArray<string>;
      readonly active: string;
      readonly proposal: boolean;
      readonly agentNote: boolean;
      readonly frontmatter: boolean;
    }
  >
> = {
  private: {
    rules: [],
    open: ["journal"],
    tabs: ["friday"],
    active: "friday",
    proposal: false,
    agentNote: false,
    frontmatter: false,
  },
  shared: {
    rules: [SHARE_RESEARCH],
    open: ["journal", "research"],
    tabs: ["friday", "sqlite-wal"],
    active: "sqlite-wal",
    proposal: false,
    agentNote: false,
    frontmatter: false,
  },
  proposed: {
    rules: [SHARE_RESEARCH],
    open: ["research"],
    tabs: ["friday", "sqlite-wal"],
    active: "sqlite-wal",
    proposal: true,
    agentNote: false,
    frontmatter: false,
  },
  trusted: {
    rules: [SHARE_RESEARCH, TRUST_SCRATCH],
    open: ["research", "scratch"],
    tabs: ["sqlite-wal", "ingest-findings"],
    active: "ingest-findings",
    proposal: false,
    agentNote: true,
    frontmatter: true,
  },
};
