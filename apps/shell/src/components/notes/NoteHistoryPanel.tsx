import { Key } from "@solid-primitives/keyed";
import { A } from "@solidjs/router";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  createUniqueId,
  For,
  type JSX,
  on,
  onCleanup,
  Show,
} from "solid-js";
import { Button } from "@/components/primitives/Button";
import { iconButton } from "@/components/primitives/icon-button";
import { SegmentedControl } from "@/components/primitives/SegmentedControl";
import { DirectionNote, savedOrder, showText } from "@/components/reviewing/hidden-marks";
import { errorText, isConflict } from "@/lib/api/errors";
import type { AgentProvenance } from "@/lib/api/types";
import { onceTimeOnSale } from "@/lib/billing/plans";
import { useBridgeDirectory } from "@/lib/bridges/directory";
import { changeCount, compactDiff } from "@/lib/diff/compact";
import { mixesDirections } from "@/lib/diff/hidden";
import { diffInline } from "@/lib/diff/inline";
import { editingSessions, limitConcurrency, versionTime, withNewest } from "@/lib/notes/history";
import { bridgeName } from "@/lib/notes/origin";
import {
  ApiErrorResponse,
  type DecryptedSnapshot,
  EnvelopeError,
  type NoteHistoryPage,
  type NoteVersion,
  transport,
} from "@/lib/transport";
import { DiffParts } from "./DiffParts";

type Props = {
  readonly noteId: string;
  /** The note's head as it stands: what each version is compared with, and
   *  what a restore goes on top of. */
  readonly current: DecryptedSnapshot;
  /** False while the editor holds changes not yet saved: a restore would
   *  replace the page under them. */
  readonly canRestore: boolean;
  /** A restore wrote a new head: load it into the editor. */
  readonly onRestored: () => void;
  readonly onClose: () => void;
};

/** How many editing sessions show before "Show older versions". */
const SESSIONS_SHOWN = 25;
/** How many versions are opened at once to count what changed. */
const OPENS_AT_ONCE = 3;
/** How long the note's head stays put before the list is read again. */
const HEAD_SETTLE_MS = 2000;
/** Unchanged text kept either side of a change in a version's diff. */
const DIFF_CONTEXT = 120;

const VIEW_OPTIONS = [
  { value: "changes", label: "Changes" },
  { value: "plain", label: "Plain" },
] as const;
type View = (typeof VIEW_OPTIONS)[number]["value"];

/** "1 change", "3 changes", "no changes". */
const changesLabel = (n: number) =>
  n === 0 ? "no changes" : n === 1 ? "1 change" : `${n} changes`;

/**
 * A note's History, beside it: the versions the server keeps, newest first,
 * one entry per editing session (which opens to its saves), each with when,
 * who where an agent wrote it, and how much changed. A version picked shows
 * against the note's text now, or plain, and can be restored: written as a
 * new version on top, so the one it replaced stays in the list. History
 * covers the text only.
 *
 * Versions are opened in the browser as they are shown, and kept only while
 * the panel is open.
 */
