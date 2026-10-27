import type { Access, RuleKind } from "@/lib/api/types";

/** What the icon stands for: a folder, or a single note. */
export type AccessIconKind = "folder" | "note";

/** The icon for what an access rule covers: a folder, or one note's file. */
export function iconKind(kind: RuleKind): AccessIconKind {
  return kind === "folder" ? "folder" : "note";
}

/**
 * Each glyph in two parts, both on iconoir's 24px grid so the outline matches
 * the rest of the icon set: the closed silhouette, which takes the fill and the
 * (maybe dashed) outline, and the inner details, which are always solid.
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
const FILL: Readonly<Record<Access, number>> = { private: 0, shared: 0.3, trusted: 1 };

/**
 * A folder or note icon that carries the row's agent access: a soft fill is
 * shared, a solid fill is trusted, a dashed outline is private (drawn only
 * where private is an exception), and a plain outline means no mark at all.
 * Dimmed means the level is inherited rather than set here. No colour: the
 * level reads in the shape, so it shows however narrow the explorer is.
 *
 * The words live in the label (tooltip and screen reader); the icon is how
 * they become second nature at a glance.
 */
export function AccessIcon(props: {
  readonly kind: AccessIconKind;
  /** Omit for a plain icon: the row has no mark. */
  readonly level?: Access;
  readonly inherited?: boolean;
  /** Spoken and shown on hover. Omit when the words sit right beside it. */
  readonly label?: string;
  /** Size and extra classes; defaults to the standard tree icon. */
  readonly class?: string;
}) {
  const glyph = () => GLYPHS[props.kind];
  return (
    <svg
      viewBox="0 0 24 24"
      class={props.class ?? "icon-md"}
      classList={{ "text-fg-tertiary": !!props.level && !!props.inherited }}
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      role={props.label ? "img" : undefined}
      aria-label={props.label}
      aria-hidden={props.label ? undefined : "true"}
      data-access-mark={props.level}
      data-inherited={props.level && props.inherited ? "" : undefined}
    >
      {props.label ? <title>{props.label}</title> : null}
      <path
        d={glyph().shape}
        fill="currentColor"
        fill-opacity={props.level ? FILL[props.level] : 0}
        // Butt caps: round ones would close up the gaps at this size.
        stroke-dasharray={props.level === "private" ? "2.5 2" : undefined}
        stroke-linecap={props.level === "private" ? "butt" : undefined}
      />
      <path d={glyph().detail} />
    </svg>
  );
}
