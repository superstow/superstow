import { A } from "@solidjs/router";
import { HttpStatusCode } from "@solidjs/start";
import { createSignal, For, onMount, type ParentProps, Show } from "solid-js";
import { Badge } from "@/components/primitives/Badge";
import { Brainmark } from "@/components/primitives/Brainmark";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { ComposeDescription } from "@/components/primitives/ComposeDescription";
import { CompositionSection } from "@/components/primitives/CompositionSection";
import type { ContextMenuItem } from "@/components/primitives/ContextMenu";
import { Divider } from "@/components/primitives/Divider";
import { DividerLabelled } from "@/components/primitives/DividerLabelled";
import { FieldHint } from "@/components/primitives/FieldHint";
import { FormDisclosure } from "@/components/primitives/FormDisclosure";
import { FormInput, FormRow, FormSelect } from "@/components/primitives/FormRow";
import { FormTags } from "@/components/primitives/FormTags";
import { Input } from "@/components/primitives/Input";
import { Instructions } from "@/components/primitives/Instructions";
import { ListRow } from "@/components/primitives/ListRow";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";
import { NoteRow } from "@/components/primitives/NoteRow";
import { PageHeader } from "@/components/primitives/PageHeader";
import { PassphraseInput } from "@/components/primitives/PassphraseInput";
import { RefAdd } from "@/components/primitives/RefAdd";
import { RefChip } from "@/components/primitives/RefChip";
import { RefRow } from "@/components/primitives/RefRow";
import { ReviewRow } from "@/components/primitives/ReviewRow";
import { RightPane } from "@/components/primitives/RightPane";
import { SaveStatus } from "@/components/primitives/SaveStatus";
import { SearchInput } from "@/components/primitives/SearchInput";
import { SegmentedControl } from "@/components/primitives/SegmentedControl";
import { SidebarFooter } from "@/components/primitives/SidebarFooter";
import { type ToastItem, ToastStack } from "@/components/primitives/Toast";
import { Toggle } from "@/components/primitives/Toggle";
import {
  Toolbar,
  ToolbarBtn,
  ToolbarCta,
  ToolbarSeg,
  ToolbarSegOpt,
  ToolbarSep,
  ToolbarSpacer,
  ToolbarStat,
} from "@/components/primitives/Toolbar";
import { TypeGroup } from "@/components/primitives/TypeGroup";
import { Wordmark } from "@/components/primitives/Wordmark";
import { applyTheme, getThemePreference, THEMES, type ThemeId } from "@/lib/theme";

const INCLUDE_DESIGN_ROUTE = import.meta.env.VITE_INCLUDE_DESIGN_ROUTE !== false;

const SURFACE_TOKENS = [
  "--color-bg",
  "--color-surface",
  "--color-surface-2",
  "--color-surface-raised",
  "--color-sidebar-bg",
] as const;
const TEXT_TOKENS = ["--color-text", "--color-text-secondary", "--color-text-tertiary"] as const;
const HAIRLINE_TOKENS = ["--hairline-1", "--hairline-2", "--hairline-3"] as const;
const ACCENT_TOKENS = ["--color-accent", "--color-accent-soft", "--color-accent-soft-2"] as const;
const STATUS_TOKENS = [
  "--color-danger",
  "--color-danger-soft",
  "--color-success",
  "--color-success-soft",
  "--color-warning",
  "--color-warning-soft",
] as const;

const ALL_COLOR_TOKENS = [
  ...SURFACE_TOKENS,
  ...TEXT_TOKENS,
  ...HAIRLINE_TOKENS,
  ...ACCENT_TOKENS,
  ...STATUS_TOKENS,
] as const;

const TYPE_SAMPLES: Array<{ token: string; sample: string; family: string }> = [
  { token: "--type-hero", sample: "remstow", family: "serif" },
  { token: "--type-display", sample: "A thoughtful memory layer", family: "serif" },
  { token: "--type-h1", sample: "Document title", family: "serif" },
  { token: "--type-h2", sample: "Section header", family: "serif" },
  { token: "--type-h3", sample: "Subsection", family: "serif" },
  { token: "--type-prose", sample: "Sustained reading sets a slower pace.", family: "serif" },
  { token: "--type-body", sample: "Default UI body text, scanning pace.", family: "sans" },
  { token: "--type-ui", sample: "Labels, buttons, form fields", family: "sans" },
  { token: "--type-caption", sample: "Captions, secondary metadata", family: "sans" },
  { token: "--type-eyebrow", sample: "Eyebrow label", family: "sans" },
  { token: "--type-code", sample: "const accent = '#7a92c4';", family: "mono" },
];

const RADIUS_TOKENS = ["--radius-sm", "--radius-md", "--radius-lg"] as const;

function colorKind(t: string): "surface" | "text" | "hairline" | "accent" | "status" {
  if ((SURFACE_TOKENS as ReadonlyArray<string>).includes(t)) return "surface";
  if ((TEXT_TOKENS as ReadonlyArray<string>).includes(t)) return "text";
  if ((HAIRLINE_TOKENS as ReadonlyArray<string>).includes(t)) return "hairline";
  if ((ACCENT_TOKENS as ReadonlyArray<string>).includes(t)) return "accent";
  return "status";
}