export function NoteHistoryPanel(props: Props) {
  const titleId = createUniqueId();
  const [versions, setVersions] = createSignal<ReadonlyArray<NoteVersion>>([]);
  const [next, setNext] = createSignal<string | null>(null);
  const [gapMs, setGapMs] = createSignal(10 * 60_000);
  const [kept, setKept] = createSignal<NoteHistoryPage["kept"]>(null);
  const [loading, setLoading] = createSignal(true);
  const [loadError, setLoadError] = createSignal<string | null>(null);
  const [shown, setShown] = createSignal(SESSIONS_SHOWN);
  const [selected, setSelected] = createSignal<NoteVersion | null>(null);
  const [notice, setNotice] = createSignal("");

  // The list as of the head shown. When the head moves (a save here, a
  // restore) the first page is read again once it settles, since autosaves
  // come every few seconds while typing, and laid over the pages already
  // read. Only the newest read counts.
  let reads = 0;
  async function load(how: "first" | "older" | "newer" = "first") {
    const read = ++reads;
    setLoading(true);
    setLoadError(null);
    try {
      const before = how === "older" ? (next() ?? undefined) : undefined;
      const page = await transport.notes.history(props.noteId, before ? { before } : undefined);
      if (read !== reads) return;
      const listed =
        how === "older"
          ? { versions: [...versions(), ...page.versions], next: page.next }
          : how === "newer"
            ? withNewest(page.versions, page.next, versions(), next())
            : page;
      setVersions(listed.versions);
      setNext(listed.next);
      setGapMs(page.sessionGapMs);
      setKept(page.kept);
    } catch (err) {
      if (read === reads) setLoadError(errorText(err, "Couldn't load this note's history."));
    } finally {
      if (read === reads) setLoading(false);
    }
  }
  let settling: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    on(
      () => props.current.snapshotId,
      (_, was) => {
        clearTimeout(settling);
        if (was === undefined) void load();
        else settling = setTimeout(() => void load("newer"), HEAD_SETTLE_MS);
      },
    ),
  );
  onCleanup(() => clearTimeout(settling));

  const sessions = createMemo(() => editingSessions(versions(), gapMs()));
  const position = createMemo(() => new Map(versions().map((v, i) => [v.snapshotId, i])));
  /** The version stored just before `v`: null when `v` is the first, and
   *  undefined while that is on a page not read yet. */
  const olderThan = (v: NoteVersion): NoteVersion | null | undefined => {
    const below = versions()[(position().get(v.snapshotId) ?? -1) + 1];
    return below ?? (next() === null ? null : undefined);
  };

  // Each version's text, opened once while the panel is open. The head's is
  // the editor's.
  const texts = new Map<string, Promise<string>>();
  const opening = limitConcurrency(OPENS_AT_ONCE);
  function textOf(v: NoteVersion): Promise<string> {
    if (v.snapshotId === props.current.snapshotId) return Promise.resolve(props.current.body);
    let text = texts.get(v.snapshotId);
    if (!text) {
      text = opening(() => transport.notes.readVersion(props.noteId, v.snapshotId));
      // A failed open is tried again next time it is asked for.
      text.catch(() => texts.delete(v.snapshotId));
      texts.set(v.snapshotId, text);
    }
    return text;
  }
  // How much changed from one version to another, by their ids: worked out
  // once, however often the list is read again.
  const counts = new Map<string, Promise<number>>();
  function changesBetween(below: NoteVersion, version: NoteVersion): Promise<number> {
    const key = `${below.snapshotId}>${version.snapshotId}`;
    let count = counts.get(key);
    if (!count) {
      count = Promise.all([textOf(below), textOf(version)]).then(([before, now]) =>
        changeCount(diffInline(before, now)),
      );
      count.catch(() => counts.delete(key));
      counts.set(key, count);
    }
    return count;
  }

  // Who wrote a version, by the bridge's name now, read only for an agent's.
  const fromAgent = createMemo(() => versions().some((v) => v.author !== undefined));
  const directory = createMemo(() => (fromAgent() ? useBridgeDirectory() : null));
  const agentName = (author: AgentProvenance): string | null => {
    const known = directory();
    if (!known) return null;
    const state = known.state();
    return bridgeName(
      author.pairing_id,
      state === "ready" ? { state, find: known.find } : { state },
    );
  };

  /** One line about a version: who wrote it, and how much changed since
   *  `older` (null: it is the first; undefined: not read yet). */
  function VersionFacts(p: {
    readonly version: NoteVersion;
    readonly older: NoteVersion | null | undefined;
  }) {
    const [changes] = createResource(
      () => (p.older ? { version: p.version, below: p.older } : null),
      ({ version, below }) => changesBetween(below, version),
    );
    return (
      <span class="note-history__facts">
        <Show when={p.version.author}>
          {(author) => (
            <span class="note-history__author">{agentName(author()) ?? "An agent"}</span>
          )}
        </Show>
        <span class="note-history__count">
          <Show when={p.older !== null} fallback="First version">
            <Show when={changes.state === "ready"}>{changesLabel(changes() ?? 0)}</Show>
          </Show>
        </span>
      </span>
    );
  }

  return (
    <aside class="note-history" aria-labelledby={titleId} data-testid="note-history">
      <header class="note-history__head">
        <button type="button" class="note-history__back" onClick={() => props.onClose()}>
          <span class="i-iconoir-arrow-left icon-sm" aria-hidden="true" />
          Back to note
        </button>
        <h2 id={titleId} class="eyebrow-label m-0">
          History
        </h2>
        <button
          type="button"
          class={`${iconButton({ size: "sm", tone: "quiet" })} note-history__close`}
          aria-label="Close history"
          onClick={() => props.onClose()}
        >
          <span class="i-iconoir-xmark icon-sm" aria-hidden="true" />
        </button>
      </header>
      <p class="note-history__line">History covers the note's text, not its name or properties.</p>
      <p role="status" class="note-history__line">
        {notice()}
      </p>

      <Show
        when={selected()}
        keyed
        fallback={
          <>
            <Show when={loadError()}>
              {(message) => (
                <p role="alert" class="note-history__line text-warning">
                  {message()}
                </p>
              )}
            </Show>
            <ol class="note-history__list" aria-label="Versions">
              {/* By each session's first save, which later saves joining it leave
                  as it is, so an entry stays open while the list is read again. */}
              <Key each={sessions().slice(0, shown())} by={(s) => s.at(-1)?.snapshotId}>
                {(session) => (
                  <SessionEntry
                    session={session()}
                    onPick={(v) => {
                      setNotice("");
                      setSelected(v);
                    }}
                    facts={(version, older) => <VersionFacts version={version} older={older} />}
                    olderThan={olderThan}
                  />
                )}
              </Key>
            </ol>
            <Show when={loading()}>
              <p class="note-history__line">Loading…</p>
            </Show>
            <Show when={!loading() && (sessions().length > shown() || next() !== null)}>
              <div class="px-4 pb-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setShown((n) => n + SESSIONS_SHOWN);
                    if (sessions().length <= shown() && next() !== null) void load("older");
                  }}
                >
                  Show older versions
                </Button>
              </div>
            </Show>
            <Show when={kept()?.by === "free" ? kept()?.days : undefined}>
              {(days) => (
                <p class="note-history__line">
                  {`The free plan keeps ${days()} days of earlier versions. ${onceTimeOnSale("Add time to keep them longer.", "Paid plans, which keep them longer, open soon.")} `}
                  {/* On one line: split over two, its middle is plain text,
                      and a click there does nothing. */}
                  <A href="/settings#plan" class="text-fg whitespace-nowrap">
                    See your plan
                  </A>
                </p>
              )}
            </Show>
          </>
        }
      >
        {(version) => (
          <VersionView
            version={version}
            current={props.current}
            canRestore={props.canRestore}
            text={() => textOf(version)}
            author={version.author ? (agentName(version.author) ?? "An agent") : null}
            onBack={() => setSelected(null)}
            onRestore={async () => {
              await transport.notes.restoreVersion(props.noteId, {
                snapshotId: version.snapshotId,
                previousSnapshotId: props.current.snapshotId,
                opCount: props.current.opCount + 1,
              });
              setSelected(null);
              setNotice("Version restored. The text it replaced is still in the list.");
              props.onRestored();
              void load("newer");
            }}
          />
        )}
      </Show>
    </aside>
  );
}

