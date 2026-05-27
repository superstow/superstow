import { HttpStatusCode } from "@solidjs/start";
import { createSignal, For, onMount, Show } from "solid-js";
import { Badge } from "@/components/primitives/Badge";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import type { ContextMenuItem } from "@/components/primitives/ContextMenu";
import { Divider } from "@/components/primitives/Divider";
import { DividerLabelled } from "@/components/primitives/DividerLabelled";
import { FieldHint } from "@/components/primitives/FieldHint";
import { Input } from "@/components/primitives/Input";
import { ListRow } from "@/components/primitives/ListRow";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/primitives/Modal";
import { PageHeader } from "@/components/primitives/PageHeader";
import { PassphraseInput } from "@/components/primitives/PassphraseInput";
import { SaveStatus } from "@/components/primitives/SaveStatus";
import { SearchInput } from "@/components/primitives/SearchInput";
import { SegmentedControl } from "@/components/primitives/SegmentedControl";
import { type ToastItem, ToastStack } from "@/components/primitives/Toast";
import { Toggle } from "@/components/primitives/Toggle";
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

const TYPE_SAMPLES: Array<{ token: string; sample: string; family: string }> = [
  { token: "--type-hero", sample: "mondview", family: "serif" },
  { token: "--type-display", sample: "A calm memory layer", family: "serif" },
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

function TokenSwatch(props: {
  token: string;
  kind: "surface" | "text" | "hairline" | "accent" | "status";
}) {
  const chipClass = () =>
    props.kind === "hairline"
      ? "h-px w-full self-center border-0"
      : "w-9 h-9 rounded-sm border border-hairline-2";
  return (
    <div class="flex items-center gap-3">
      <div class={chipClass()} style={{ background: `var(${props.token})` }} />
      <code class="font-mono text-caption text-fg-secondary">{props.token}</code>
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
        class="font-sans text-ui bg-surface-2 text-fg border border-hairline-2 rounded-sm px-2 h-8 cursor-pointer transition-colors duration-fast ease-mondview hover:border-hairline-1 focus:outline-none focus:border-accent"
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
    { label: "Rename", icon: "i-lucide-pencil", onSelect: () => {} },
    { label: "Duplicate", icon: "i-lucide-copy", onSelect: () => {} },
    { label: "Move to trash", icon: "i-lucide-trash-2", danger: true, onSelect: () => {} },
  ];

  return (
    <main class="max-w-5xl mx-auto px-8 py-12 flex flex-col gap-10">
      <header class="flex items-center justify-between pb-6 border-b border-hairline-3">
        <Wordmark size="lg" />
        <ThemeSwitcher />
      </header>

      <section class="flex flex-col gap-4">
        <span class="spec-name">01 — Identity</span>
        <div class="flex items-baseline gap-8 flex-wrap">
          <Wordmark size="hero" />
          <Wordmark size="lg" />
          <Wordmark size="md" />
          <Wordmark size="sm" />
          <Wordmark size="xs" />
        </div>
      </section>

      <Divider weight="default" />

      <section class="flex flex-col gap-4">
        <span class="spec-name">02 — Tokens · Surfaces</span>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
          <For each={SURFACE_TOKENS}>{(t) => <TokenSwatch token={t} kind="surface" />}</For>
        </div>

        <span class="spec-name">02 — Tokens · Text</span>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
          <For each={TEXT_TOKENS}>{(t) => <TokenSwatch token={t} kind="text" />}</For>
        </div>

        <span class="spec-name">02 — Tokens · Hairlines</span>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
          <For each={HAIRLINE_TOKENS}>{(t) => <TokenSwatch token={t} kind="hairline" />}</For>
        </div>

        <span class="spec-name">02 — Tokens · Accent</span>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
          <For each={ACCENT_TOKENS}>{(t) => <TokenSwatch token={t} kind="accent" />}</For>
        </div>

        <span class="spec-name">02 — Tokens · Status</span>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
          <For each={STATUS_TOKENS}>{(t) => <TokenSwatch token={t} kind="status" />}</For>
        </div>

        <span class="spec-name">02 — Tokens · Elevation</span>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
          <div class="flex items-center gap-3">
            <div class="w-9 h-9 rounded-md bg-surface-raised border border-hairline-1 shadow-popover" />
            <code class="font-mono text-caption text-fg-secondary">--shadow-popover</code>
          </div>
          <div class="flex items-center gap-3">
            <div class="w-9 h-9 rounded-md bg-surface-raised border border-hairline-1 shadow-modal" />
            <code class="font-mono text-caption text-fg-secondary">--shadow-modal</code>
          </div>
        </div>
      </section>

      <Divider weight="default" />

      <section class="flex flex-col gap-4">
        <span class="spec-name">03 — Type scale</span>
        <ul class="list-none p-0 m-0 flex flex-col gap-3">
          <For each={TYPE_SAMPLES}>
            {(t) => (
              <li class="grid grid-cols-[220px_1fr] items-baseline gap-4">
                <code class="font-mono text-caption text-fg-tertiary">{t.token}</code>
                <span class={`font-${t.family}`} style={{ "font-size": `var(${t.token})` }}>
                  {t.sample}
                </span>
              </li>
            )}
          </For>
        </ul>
      </section>

      <Divider weight="default" />

      <section class="flex flex-col gap-5">
        <span class="spec-name">spacing · radii · shadow</span>
        <div class="flex flex-wrap items-start gap-12">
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
          <div class="flex flex-col gap-2">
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
          <div class="flex flex-col gap-2">
            <div class="flex items-end gap-3">
              <span class="w-14 h-10 bg-surface-raised rounded-md shadow-popover block" />
              <span class="w-14 h-10 bg-surface-raised rounded-md shadow-modal block" />
            </div>
            <span class="spec-cap">shadow popover · modal</span>
          </div>
        </div>
      </section>

      <Divider weight="default" />

      <section class="flex flex-col gap-4">
        <span class="spec-name">PageHeader</span>
        <p class="font-sans text-caption text-fg-secondary m-0">
          Serif title, optional eyebrow, description, right-aligned actions slot.
        </p>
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
      </section>

      <section class="flex flex-col gap-5">
        <span class="spec-name">Button</span>
        <p class="font-sans text-caption text-fg-secondary m-0">
          5 variants. Sizes sm/md/lg. Optional leading icon. Disabled state.
        </p>
        <div class="flex flex-col gap-1">
          <div class="flex gap-3 flex-wrap items-center">
            <Button variant="primary">Accept write</Button>
            <Button variant="secondary">Edit first</Button>
            <Button variant="ghost">Defer</Button>
            <Button variant="link">Open in editor</Button>
            <Button variant="danger">Discard</Button>
          </div>
          <span class="spec-cap mt-2">primary · secondary · ghost · link · danger</span>
        </div>
        <div class="flex flex-col gap-1">
          <div class="flex gap-3 flex-wrap items-center">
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
              <span class="i-lucide-plus icon-sm" aria-hidden="true" />
              Add reference
            </Button>
            <Button disabled>Disabled</Button>
          </div>
          <span class="spec-cap mt-2">sm · md · lg · with icon · disabled</span>
        </div>
      </section>

      <section class="flex flex-col gap-4">
        <span class="spec-name">07 — Badge</span>
        <div class="flex gap-2 flex-wrap items-center">
          <Badge tone="default">default</Badge>
          <Badge tone="accent">new note</Badge>
          <Badge tone="success">active</Badge>
          <Badge tone="danger">delete</Badge>
          <Badge tone="warning">conflicted</Badge>
          <Badge tone="optional">optional</Badge>
        </div>
      </section>

      <section class="flex flex-col gap-4">
        <span class="spec-name">08 — Input</span>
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
      </section>

      <section class="flex flex-col gap-4">
        <span class="spec-name">SearchInput</span>
        <SearchInput placeholder="Search notes…" class="max-w-[400px]" />
      </section>

      <section class="flex flex-col gap-4">
        <span class="spec-name">09 — Segmented control & toggle</span>
        <div class="flex flex-wrap items-end gap-6">
          <div class="flex flex-col gap-1.5 items-start">
            <span class="eyebrow-label">md</span>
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
          </div>
          <div class="flex flex-col gap-1.5 items-start">
            <span class="eyebrow-label">sm</span>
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
          </div>
          <div class="flex flex-col gap-1.5 items-start">
            <span class="eyebrow-label">toggle</span>
            <div class="flex items-center gap-3">
              <Toggle ariaLabel="Toggle A" checked={toggleA()} onChange={setToggleA} />
            </div>
          </div>
        </div>
      </section>

      <section class="flex flex-col gap-4">
        <span class="spec-name">10 — List rows</span>
        <Card elevation="flat" padding="none" class="bg-sidebar">
          <ul class="flex flex-col gap-0.5 list-none p-2 m-0">
            <li>
              <ListRow depth={0} tone="secondary">
                <span class="i-lucide-folder icon-sm" aria-hidden="true" />
                <span class="flex-1 min-w-0 truncate">inbox</span>
              </ListRow>
            </li>
            <li>
              <ListRow depth={1} tone="secondary">
                <span class="flex-1 min-w-0 truncate">first-note</span>
              </ListRow>
            </li>
            <li>
              <ListRow depth={1} active>
                <span class="flex-1 min-w-0 truncate">second-note (active)</span>
              </ListRow>
            </li>
            <li>
              <ListRow depth={1} tone="trashed">
                <span class="flex-1 min-w-0 truncate">trashed-note</span>
              </ListRow>
            </li>
          </ul>
        </Card>
      </section>

      <section class="flex flex-col gap-4">
        <span class="spec-name">11 — Cards</span>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <Card elevation="flat" padding="md">
            <h3 class="font-serif text-h3 text-fg m-0">Flat card</h3>
            <p class="text-body text-fg-secondary m-0 mt-2">
              Default surface, hairline-2 border, 24px padding.
            </p>
          </Card>
          <Card elevation="raised" padding="md">
            <h3 class="font-serif text-h3 text-fg m-0">Raised card</h3>
            <p class="text-body text-fg-secondary m-0 mt-2">
              Surface-raised, hairline-1 border. For modals and popovers.
            </p>
          </Card>
          <Card elevation="flat" tone="danger" padding="md">
            <h3 class="font-serif text-h3 text-fg m-0">Danger tone</h3>
            <p class="text-body text-fg-secondary m-0 mt-2">
              For destructive states and conflict warnings.
            </p>
          </Card>
          <Card elevation="flat" tone="warning" padding="md">
            <h3 class="font-serif text-h3 text-fg m-0">Warning tone</h3>
            <p class="text-body text-fg-secondary m-0 mt-2">
              For overlaps, stale reads, soft conflicts.
            </p>
          </Card>
          <Card
            elevation="flat"
            padding="md"
            header={<span class="eyebrow-label">With header & footer</span>}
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
            <p class="text-body text-fg-secondary m-0">
              Header and footer slots come from the same padding scale, with hairlines between.
            </p>
          </Card>
        </div>
      </section>

      <section class="flex flex-col gap-4">
        <span class="spec-name">12 — Dividers</span>
        <div class="flex flex-col">
          <p class="text-body text-fg-secondary m-0">whisper</p>
          <Divider />
          <p class="text-body text-fg-secondary m-0">default</p>
          <Divider weight="default" />
          <p class="text-body text-fg-secondary m-0">strong</p>
          <Divider weight="strong" />
          <DividerLabelled label="OR" class="my-6" />
        </div>
      </section>

      <section class="flex flex-col gap-4">
        <span class="spec-name">13 — Passphrase & field hints</span>
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 max-w-[640px]">
          <label for="d-passphrase-hidden" class="flex flex-col gap-1.5">
            <span class="eyebrow-label">Hidden</span>
            <PassphraseInput
              id="d-passphrase-hidden"
              value={passphrase()}
              onValue={setPassphrase}
              autocomplete="off"
            />
          </label>
          <label for="d-passphrase-revealed" class="flex flex-col gap-1.5">
            <span class="eyebrow-label">Revealed</span>
            <PassphraseInput
              id="d-passphrase-revealed"
              value={passphraseRevealed()}
              onValue={setPassphraseRevealed}
              initiallyVisible
              autocomplete="off"
            />
          </label>
          <label for="d-input-mono" class="flex flex-col gap-1.5">
            <span class="eyebrow-label">Path</span>
            <Input id="d-input-mono" mono value="notes/sample-ref.md" readOnly />
            <FieldHint>Monospace variant — paths and refs.</FieldHint>
          </label>
          <label for="d-input-invalid" class="flex flex-col gap-1.5">
            <span class="eyebrow-label">Invalid</span>
            <Input id="d-input-invalid" invalid value="bad value" readOnly />
            <FieldHint tone="err">Must be a valid path.</FieldHint>
          </label>
        </div>
      </section>

      <section class="flex flex-col gap-4">
        <span class="spec-name">14 — Save status</span>
        <div class="flex gap-6 flex-wrap items-center">
          <SaveStatus state="saving" />
          <SaveStatus state="saved" />
          <SaveStatus state="dirty" />
          <SaveStatus state="conflict" />
          <SaveStatus state="error" />
        </div>
      </section>

      <section class="flex flex-col gap-4">
        <span class="spec-name">15 — Modal</span>
        <div class="flex gap-3 items-center">
          <Button variant="primary" size="sm" onClick={() => setModalOpen(true)}>
            Open modal
          </Button>
          <span class="text-caption text-fg-tertiary">
            Frosted overlay · centred raised card · close top-right
          </span>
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
      </section>

      <section class="flex flex-col gap-4">
        <span class="spec-name">16 — Toast</span>
        <p class="text-caption text-fg-tertiary m-0">
          Live stack (bottom-right). Static markup, both pinned for inspection.
        </p>
        <ToastStack toasts={showcaseToasts} onDismiss={() => {}} />
      </section>

      <section class="flex flex-col gap-4">
        <span class="spec-name">17 — Context menu</span>
        <p class="text-caption text-fg-tertiary m-0">
          Keyboard-navigable, portalled. Optional icon per item; danger style for destructive.
        </p>
        <div class="relative h-[200px] bg-surface-2 rounded-md border border-hairline-3 overflow-hidden">
          <StaticContextMenu items={menuItems} />
        </div>
      </section>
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
      class="absolute top-6 left-6 min-w-[200px] rounded-md border border-hairline-1 bg-surface-raised shadow-popover py-1"
    >
      <For each={props.items}>
        {(item) => (
          <div
            role="menuitem"
            tabIndex={-1}
            class={`flex items-center gap-2 px-3 py-1.5 font-sans text-caption rounded-sm ${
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