function TokenSwatch(props: {
  token: string;
  kind: "surface" | "text" | "hairline" | "accent" | "status";
}) {
  const chipClass = () =>
    props.kind === "hairline"
      ? "h-px w-full self-center border-0"
      : "w-[34px] h-[34px] rounded-sm border border-hairline-2 shrink-0";
  return (
    <div class="flex items-center gap-3 border border-hairline-2 rounded-md p-3">
      <div class={chipClass()} style={{ background: `var(${props.token})` }} />
      <code class="font-mono text-[12px] text-fg-secondary">{props.token}</code>
    </div>
  );
}

function ThemeSwitcher() {
  const [current, setCurrent] = createSignal<string>("system");

  onMount(() => {
    setCurrent(getThemePreference());
  });

  const handleChange = (event: Event) => {
    const value = (event.target as HTMLSelectElement).value as "system" | ThemeId;
    applyTheme(value);
    setCurrent(value);
  };

  return (
    <label class="inline-flex flex-col gap-1">
      <span class="eyebrow-label">Theme</span>
      <select
        class="font-sans text-ui bg-surface-2 text-fg border border-hairline-2 rounded-sm px-2 h-8 cursor-pointer transition-colors duration-fast ease-remstow hover:border-hairline-1 focus:outline-none focus:border-accent"
        value={current()}
        onChange={handleChange}
      >
        <option value="system">System (auto)</option>
        <For each={Object.values(THEMES)}>
          {(theme) => <option value={theme.id}>{theme.displayName}</option>}
        </For>
      </select>
    </label>
  );
}

function Spec(props: ParentProps<{ name: string; desc?: string }>) {
  return (
    <div class="pt-[26px] pb-[26px] border-t border-hairline-3">
      <div class="mb-[18px]">
        <span class="spec-name">{props.name}</span>
        <Show when={props.desc}>
          <p class="font-sans text-[13px] text-fg-secondary mt-1 max-w-[640px] leading-[1.5] m-0">
            {props.desc}
          </p>
        </Show>
      </div>
      {props.children}
    </div>
  );
}

function GroupHeader(props: { title: string; note: string }) {
  return (
    <div class="pt-12 pb-2">
      <h2 class="font-serif text-[1.5rem] font-normal tracking-[-0.01em] text-fg m-0 mb-1">
        {props.title}
      </h2>
      <p class="font-sans text-[13px] text-fg-tertiary m-0">{props.note}</p>
    </div>
  );
}

