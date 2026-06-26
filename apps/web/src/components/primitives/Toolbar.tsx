import { type JSX, splitProps } from "solid-js";

// ─── Toolbar wrapper ──────────────────────────────────────────────────────────

type ToolbarProps = {
  class?: string;
  children?: JSX.Element;
};

export function Toolbar(props: ToolbarProps) {
  return (
    <div class={`flex items-center gap-[3px] pt-4 px-6 pb-2 bg-transparent ${props.class ?? ""}`}>
      {props.children}
    </div>
  );
}

// ─── Icon / text button ───────────────────────────────────────────────────────

type ToolbarBtnProps = {
  active?: boolean;
  class?: string;
  children?: JSX.Element;
} & Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "class" | "children">;

export function ToolbarBtn(props: ToolbarBtnProps) {
  const [local, rest] = splitProps(props, ["active", "class", "children"]);
  return (
    <button
      type="button"
      data-active={local.active ? "" : undefined}
      class={[
        "inline-flex items-center justify-center bg-transparent border-none py-[6px] px-[7px] rounded-sm transition-all duration-[100ms] cursor-pointer focus-ring",
        local.active
          ? "bg-accent-soft text-accent"
          : "text-fg-tertiary hover:bg-[rgba(234,236,238,0.05)] hover:text-fg",
        local.class ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
      {...rest}
    >
      {local.children}
    </button>
  );
}

// ─── Vertical separator ───────────────────────────────────────────────────────

export function ToolbarSep(props: { class?: string }) {
  return (
    <span
      class={`w-px h-[18px] bg-hairline-2 mx-[6px] shrink-0 ${props.class ?? ""}`}
      aria-hidden="true"
    />
  );
}

// ─── Flex spacer ──────────────────────────────────────────────────────────────

export function ToolbarSpacer() {
  return <span class="flex-1" aria-hidden="true" />;
}

// ─── Status / info text ───────────────────────────────────────────────────────

type ToolbarStatProps = {
  class?: string;
  children?: JSX.Element;
};

export function ToolbarStat(props: ToolbarStatProps) {
  return (
    <span
      class={`inline-flex items-center gap-[6px] font-mono text-[11.5px] text-fg-tertiary px-2 ${props.class ?? ""}`}
    >
      {props.children}
    </span>
  );
}

// ─── Compact segmented control (mono, uppercase) ──────────────────────────────

type ToolbarSegProps = {
  class?: string;
  children?: JSX.Element;
};

export function ToolbarSeg(props: ToolbarSegProps) {
  // Weight, not chrome: inline toggles with no box; the active one is underlined.
  return <div class={`inline-flex items-center gap-1 ${props.class ?? ""}`}>{props.children}</div>;
}

type ToolbarSegOptProps = {
  active?: boolean;
  class?: string;
  children?: JSX.Element;
} & Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "class" | "children">;

export function ToolbarSegOpt(props: ToolbarSegOptProps) {
  const [local, rest] = splitProps(props, ["active", "class", "children"]);
  return (
    <button
      type="button"
      aria-pressed={local.active}
      data-active={local.active ? "" : undefined}
      class={[
        "bg-transparent border-none font-mono text-[10.5px] px-1 py-[3px] tracking-[0.04em] uppercase cursor-pointer transition-colors duration-[100ms] focus-ring",
        local.active
          ? "text-fg shadow-[inset_0_-1px_0_rgba(255,255,255,0.5)]"
          : "text-fg-tertiary hover:text-fg",
        local.class ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
      {...rest}
    >
      {local.children}
    </button>
  );
}

// ─── Primary CTA button ───────────────────────────────────────────────────────

type ToolbarCtaProps = {
  class?: string;
  children?: JSX.Element;
} & Omit<JSX.ButtonHTMLAttributes<HTMLButtonElement>, "class" | "children">;

export function ToolbarCta(props: ToolbarCtaProps) {
  const [local, rest] = splitProps(props, ["class", "children"]);
  return (
    <button
      type="button"
      class={`inline-flex items-center gap-[6px] bg-accent text-page border-none py-[6px] px-[14px] rounded-md text-[13px] font-medium cursor-pointer transition-all duration-fast ease-mondview hover:brightness-110 focus-ring ${local.class ?? ""}`}
      {...rest}
    >
      {local.children}
    </button>
  );
}
