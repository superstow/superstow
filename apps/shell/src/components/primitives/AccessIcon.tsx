import { createUniqueId, Show } from "solid-js";
import type { Access, RuleKind } from "@/lib/api/types";
import type { AccessMarkSpec } from "@/lib/folders/access-levels";

/** What the icon stands for: a folder, or a single note. */
export type AccessIconKind = "folder" | "note";

/** The icon for what an access rule covers: a folder, or one note's file. */
export function iconKind(kind: RuleKind): AccessIconKind {
  return kind === "folder" ? "folder" : "note";
}

/**
 * Each glyph in two parts: the closed silhouette, which takes the fill and the
 * (maybe dashed) outline, and the inner details. Copied from iconoir's
 * `folder` and `page` (24px grid) rather than using the `i-iconoir-*` classes,
 * because a CSS mask icon cannot be filled or dashed. Keep them in step with
 * those classes if the icon set changes.
 */
const GLYPHS: Readonly<Record<AccessIconKind, { shape: string; detail: string }>> = {
  folder: {
    shape:
      "M2 4.6a.6.6 0 0 1 .6-.6h6.178a.6.6 0 0 1 .39.144l3.164 2.712a.6.6 0 0 0 .39.144H21.4a.6.6 0 0 1 .6.6v11.8a.6.6 0 0 1-.6.6H2.6a.6.6 0 0 1-.6-.6Z",
    detail: "M2 11h20",
  },
  note: {
    shape:
      "M4 2.6a.6.6 0 0 1 .6-.6h11.652a.6.6 0 0 1 .424.176l3.148 3.148A.6.6 0 0 1 20 5.75V21.4a.6.6 0 0 1-.6.6H4.6a.6.6 0 0 1-.6-.6Z",
    detail: "M8 10h8m-8 8h8m-8-4h4M16 2v3.4a.6.6 0 0 0 .6.6H20",
  },
};

/** How much of the silhouette is filled, per level. */
const FILL: Readonly<Record<Access, number>> = { private: 0, shared: 0.4, trusted: 1 };

/**
 * A folder or note icon that carries the row's agent access: a soft fill is
 * shared, a solid fill is trusted, a dashed outline is private (drawn only
 * where private is an exception), and a plain outline means no mark at all.
 * Dimmed means the level is inherited rather than set here. No colour: the
 * level reads in the shape, so it shows however narrow the explorer is.
 *
 * Hidden from assistive tech: a row speaks its level through `AccessLabel`
 * after the name, so the name is heard first. `title` is the hover tooltip.
 */
export function AccessIcon(props: {
  readonly kind: AccessIconKind;
  /** Omit for a plain icon: the row has no mark. */
  readonly level?: Access;
  readonly inherited?: boolean;
  /** Shown on hover. */
  readonly title?: string;
  /** Size and extra classes; defaults to the standard tree icon. */
  readonly class?: string;
}) {
  // One per instance: many icons share a page and mask ids are global.
  const maskId = createUniqueId();
  const glyph = () => GLYPHS[props.kind];
  // A mark set here is bright and an inherited one dim, wherever it sits; a
  // plain icon takes its row's colour. Part of the one class string, so a
  // reactive `class` can never wipe it.
  const tone = () => {
    if (!props.level) return "";
    return props.inherited ? "text-fg-tertiary" : "text-fg-secondary";
  };
  // A solid fill would swallow the inner lines, so they are cut out of it.
  const solid = () => props.level === "trusted";
  return (
    <svg
      viewBox="0 0 24 24"
      class={`${props.class ?? "icon-md"} ${tone()}`}
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      data-access-mark={props.level}
      data-inherited={props.level && props.inherited ? "" : undefined}
    >
      {/* Static, not conditional: `title` is also an HTML tag, so a <title>
          built in an expression comes out as HTML and shows no tooltip. An
          empty one shows nothing. */}
      <title>{props.title ?? ""}</title>
      {solid() ? (
        <defs>
          <mask id={maskId}>
            <rect width="24" height="24" fill="white" />
            <path d={glyph().detail} stroke="black" />
          </mask>
        </defs>
      ) : null}
      <path
        d={glyph().shape}
        fill="currentColor"
        fill-opacity={props.level ? FILL[props.level] : 0}
        stroke="none"
        mask={solid() ? `url(#${maskId})` : undefined}
      />
      <path
        d={glyph().shape}
        // Butt caps: round ones would close up the gaps at this size.
        stroke-dasharray={props.level === "private" ? "2.5 2" : undefined}
        stroke-linecap={props.level === "private" ? "butt" : undefined}
      />
      {solid() ? null : <path d={glyph().detail} />}
    </svg>
  );
}

/**
 * A row's access in words, for screen readers only. It sits after the name,
 * so a row is heard as "projects, Shared, set here" and typing a letter still
 * jumps by name.
 */
export function AccessLabel(props: { readonly mark?: AccessMarkSpec | null }) {
  return (
    <Show when={props.mark}>
      {(m) => (
        <span
          class="sr-only"
          role="img"
          aria-label={m().label}
          data-access-mark={m().level}
          data-inherited={m().inherited ? "" : undefined}
        />
      )}
    </Show>
  );
}