/** One editing session in the list: its last save, which opens to every save
 *  in it when there are several. The session's change is from before it
 *  started to its last save. */
function SessionEntry(props: {
  readonly session: ReadonlyArray<NoteVersion>;
  readonly onPick: (v: NoteVersion) => void;
  readonly facts: (version: NoteVersion, older: NoteVersion | null | undefined) => JSX.Element;
  readonly olderThan: (v: NoteVersion) => NoteVersion | null | undefined;
}) {
  const [open, setOpen] = createSignal(false);
  const last = () => props.session[0] as NoteVersion;
  const first = () => props.session.at(-1) as NoteVersion;
  const savesId = createUniqueId();
  return (
    <li class="note-history__entry">
      <VersionRow version={last()} onPick={props.onPick}>
        {props.facts(last(), props.olderThan(first()))}
      </VersionRow>
      <Show when={props.session.length > 1}>
        <button
          type="button"
          class="note-history__saves-toggle"
          aria-expanded={open()}
          aria-controls={savesId}
          onClick={() => setOpen((o) => !o)}
        >
          {`${props.session.length} saves`}
        </button>
        <Show when={open()}>
          <ol id={savesId} class="note-history__saves" aria-label="Saves">
            <For each={props.session}>
              {(save) => (
                <li>
                  <VersionRow version={save} onPick={props.onPick}>
                    {props.facts(save, props.olderThan(save))}
                  </VersionRow>
                </li>
              )}
            </For>
          </ol>
        </Show>
      </Show>
    </li>
  );
}

function VersionRow(props: {
  readonly version: NoteVersion;
  readonly onPick: (v: NoteVersion) => void;
  readonly children: JSX.Element;
}) {
  const when = () => versionTime(props.version.createdAt);
  return (
    <button
      type="button"
      class="note-history__row"
      aria-label={`Show version from ${when()}${props.version.current ? ", the text now" : ""}`}
      onClick={() => props.onPick(props.version)}
    >
      <span class="note-history__when">
        {when()}
        <Show when={props.version.current}>
          <span class="note-history__now">Now</span>
        </Show>
      </span>
      {props.children}
    </button>
  );
}

