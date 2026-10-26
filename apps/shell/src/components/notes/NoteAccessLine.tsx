import { createMemo, onMount, Show } from "solid-js";
import { AccessMark } from "@/components/primitives/AccessMark";
import { accessMarkFor, levelInfo } from "@/lib/folders/access-levels";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
} from "@/lib/folders/settings-store";
import { accessStateOf, parentLevelOf, rulesFrom } from "@/lib/folders/sharing";
import { displayNameFromPath } from "@/lib/notes/display-name";

/**
 * The note's agent access, in the meta line under its title: the access mark
 * and a few words ("Shared · from projects"). Draws nothing for a private
 * note, matching the explorer: private is the default and only an exception
 * is marked.
 */
export function NoteAccessLine(props: { path: string | null }) {
  const settings = createFolderSettingsStore().resource;
  onMount(() => enableFolderSettingsOnClient());
  // Only once loaded: reading earlier would suspend the note view.
  const rules = createMemo(() =>
    settings.state === "ready" || settings.state === "refreshing"
      ? rulesFrom(settings.latest ?? [])
      : null,
  );
  const mark = createMemo(() => {
    const r = rules();
    const path = props.path;
    if (!r || !path) return null;
    const spec = accessMarkFor(
      accessStateOf(path, r, "file"),
      parentLevelOf(path, r, "file"),
      (from) => displayNameFromPath(from) ?? from,
    );
    if (!spec) return null;
    const state = accessStateOf(path, r, "file");
    const where = state.own
      ? "set here"
      : state.from
        ? `from ${displayNameFromPath(state.from) ?? state.from}`
        : "inherited";
    return { spec, words: `${levelInfo(spec.level).label} · ${where}` };
  });
  return (
    <Show when={mark()}>
      {(m) => (
        <span
          class="inline-flex items-center gap-1.5"
          title={levelInfo(m().spec.level).description}
          data-testid="note-access"
        >
          <AccessMark level={m().spec.level} inherited={m().spec.inherited} />
          {m().words}
        </span>
      )}
    </Show>
  );
}