function DesignPage() {
  const [segValue, setSegValue] = createSignal<"first" | "second" | "third">("second");
  const [toggleA, setToggleA] = createSignal(true);
  const [passphrase, setPassphrase] = createSignal("correct-horse-battery");
  const [passphraseRevealed, setPassphraseRevealed] = createSignal("correct-horse-battery");
  const [modalOpen, setModalOpen] = createSignal(false);

  const showcaseToasts: ReadonlyArray<ToastItem> = [
    {
      id: "info",
      message: "Copied to clipboard · ~4,218 tokens",
      tone: "info",
      durationMs: Infinity,
    },
    {
      id: "success",
      message: "Proposal accepted · written to notes/r2-backup.md",
      tone: "success",
      durationMs: Infinity,
    },
    {
      id: "warning",
      message: "Working offline — edits queued, will sync on reconnect.",
      tone: "warning",
      durationMs: Infinity,
    },
    {
      id: "err",
      message: "Decryption failed — this note could not be opened.",
      tone: "danger",
      durationMs: Infinity,
    },
  ];

  const menuItems: ReadonlyArray<ContextMenuItem> = [
    { label: "Rename", icon: "i-iconoir-edit-pencil", onSelect: () => {} },
    { label: "Duplicate", icon: "i-iconoir-copy", onSelect: () => {} },
    { label: "Move to trash", icon: "i-iconoir-trash", danger: true, onSelect: () => {} },
  ];

  return (
    <main class="max-w-[1080px] mx-auto px-6 pb-16">
      <header class="pt-14 pb-8 border-b border-hairline-3 flex items-end justify-between gap-4">
        <div>
          <Wordmark size="lg" />
          <p class="font-sans text-[14px] text-fg-secondary mt-[10px] m-0">
            v4 foundation · primitives + tokens · visual target for{" "}
            <code class="font-mono text-[12px]">/_design</code>
          </p>
        </div>
        <ThemeSwitcher />
      </header>

      {/* ===== TOKENS ===== */}
      <GroupHeader
        title="Tokens"
        note="The two-layer system resolves to these role tokens. Components reference roles only."
      />

      <Spec name="colour roles">
        <div class="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-[10px]">
          <For each={ALL_COLOR_TOKENS}>{(t) => <TokenSwatch token={t} kind={colorKind(t)} />}</For>
        </div>
      </Spec>

      <Spec
        name="type scale"
        desc="IBM Plex superfamily: Serif for the reading body (flips to Sans per preference); Mono for identity, labels, and structure; Sans for chrome."
      >
        <ul class="list-none p-0 m-0">
          <For each={TYPE_SAMPLES}>
            {(t) => (
              <li class="flex items-baseline gap-[22px] py-[14px] border-b border-hairline-3 last:border-b-0">
                <code class="font-mono text-[11px] text-fg-tertiary w-[150px] shrink-0">
                  {t.token}
                </code>
                <span class={`font-${t.family}`} style={{ "font-size": `var(${t.token})` }}>
                  {t.sample}
                </span>
              </li>
            )}
          </For>
        </ul>
      </Spec>

      <Spec name="spacing · radii · shadow">
        <div class="flex flex-wrap items-start gap-8">
          <div class="flex flex-col gap-2">
            <div class="flex items-end gap-1">
              <span
                class="bg-accent block"
                style={{ width: "var(--space-1)", height: "var(--space-1)" }}
              />
              <span
                class="bg-accent block"
                style={{ width: "var(--space-2)", height: "var(--space-2)" }}
              />
              <span
                class="bg-accent block"
                style={{ width: "var(--space-3)", height: "var(--space-3)" }}
              />
              <span
                class="bg-accent block"
                style={{ width: "var(--space-4)", height: "var(--space-4)" }}
              />
              <span
                class="bg-accent block"
                style={{ width: "var(--space-6)", height: "var(--space-6)" }}
              />
              <span
                class="bg-accent block"
                style={{ width: "var(--space-8)", height: "var(--space-8)" }}
              />
            </div>
            <span class="spec-cap">space 1 · 2 · 3 · 4 · 6 · 8</span>
          </div>
          <div class="flex flex-col gap-2 ml-8">
            <div class="flex items-end gap-3">
              <For each={RADIUS_TOKENS}>
                {(t) => (
                  <span
                    class="w-10 h-10 bg-surface-raised border border-hairline-1 block"
                    style={{ "border-radius": `var(${t})` }}
                  />
                )}
              </For>
            </div>
            <span class="spec-cap">radius sm · md · lg</span>
          </div>
          <div class="flex flex-col gap-2 ml-8">
            <div class="flex items-end gap-3">
              <span class="w-14 h-10 bg-surface-raised rounded-md shadow-popover block" />
              <span class="w-14 h-10 bg-surface-raised rounded-md shadow-modal block" />
            </div>
            <span class="spec-cap">shadow popover · modal</span>
          </div>
        </div>
      </Spec>

      {/* ===== PRIMITIVES ===== */}
      <GroupHeader
        title="Primitives"
        note="components/primitives/ — every variant, state, and size."
      />

      <Spec
        name="Wordmark"
        desc="Quicksand SemiBold lowercase logotype — matches the generated brand assets. Five sizes."
      >
        <div class="flex flex-wrap items-baseline gap-[28px]">
          <Wordmark size="xs" />
          <Wordmark size="sm" />
          <Wordmark size="md" />
          <Wordmark size="lg" />
        </div>
        <div class="flex mt-5">
          <Wordmark size="hero" />
        </div>
        <span class="spec-cap mt-2">xs · sm · md · lg · hero</span>
      </Spec>

      <Spec
        name="Brainmark"
        desc="The folded-paper brain, pictorial half of the identity — one icon style, identical in every theme. Generated raster — do not hand-edit."
      >
        <div class="flex flex-wrap items-center gap-[28px]">
          <Brainmark size={16} />
          <Brainmark size={20} />
          <Brainmark size={28} />
          <Brainmark size={48} />
          <Brainmark size={96} />
        </div>
        <span class="spec-cap mt-2">16 · 20 · 28 · 48 · 96</span>
      </Spec>

      <Spec name="Brand lockup" desc="Brainmark + Wordmark. The sidebar brand row; links home.">
        <A
          href="/"
          class="inline-flex items-center gap-2 no-underline focus-ring rounded-sm"
          aria-label="remstow home"
        >
          <Brainmark size={20} />
          <Wordmark size={18} />
        </A>
      </Spec>

      <Spec name="Button" desc="5 variants. Sizes sm/md/lg. Optional leading icon. Disabled state.">
        <div class="flex flex-wrap items-center gap-3">
          <Button variant="primary">Accept write</Button>
          <Button variant="secondary">Edit first</Button>
          <Button variant="ghost">Defer</Button>
          <Button variant="link">Open in editor</Button>
          <Button variant="danger">Discard</Button>
        </div>
        <span class="spec-cap mt-2">primary · secondary · ghost · link · danger</span>
        <div class="flex flex-wrap items-center gap-3 mt-4">
          <Button variant="primary" size="sm">
            Accept
          </Button>
          <Button variant="primary" size="md">
            Accept
          </Button>
          <Button variant="primary" size="lg">
            Accept
          </Button>
          <Button variant="secondary">
            <span class="i-iconoir-plus icon-sm" aria-hidden="true" />
            Add reference
          </Button>
          <Button disabled>Disabled</Button>
        </div>
        <span class="spec-cap mt-2">sm · md · lg · with icon · disabled</span>
      </Spec>

      <Spec name="Input" desc="Single-line field. Default, focused, invalid. Monospace optional.">
        <div class="flex flex-wrap items-start gap-3">
          <div class="flex flex-col gap-1.5 w-[280px]">
            <span class="eyebrow-label">Default</span>
            <Input placeholder="Note title" />
          </div>
          <div class="flex flex-col gap-1.5 w-[280px]">
            <span class="eyebrow-label">Focused</span>
            <Input value="R2 backup decision" class="!border-accent" readOnly />
          </div>
          <div class="flex flex-col gap-1.5 w-[280px]">
            <span class="eyebrow-label">Invalid</span>
            <Input invalid value="bad value" readOnly />
            <FieldHint tone="err">Must be a valid path.</FieldHint>
          </div>
          <div class="flex flex-col gap-1.5 w-[280px]">
            <span class="eyebrow-label">Monospace</span>
            <Input mono value="notes/sample-ref.md" readOnly />
          </div>
        </div>
      </Spec>

      <Spec name="PassphraseInput" desc="Like Input, with a show/hide toggle.">
        <div class="flex flex-wrap items-start gap-3">
          <div class="flex flex-col gap-2 items-start">
            <PassphraseInput
              id="d-passphrase-hidden"
              value={passphrase()}
              onValue={setPassphrase}
              autocomplete="off"
            />
            <span class="spec-cap">hidden</span>
          </div>
          <div class="flex flex-col gap-2 items-start">
            <PassphraseInput
              id="d-passphrase-revealed"
              value={passphraseRevealed()}
              onValue={setPassphraseRevealed}
              initiallyVisible
              autocomplete="off"
            />
            <span class="spec-cap">revealed</span>
          </div>
        </div>
      </Spec>

      <Spec
        name="Card"
        desc="Tones: default / warning / danger (top border). Elevations flat / raised. Header + footer hairlines. Padding sm/md/lg."
      >
        <div class="flex flex-wrap items-stretch gap-3">
          <Card elevation="flat" padding="md" class="w-[220px]">
            <h3 class="font-serif text-[1.0625rem] text-fg m-0 mb-1.5">Flat card</h3>
            <p class="text-[13px] text-fg-secondary leading-[1.55] m-0">
              Default surface for queue entries and panels.
            </p>
          </Card>
          <Card elevation="raised" padding="md" class="w-[220px]">
            <h3 class="font-serif text-[1.0625rem] text-fg m-0 mb-1.5">Raised card</h3>
            <p class="text-[13px] text-fg-secondary leading-[1.55] m-0">
              Modals and popovers; floats over content.
            </p>
          </Card>
          <Card
            elevation="flat"
            padding="md"
            class="w-[220px]"
            header={<span class="eyebrow-label">with header &amp; footer</span>}
            footer={
              <div class="flex justify-end gap-2">
                <Button variant="ghost" size="sm">
                  Cancel
                </Button>
                <Button variant="primary" size="sm">
                  Confirm
                </Button>
              </div>
            }
          >
            <p class="text-[13px] text-fg-secondary leading-[1.55] m-0">
              Header and footer slots with hairlines.
            </p>
          </Card>
        </div>
        <div class="flex flex-wrap items-stretch gap-3 mt-[14px]">
          <Card elevation="flat" tone="warning" padding="md" class="w-[220px]">
            <p class="text-[13px] text-fg-secondary leading-[1.55] m-0">
              Warning tone — stale, needs attention.
            </p>
          </Card>
          <Card elevation="flat" tone="danger" padding="md" class="w-[220px]">
            <p class="text-[13px] text-fg-secondary leading-[1.55] m-0">
              Danger tone — destructive or failed.
            </p>
          </Card>
        </div>
        <span class="spec-cap mt-2">flat · raised · with header/footer · warning · danger</span>
      </Spec>

      <Spec name="Badge" desc="Inline pill, mono eyebrow-scale text. Six tones.">
        <div class="flex flex-wrap items-center gap-3">
          <Badge tone="default">default</Badge>
          <Badge tone="accent">new note</Badge>
          <Badge tone="success">active</Badge>
          <Badge tone="danger">delete</Badge>
          <Badge tone="warning">conflicted</Badge>
          <Badge tone="optional">optional</Badge>
        </div>
      </Spec>

      <Spec
        name="Modal"
        desc="Frosted overlay, centred raised card, close top-right. shadow-modal."
      >
        <div class="relative h-[300px] rounded-md overflow-hidden border border-hairline-3">
          <div class="absolute inset-0 bg-black/50 backdrop-blur-[3px] flex items-center justify-center p-5">
            <div class="bg-surface-raised border border-hairline-1 rounded-lg shadow-modal w-full max-w-[380px] relative">
              <button
                type="button"
                class="absolute top-3 right-3 text-fg-tertiary hover:text-fg p-1.5 rounded-sm"
                aria-label="Close"
              >
                <span class="i-iconoir-xmark block w-4 h-4" aria-hidden="true" />
              </button>
              <div class="px-7 pt-6 pb-7">
                <h3 class="font-serif text-[1.25rem] text-fg m-0 mb-[10px]">Add MCP client</h3>
                <p class="text-[13px] text-fg-secondary leading-[1.55] m-0 mb-[18px]">
                  Pairing gives this client read-and-propose access while active. Revoke any time.
                </p>
                <div class="mb-[18px]">
                  <Input placeholder="e.g. Claude Code on laptop" class="w-full" />
                </div>
                <div class="flex justify-end gap-2">
                  <Button variant="ghost" size="sm">
                    Cancel
                  </Button>
                  <Button variant="primary" size="sm">
                    Continue
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </div>
        <div class="flex items-center gap-3 mt-4">
          <Button variant="primary" size="sm" onClick={() => setModalOpen(true)}>
            Open modal
          </Button>
          <span class="font-sans text-[13px] text-fg-tertiary">interactive</span>
        </div>
        <Show when={modalOpen()}>
          <Modal open={modalOpen()} onClose={() => setModalOpen(false)} labelledBy="d-modal-title">
            <ModalHeader id="d-modal-title">Add MCP client</ModalHeader>
            <ModalBody>
              <p class="m-0 text-fg-secondary text-caption leading-relaxed">
                Pairing gives this client read-and-propose access while active. Revoke any time.
              </p>
              <Input placeholder="e.g. Claude Code on laptop" />
            </ModalBody>
            <ModalFooter>
              <Button variant="ghost" size="sm" onClick={() => setModalOpen(false)}>
                Cancel
              </Button>
              <Button variant="primary" size="sm" onClick={() => setModalOpen(false)}>
                Continue
              </Button>
            </ModalFooter>
          </Modal>
        </Show>
      </Spec>

      <Spec
        name="Toast"
        desc="Bottom-right notification, auto-dismiss. 4 variants. shadow-popover."
      >
        <p class="font-sans text-[13px] text-fg-tertiary m-0 mb-3">
          Live stack renders bottom-right. Pinned below for inspection.
        </p>
        <ToastStack toasts={showcaseToasts} onDismiss={() => {}} />
        <span class="spec-cap mt-2">info · success · warning · danger</span>
      </Spec>

      <Spec
        name="ContextMenu"
        desc="Keyboard-navigable, portalled. Optional icon per item; danger style for destructive."
      >
        <StaticContextMenu items={menuItems} />
      </Spec>

      <Spec name="SearchInput" desc="Search icon + input, label-wrapped. Sits on surface-2.">
        <SearchInput placeholder="Search notes…" class="w-[280px]" />
      </Spec>

      <Spec
        name="ListRow"
        desc="Hover, focus ring, depth indent. Variants default / secondary / tertiary / accent (active) / trashed. Renders as button, a, or div."
      >
        <div class="w-[360px] border border-hairline-3 rounded-md overflow-hidden">
          <ul class="flex flex-col list-none p-0 m-0">
            <li>
              <ListRow depth={0} tone="secondary">
                <span class="i-iconoir-nav-arrow-right icon-sm" aria-hidden="true" />
                <span class="flex-1 min-w-0 truncate">projects</span>
              </ListRow>
            </li>
            <li>
              <ListRow depth={1} tone="secondary">
                <span class="flex-1 min-w-0 truncate">remstow</span>
              </ListRow>
            </li>
            <li>
              <ListRow depth={2} active>
                <span class="flex-1 min-w-0 truncate">index</span>
              </ListRow>
            </li>
            <li>
              <ListRow depth={2} tone="secondary">
                <span class="flex-1 min-w-0 truncate">build-plan</span>
              </ListRow>
            </li>
            <li>
              <ListRow depth={1} tone="tertiary">
                <span class="flex-1 min-w-0 truncate">archived note</span>
              </ListRow>
            </li>
            <li>
              <ListRow depth={1} tone="trashed">
                <span class="flex-1 min-w-0 truncate">deleted draft</span>
              </ListRow>
            </li>
          </ul>
        </div>
        <span class="spec-cap mt-2">
          folder · nested · accent (active) · secondary · tertiary · trashed
        </span>
      </Spec>

      <Spec
        name="SegmentedControl · Toggle"
        desc="Pill-tab group (sm/md). Switch 36×20, off = hairline, on = accent fill."
      >
        <div class="flex flex-wrap items-end gap-[28px]">
          <div class="flex flex-col gap-2 items-start">
            <SegmentedControl
              ariaLabel="Sort md"
              options={[
                { value: "first", label: "Newest" },
                { value: "second", label: "Oldest" },
                { value: "third", label: "By source" },
              ]}
              value={segValue()}
              onChange={setSegValue}
            />
            <span class="spec-cap">md</span>
          </div>
          <div class="flex flex-col gap-2 items-start">
            <SegmentedControl
              ariaLabel="Sort sm"
              size="sm"
              options={[
                { value: "first", label: "Newest" },
                { value: "second", label: "Oldest" },
                { value: "third", label: "By source" },
              ]}
              value={segValue()}
              onChange={setSegValue}
            />
            <span class="spec-cap">sm</span>
          </div>
          <div class="flex flex-col gap-2 items-start">
            <Toggle ariaLabel="Toggle" checked={toggleA()} onChange={setToggleA} />
            <span class="spec-cap">{toggleA() ? "on" : "off"}</span>
          </div>
        </div>
      </Spec>

      <Spec
        name="PageHeader"
        desc="Serif title, optional eyebrow, description, right-aligned actions slot."
      >
        <div class="bg-surface-2 border border-hairline-3 rounded-md p-7">
          <PageHeader
            eyebrow="Reviewing"
            title="Pending writes"
            description="Proposals from connected agents, awaiting your triage. Nothing enters the vault until you accept it."
            actions={
              <>
                <Button variant="ghost" size="sm">
                  Filter
                </Button>
                <Button variant="secondary" size="sm">
                  Accept all
                </Button>
              </>
            }
          />
        </div>
      </Spec>

      <Spec
        name="Divider · Eyebrow · SaveStatus"
        desc="Hairline rule (plain + labelled). Small-caps label. Inline save indicator."
      >
        <div class="bg-surface-2 border border-hairline-3 rounded-md p-7">
          <Divider />
          <DividerLabelled label="OR" class="my-[18px]" />
          <div class="flex flex-wrap items-center gap-[28px]">
            <span class="eyebrow-label">Composer defaults</span>
            <SaveStatus state="saving" />
            <SaveStatus state="saved" />
            <SaveStatus state="dirty" />
            <SaveStatus state="conflict" />
            <SaveStatus state="error" />
          </div>
        </div>
      </Spec>

      {/* ===== SHELL PRIMITIVES ===== */}
      <GroupHeader title="Shell primitives" note="Building blocks of the v6.1 editor shell." />

      <Spec
        name="ReviewRow"
        desc="Pinned-to-top 'To review' entry. Tray icon + label + accent-filled mono count badge. Default and active (inset accent border) states."
      >
        <div class="flex flex-wrap gap-3">
          <div class="bg-sidebar p-3 rounded-md border border-hairline-3 w-[280px]">
            <ReviewRow count={3} />
          </div>
          <div class="bg-sidebar p-3 rounded-md border border-hairline-3 w-[280px]">
            <ReviewRow count={3} active />
          </div>
        </div>
        <span class="spec-cap mt-2">default · active</span>
      </Spec>

      <Spec
        name="TypeGroup"
        desc="Collapsible group head for note-type buckets in the sidebar. Chevron + uppercase mono name + count + hover-only add. Named .type-group to avoid collision with v4's section .group."
      >
        <div class="flex flex-wrap gap-3">
          <div class="bg-sidebar py-2 w-[280px] rounded-md border border-hairline-3">
            <TypeGroup name="Decisions" open>
              <NoteRow active>035 — unocss for styling</NoteRow>
              <NoteRow>034 — styling and icon system</NoteRow>
            </TypeGroup>
          </div>
          <div class="bg-sidebar py-2 w-[280px] rounded-md border border-hairline-3">
            <TypeGroup name="Projects" />
          </div>
        </div>
        <span class="spec-cap mt-2">expanded · with active child · collapsed</span>
      </Spec>

      <Spec
        name="NoteRow"
        desc="A note entry inside a TypeGroup. Default, hover, and active (accent left-border + soft-accent background) states."
      >
        <div class="bg-sidebar py-1 w-[280px] rounded-md border border-hairline-3">
          <NoteRow>a regular note</NoteRow>
          <NoteRow active>active note (selected)</NoteRow>
        </div>
        <span class="spec-cap mt-2">default · active</span>
      </Spec>

      <Spec
        name="SidebarFooter"
        desc="Account dot + truncated identifier + Settings button + Sign-out button (sign-out hovers to danger)."
      >
        <div class="bg-sidebar w-[280px] rounded-md border border-hairline-3 overflow-hidden">
          <SidebarFooter accountSuffix="…1F2C" />
        </div>
      </Spec>

      {/* ===== TOOLBAR PRIMITIVES ===== */}
      <GroupHeader
        title="Toolbar primitives"
        note="The chrome-free floating toolbar at the top of the main pane. Sticky, transparent, no border. Two surface variants share the shell."
      />

      <Spec
        name="Toolbar · editor"
        desc="Formatting controls for note bodies. Headings, marks, lists, link. No background, no blur, no border-bottom."
      >
        <div class="bg-page border border-hairline-3 rounded-md overflow-hidden">
          <Toolbar>
            <ToolbarBtn>
              <span class="font-mono text-[11.5px] font-semibold px-[2px]">H1</span>
            </ToolbarBtn>
            <ToolbarBtn>
              <span class="font-mono text-[11.5px] font-semibold px-[2px]">H2</span>
            </ToolbarBtn>
            <ToolbarBtn>
              <span class="font-mono text-[11.5px] font-semibold px-[2px]">H3</span>
            </ToolbarBtn>
            <ToolbarSep />
            <ToolbarBtn>
              <span class="i-iconoir-bold w-[15px] h-[15px]" aria-hidden="true" />
            </ToolbarBtn>
            <ToolbarBtn active>
              <span class="i-iconoir-italic w-[15px] h-[15px]" aria-hidden="true" />
            </ToolbarBtn>
            <ToolbarBtn>
              <span class="i-iconoir-strikethrough w-[15px] h-[15px]" aria-hidden="true" />
            </ToolbarBtn>
            <ToolbarBtn>
              <span class="i-iconoir-code w-[15px] h-[15px]" aria-hidden="true" />
            </ToolbarBtn>
            <ToolbarSep />
            <ToolbarBtn>
              <span class="i-iconoir-list w-[15px] h-[15px]" aria-hidden="true" />
            </ToolbarBtn>
            <ToolbarBtn>
              <span class="i-iconoir-numbered-list-left w-[15px] h-[15px]" aria-hidden="true" />
            </ToolbarBtn>
            <ToolbarBtn>
              <span class="i-iconoir-quote w-[15px] h-[15px]" aria-hidden="true" />
            </ToolbarBtn>
            <ToolbarSep />
            <ToolbarBtn>
              <span class="i-iconoir-link w-[15px] h-[15px]" aria-hidden="true" />
            </ToolbarBtn>
            <ToolbarSpacer />
            <ToolbarStat>
              <span class="i-iconoir-check w-3 h-3 text-success" aria-hidden="true" />
              Saved
            </ToolbarStat>
          </Toolbar>
        </div>
      </Spec>

      <Spec
        name="Toolbar · composer"
        desc="Format toggle (XML/JSON/Plain segmented) + token count + percent-of-window + primary Copy CTA."
      >
        <div class="bg-page border border-hairline-3 rounded-md overflow-hidden">
          <Toolbar>
            <ToolbarSeg>
              <ToolbarSegOpt active>XML</ToolbarSegOpt>
              <ToolbarSegOpt>JSON</ToolbarSegOpt>
              <ToolbarSegOpt>Plain</ToolbarSegOpt>
            </ToolbarSeg>
            <ToolbarSep />
            <ToolbarStat>
              <span class="i-iconoir-clock w-3 h-3" aria-hidden="true" />
              4,218 tokens
            </ToolbarStat>
            <ToolbarStat class="text-fg-tertiary">· 2.1% of 200k</ToolbarStat>
            <ToolbarSpacer />
            <ToolbarCta>
              <span class="i-iconoir-copy w-[13px] h-[13px]" aria-hidden="true" />
              Copy
            </ToolbarCta>
          </Toolbar>
        </div>
      </Spec>

      <Spec
        name="RefChip"
        desc="Inline reference — mono path on accent-soft background. Optional § section pip. Variants: plain · with section · warn (anchor not found) · danger (note deleted)."
      >
        <div class="bg-surface-2 border border-hairline-3 rounded-md p-7">
          <p class="font-serif text-[1.0625rem] leading-[1.85] text-fg-secondary m-0">
            Inline ref: <RefChip path="@projects/remstow/index" />. With section:{" "}
            <RefChip path="@decisions/styling-guide" section="decision" />. Anchor not found:{" "}
            <RefChip path="@specs/data-model" section="missing" variant="warn" />. Deleted:{" "}
            <RefChip path="@deleted/note" variant="danger" />.
          </p>
        </div>
        <span class="spec-cap mt-2">plain · with §section · warn · danger</span>
      </Spec>

      {/* ===== FRONTMATTER FORM PRIMITIVES ===== */}
      <GroupHeader
        title="Frontmatter form primitives"
        note="The right pane's typed form. Required fields visible, optional under disclosure."
      />

      <Spec
        name="RightPane"
        desc="Collapsible container — eyebrow label + collapse button + scrollable body."
      >
        <div class="max-w-[320px] border border-hairline-3 rounded-md overflow-hidden">
          <RightPane label="Frontmatter">
            <p class="text-[12px] text-fg-tertiary m-0 my-[6px]">→ form rows go here</p>
          </RightPane>
        </div>
      </Spec>

      <Spec
        name="FormRow · FormSelect · FormInput"
        desc="One field per row. Label variants: required (accent asterisk), locked (· locked suffix), plain. Input variants: sans, mono, locked."
      >
        <div class="max-w-[320px] px-[18px] py-[14px] bg-sidebar border border-hairline-3 rounded-md">
          <FormRow label="type" required>
            <FormSelect value="decision" />
          </FormRow>
          <FormRow label="status" required>
            <FormSelect value="proposed" />
          </FormRow>
          <FormRow label="date" required>
            <FormInput mono value="2026-05-29" readOnly />
          </FormRow>
          <FormRow label="type" locked>
            <FormInput mono locked value="composer" />
          </FormRow>
          <FormRow label="target_model">
            <FormInput value="Claude Sonnet 4.6" readOnly />
          </FormRow>
        </div>
        <span class="spec-cap mt-2">
          required (select) · required (select) · required (mono input) · locked · plain
        </span>
      </Spec>

      <Spec
        name="FormDisclosure"
        desc="'N optional fields ▾' expander. Collapsed by default; auto-expands when any wrapped field has a value."
      >
        <div class="flex flex-wrap gap-3">
          <div class="px-[18px] py-[14px] bg-sidebar border border-hairline-3 rounded-md w-[320px]">
            <FormDisclosure label="3 optional fields" />
          </div>
          <div class="px-[18px] py-[14px] bg-sidebar border border-hairline-3 rounded-md w-[320px]">
            <FormDisclosure label="3 optional fields" open>
              <FormRow label="supersedes">
                <FormInput mono value="decisions/sidebar-nav" readOnly />
              </FormRow>
              <FormRow label="project">
                <FormInput value="remstow" readOnly />
              </FormRow>
            </FormDisclosure>
          </div>
        </div>
        <span class="spec-cap mt-2">collapsed · expanded</span>
      </Spec>

      <Spec name="FormTags" desc="Tag chips with dashed '+ tag' add affordance.">
        <div class="max-w-[320px] px-[18px] py-[14px] bg-sidebar border border-hairline-3 rounded-md">
          <FormTags tags={["remstow", "data-model", "design-system"]} />
        </div>
      </Spec>

      {/* ===== COMPOSER BODY PRIMITIVES ===== */}
      <GroupHeader
        title="Composer body primitives"
        note="Building blocks of the composing surface body. Shares the editor's thoughtful aesthetic — same serif, same hairlines — with composer-specific structures."
      />

      <Spec
        name="CompositionSection"
        desc="Section heading for composer body groupings (References, Custom instructions). Serif h2 + optional mono hint + bottom hairline."
      >
        <div class="bg-surface-2 border border-hairline-3 rounded-md p-7">
          <CompositionSection title="References" hint="4 included · drag to reorder" />
        </div>
      </Spec>

      <Spec
        name="ComposeDescription"
        desc="Optional italic-serif descriptor — sets future-you context for what the composer is for."
      >
        <div class="bg-surface-2 border border-hairline-3 rounded-md p-7">
          <ComposeDescription>
            A reusable bundle for drafting new ADRs against the remstow canon — pulls the index, the
            styling-and-icon decisions, the data model spec, and recent build-plan notes.
          </ComposeDescription>
        </div>
      </Spec>

      <Spec
        name="RefRow"
        desc="A single reference in the composer's refs list. Drag handle + mono path + optional § section pip + token count + remove button."
      >
        <div class="bg-surface-2 border border-hairline-3 rounded-md p-7">
          <div class="flex flex-col gap-1">
            <RefRow path="@projects/remstow/index" tokens={312} />
            <RefRow path="@specs/data-model" section="blob-types" tokens={684} />
          </div>
        </div>
        <span class="spec-cap mt-2">plain · with §section</span>
      </Spec>

      <Spec
        name="RefAdd"
        desc="Dashed '+ Add a reference' affordance below the refs list. Opens a note picker."
      >
        <div class="bg-surface-2 border border-hairline-3 rounded-md p-7">
          <RefAdd />
        </div>
      </Spec>

      <Spec
        name="Instructions"
        desc="Free-form serif text for custom prompts prepended to the bundle. Surface-2 background, hairline border, minimum 100px tall."
      >
        <div class="bg-surface-2 border border-hairline-3 rounded-md p-7">
          <Instructions>
            Help me draft a new ADR. Match the format of the existing ones in{" "}
            <RefChip path="@decisions/" />. Propose first — don't add a status of accepted. Keep the
            language direct; no padding. Use Oxford spelling.
          </Instructions>
        </div>
      </Spec>
    </main>
  );
}

