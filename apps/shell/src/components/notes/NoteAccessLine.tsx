import { createMemo, onMount } from "solid-js";
import { AccessLineView } from "@/components/notes/AccessLineView";
import type { SamePath } from "@/lib/api/types";
import { mayMarkTrusted } from "@/lib/billing/plans";
import { useBillingSummary } from "@/lib/billing/use-billing-summary";
import { accessMarkFor } from "@/lib/folders/access-levels";
import {
  createFolderSettingsStore,
  enableFolderSettingsOnClient,
} from "@/lib/folders/settings-store";
import { accessStateOf, parentLevelOf, rulesFrom, rulesOf } from "@/lib/folders/sharing";
import { folderLabel } from "@/lib/notes/display-name";

/**
 * The note's agent access, in the meta line under its title: the access icon
 * and a few words ("Shared · from projects"). Draws nothing for a private
 * note, matching the explorer: private is the default and only an exception
 * is marked.
 */
export function NoteAccessLine(props: { path: string | null; samePath?: SamePath }) {
  const settings = createFolderSettingsStore().resource;
  const billing = useBillingSummary();
  onMount(() => enableFolderSettingsOnClient());
  // Only once loaded: reading earlier would suspend the note view.
  const rules = createMemo(() =>
    settings.state === "ready" || settings.state === "refreshing"
      ? rulesOf({ same_path: props.samePath }, rulesFrom(settings.latest ?? []))
      : null,
  );
  const mark = createMemo(() => {
    const r = rules();
    const path = props.path;
    if (!r || !path) return null;
    return accessMarkFor(
      accessStateOf(path, r, "file"),
      () => parentLevelOf(path, r, "file"),
      folderLabel,
    );
  });
  return <AccessLineView mark={mark()} lapsed={!mayMarkTrusted(billing())} />;
}
