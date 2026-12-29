import type { AccessRule } from "@/lib/folders/sharing";
import type { NoticeKind } from "@/lib/notices/notices";

/**
 * The sample vaults the landing page's demo shows, one per step, each
 * belonging to a different kind of developer. Made up, local, and never saved:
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

/** What the scene's agent did lately, as the bell lists it. */
export type DemoNotice = {
  readonly kind: NoticeKind;
  /** The bridge's name. */
  readonly bridge: string;
  readonly count: number;
  readonly minutesAgo: number;
  readonly unread: boolean;
  /** The note it is about, if the demo can show one. */
  readonly noteId?: string;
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
  /** Newest first. */
  readonly notices: ReadonlyArray<DemoNotice>;
  readonly frontmatter: boolean;
};

const connected = (bridge: string, minutesAgo: number, unread = false): DemoNotice => ({
  kind: "connected",
  bridge,
  count: 1,
  minutesAgo,
  unread,
});

const folder = (folderPath: string, access: AccessRule["access"]): AccessRule => ({
  folderPath,
  kind: "folder",
  access,
});

/** Private: a project's memory, kept from agents until it is shared. */
const SOLO_DEVELOPER: DemoSetup = {
  owner: "A solo developer's vault",
  folders: ["habit-tracker", "release"],
  notes: [
    {
      id: "project-memory",
      path: "habit-tracker/project-memory",
      body: [
        {
          kind: "p",
          text: "A habit tracker: TypeScript front end, Go API, SQLite on one small server.",
        },
        {
          kind: "p",
          text: "Run the tests before every commit. Keep migrations additive, and ask me before touching anything in billing.",
        },
        {
          kind: "tasks",
          items: [
            { text: "Move reminder emails onto the job queue", done: false },
            { text: "Pin the Go version in CI", done: true },
          ],
        },
      ],
    },
    {
      id: "open-questions",
      path: "habit-tracker/open-questions",
      body: [
        {
          kind: "p",
          text: "Two calls to make before the beta. Neither blocks the current work.",
        },
        {
          kind: "ul",
          items: [
            "Sign-in: magic links or passkeys",
            "Hosting: stay on the server or move to containers",
          ],
        },
      ],
    },
    {
      id: "checklist",
      path: "release/checklist",
      body: [
        {
          kind: "tasks",
          items: [
            { text: "Tests green on main", done: true },
            { text: "Changelog updated", done: true },
            { text: "Tag the release and deploy", done: false },
          ],
        },
      ],
    },
  ],
  rules: [],
  open: ["habit-tracker"],
  tabs: ["project-memory"],
  active: "project-memory",
  proposal: null,
  notices: [connected("Claude Code", 130)],
  frontmatter: false,
};

/** Shared: conventions an agent may read and follow, beside plans it may not. */
const TEAM_LEAD: DemoSetup = {
  owner: "A team lead's vault",
  folders: ["platform", "team"],
  notes: [
    {
      id: "conventions",
      path: "platform/conventions",
      body: [
        { kind: "p", text: "For anyone changing the platform services, people and agents alike." },
        { kind: "h2", text: "Rules" },
        {
          kind: "ul",
          items: [
            "Wrap errors with context; never swallow them.",
            "Every new endpoint ships with an integration test.",
            "No new dependency without an entry in decisions.",
          ],
        },
        { kind: "h2", text: "Open question" },
        { kind: "p", text: "Do we split billing out of the monolith this quarter, or next?" },
      ],
    },
    {
      id: "decisions",
      path: "platform/decisions",
      body: [
        {
          kind: "p",
          text: "14 entries. The latest: keep the job queue in the database, not a broker.",
        },
      ],
    },
    {
      id: "hiring-plan",
      path: "team/hiring-plan",
      body: [
        {
          kind: "ul",
          items: ["Second backend hire", "On-call rota, once the second hire starts"],
        },
      ],
    },
  ],
  rules: [folder("platform", "shared")],
  open: ["platform", "team"],
  tabs: ["hiring-plan", "conventions"],
  active: "conventions",
  proposal: null,
  notices: [connected("Codex", 2, true)],
  frontmatter: false,
};

/** Proposed: an agent checks the architecture note against the changelog. */
const MAINTAINER: DemoSetup = {
  owner: "An open-source maintainer's vault",
  folders: ["docs", "drafts"],
  notes: [
    {
      id: "architecture",
      path: "docs/architecture",
      body: [
        {
          kind: "p",
          text: "The CLI reads the config, builds a plan, then runs each step in a worker pool.",
        },
        {
          kind: "p",
          text: "Workers share one cache on disk, locked per key.",
        },
        // Its own paragraph: the proposal shows it whole, twice, and with its
        // buttons has to fit a phone's preview.
        { kind: "p", text: "Plugins run in the main process." },
        { kind: "h2", text: "Invariants" },
        { kind: "ul", items: ["A plan never writes outside the project directory."] },
      ],
    },
    {
      id: "changelog",
      path: "docs/changelog",
      body: [
        {
          kind: "p",
          text: "3.0: plugins now run in a separate process and talk to the CLI over stdin. Plugin authors need no changes.",
        },
      ],
    },
    {
      id: "release-post",
      path: "drafts/release-post",
      body: [
        {
          kind: "p",
          text: "3.0 is the first release with outside plugin authors. Thank them first, then say plainly what broke in the beta.",
        },
      ],
    },
  ],
  rules: [folder("docs", "shared")],
  open: ["docs"],
  tabs: ["release-post", "architecture"],
  active: "architecture",
  proposal: {
    noteId: "architecture",
    block: 2,
    after: "Plugins run in a separate process since 3.0.",
    agent: "Claude Desktop",
    model: "claude-sonnet-5-5",
    when: "4 min ago",
    summary: "Checked against the changelog in docs.",
  },
  notices: [
    {
      kind: "proposal",
      bridge: "Claude Desktop",
      count: 1,
      minutesAgo: 4,
      unread: true,
      noteId: "architecture",
    },
    connected("Claude Desktop", 75),
  ],
  frontmatter: false,
};

/** Trusted: an agent's own scratch space, written to without review. */
const BACKEND_ENGINEER: DemoSetup = {
  owner: "A backend engineer's vault",
  folders: ["ingest", "agents"],
  notes: [
    {
      id: "design",
      path: "ingest/ingest-v2-design",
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
      path: "ingest/webhook-postmortem",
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
      path: "agents/todo",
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
      path: "agents/batch-benchmark",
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
  rules: [folder("ingest", "shared"), folder("agents", "trusted")],
  open: ["ingest", "agents"],
  tabs: ["design", "benchmark"],
  active: "benchmark",
  proposal: null,
  notices: [
    {
      kind: "landed",
      bridge: "Claude Code",
      count: 2,
      minutesAgo: 12,
      unread: true,
      noteId: "benchmark",
    },
    connected("Claude Code", 190),
  ],
  frontmatter: true,
};

export const SCENES: Readonly<Record<DemoScene, DemoSetup>> = {
  private: SOLO_DEVELOPER,
  shared: TEAM_LEAD,
  proposed: MAINTAINER,
  trusted: BACKEND_ENGINEER,
};