/**
 * The real `<ContextMenu>` portals to body and clamps to viewport coordinates,
 * which is great in production but awkward inside an inline showcase frame.
 * Render the same markup statically so it can sit alongside the other primitives.
 */
function StaticContextMenu(props: { items: ReadonlyArray<ContextMenuItem> }) {
  return (
    <div
      role="menu"
      aria-orientation="vertical"
      class="inline-block min-w-[200px] rounded-md border border-hairline-1 bg-surface-raised shadow-popover py-1"
    >
      <For each={props.items}>
        {(item) => (
          <div
            role="menuitem"
            tabIndex={-1}
            class={`flex items-center gap-2 px-3 py-1.5 font-sans text-[13px] rounded-sm ${
              item.danger ? "text-danger" : "text-fg"
            }`}
          >
            {item.icon ? (
              <span aria-hidden="true" class={`${item.icon} icon-sm`} />
            ) : (
              <span aria-hidden="true" class="icon-sm" />
            )}
            <span class="flex-1 min-w-0 truncate">{item.label}</span>
          </div>
        )}
      </For>
    </div>
  );
}

export default function DesignRoute() {
  return (
    <Show
      when={INCLUDE_DESIGN_ROUTE}
      fallback={
        <>
          <HttpStatusCode code={404} />
          <main class="min-h-[60vh] flex flex-col items-center justify-center gap-3">
            <Wordmark size="lg" />
            <p class="text-body text-fg-secondary">Not found.</p>
          </main>
        </>
      }
    >
      <DesignPage />
    </Show>
  );
}