/** One version, against the note's text now or plain, with Restore. */
function VersionView(props: {
  readonly version: NoteVersion;
  readonly current: DecryptedSnapshot;
  readonly canRestore: boolean;
  readonly text: () => Promise<string>;
  readonly author: string | null;
  readonly onBack: () => void;
  readonly onRestore: () => Promise<void>;
}) {
  const [view, setView] = createSignal<View>("changes");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [text] = createResource(
    () => props.version.snapshotId,
    () => props.text(),
  );
  // Only once read: reading it sooner takes the whole page away until then.
  const opened = () => (text.state === "ready" ? text() : undefined);
  // Read from the note now to this version: what restoring it would do.
  const parts = createMemo(() => {
    const t = opened();
    return t === undefined ? [] : compactDiff(diffInline(props.current.body, t), DIFF_CONTEXT);
  });
  const same = () => opened() !== undefined && parts().every((p) => p.kind === "equal");
  // Whether the text shown has lines whose words may show out of saved order.
  const mixed = createMemo(() =>
    view() === "changes"
      ? mixesDirections(
          parts()
            .map((p) => (p.kind === "gap" ? "\n" : p.text))
            .join(""),
        )
      : mixesDirections(opened() ?? ""),
  );
  const [saved, setSaved] = createSignal(false);
  const openError = () =>
    text.error instanceof EnvelopeError
      ? "This version could not be opened: it did not decrypt with this account's keys. It may have been damaged in storage, or sent by the server as something it is not."
      : text.error
        ? errorText(text.error, "Couldn't load this version. Check your connection and try again.")
        : null;
  const refusedWhy = () =>
    props.version.current
      ? "This is the note's text now."
      : !props.canRestore
        ? "Wait for your changes to save."
        : undefined;

  async function restore() {
    setBusy(true);
    setError(null);
    try {
      await props.onRestore();
    } catch (err) {
      setError(
        isConflict(err) && !(err instanceof ApiErrorResponse && err.forPerson)
          ? "The note changed while this was open. Look at the list again, then restore."
          : errorText(err, "Couldn't restore this version."),
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section class="note-history__version" aria-label="Version">
      {/* Restore sits up here, by the way back, so it is in view without
          scrolling past a long version. */}
      <div class="flex items-center justify-between gap-2 px-2">
        <Button variant="ghost" size="sm" onClick={() => props.onBack()}>
          <span class="i-iconoir-arrow-left icon-sm" aria-hidden="true" />
          All versions
        </Button>
        <Button
          variant="primary"
          size="sm"
          disabled={busy() || opened() === undefined || refusedWhy() !== undefined}
          title={refusedWhy()}
          onClick={() => void restore()}
        >
          Restore this version
        </Button>
      </div>
      <p class="note-history__line text-fg">
        {versionTime(props.version.createdAt)}
        <Show when={props.author}>{(name) => ` · ${name()}`}</Show>
        <Show when={props.version.current}>{" · the text now"}</Show>
      </p>
      <Show when={refusedWhy()}>{(why) => <p class="note-history__line">{why()}</p>}</Show>
      <Show when={error()}>
        {(message) => (
          <p role="alert" class="note-history__line text-warning">
            {message()}
          </p>
        )}
      </Show>
      <div class="flex items-center gap-2 px-4 pb-2">
        <SegmentedControl
          options={VIEW_OPTIONS}
          value={view()}
          onChange={setView}
          ariaLabel="Show the version"
          size="sm"
        />
      </div>
      <Show when={view() === "changes" && opened() !== undefined && !same()}>
        <p class="note-history__line">
          If you restore this version: struck-out text is removed, underlined text comes back.
        </p>
      </Show>
      <Show when={opened() !== undefined && mixed()}>
        <DirectionNote pressed={saved()} onToggle={() => setSaved((on) => !on)} class="mx-4 mb-2" />
      </Show>
      <Show when={openError()}>
        {(message) => (
          <p role="alert" class="note-history__line text-warning">
            {message()}
          </p>
        )}
      </Show>
      <Show when={text.loading}>
        <p class="note-history__line">Opening…</p>
      </Show>
      <Show when={opened() !== undefined}>
        <Show
          when={view() === "changes"}
          fallback={
            <div
              class={`note-history__text ${savedOrder(saved()).class}`}
              dir={savedOrder(saved()).dir}
              data-testid="history-version-text"
            >
              <Show
                when={opened()}
                fallback={<span class="text-fg-tertiary">This version has no text.</span>}
              >
                {(text) => showText(text(), { multiline: true })}
              </Show>
            </div>
          }
        >
          <div
            class={`note-history__text ${savedOrder(saved()).class}`}
            dir={savedOrder(saved()).dir}
            data-testid="history-version-text"
          >
            <Show
              when={!same()}
              fallback={<span class="text-fg-tertiary">Same text as the note now.</span>}
            >
              <DiffParts parts={parts()} />
            </Show>
          </div>
        </Show>
      </Show>
    </section>
  );
}
