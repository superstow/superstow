import { HttpStatusCode } from "@solidjs/start";
import { createSignal, For, onMount, Show } from "solid-js";
import { Badge } from "@/components/primitives/Badge";
import { Button } from "@/components/primitives/Button";
import { Card } from "@/components/primitives/Card";
import { Divider } from "@/components/primitives/Divider";
import { Eyebrow } from "@/components/primitives/Eyebrow";
import { Input } from "@/components/primitives/Input";
import { ListRow } from "@/components/primitives/ListRow";
import { PageHeader } from "@/components/primitives/PageHeader";
import { SearchInput } from "@/components/primitives/SearchInput";
import { SegmentedControl } from "@/components/primitives/SegmentedControl";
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

const SPACE_TOKENS = [
  "--space-1",
  "--space-2",
  "--space-3",
  "--space-4",
  "--space-6",
  "--space-8",
  "--space-12",
  "--space-16",
  "--space-24",
  "--space-32",
] as const;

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
  const [toggleB, setToggleB] = createSignal(false);

  return (
    <main class="max-w-5xl mx-auto px-8 py-12 flex flex-col gap-10">
      <header class="flex items-center justify-between pb-6 border-b border-hairline-3">
        <Wordmark size="lg" />
        <ThemeSwitcher />
      </header>

      <section class="flex flex-col gap-4">
        <Eyebrow>01 — Identity</Eyebrow>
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
        <Eyebrow>02 — Tokens · Surfaces</Eyebrow>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
          <For each={SURFACE_TOKENS}>{(t) => <TokenSwatch token={t} kind="surface" />}</For>
        </div>

        <Eyebrow>02 — Tokens · Text</Eyebrow>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
          <For each={TEXT_TOKENS}>{(t) => <TokenSwatch token={t} kind="text" />}</For>
        </div>

        <Eyebrow>02 — Tokens · Hairlines</Eyebrow>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
          <For each={HAIRLINE_TOKENS}>{(t) => <TokenSwatch token={t} kind="hairline" />}</For>
        </div>

        <Eyebrow>02 — Tokens · Accent</Eyebrow>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
          <For each={ACCENT_TOKENS}>{(t) => <TokenSwatch token={t} kind="accent" />}</For>
        </div>

        <Eyebrow>02 — Tokens · Status</Eyebrow>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4">
          <For each={STATUS_TOKENS}>{(t) => <TokenSwatch token={t} kind="status" />}</For>
        </div>

        <Eyebrow>02 — Tokens · Elevation</Eyebrow>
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
        <Eyebrow>03 — Type scale</Eyebrow>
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

      <section class="flex flex-col gap-4">
        <Eyebrow>04 — Spacing scale</Eyebrow>
        <div class="flex flex-col gap-2">
          <For each={SPACE_TOKENS}>
            {(t) => (
              <div class="grid grid-cols-[120px_1fr] items-center gap-4">
                <code class="font-mono text-caption text-fg-tertiary">{t}</code>
                <div class="h-2 bg-accent rounded-sm" style={{ width: `var(${t})` }} />
              </div>
            )}
          </For>
        </div>

        <Eyebrow>04 — Radius</Eyebrow>
        <div class="flex gap-6 items-end">
          <For each={RADIUS_TOKENS}>
            {(t) => (
              <div class="flex flex-col items-center gap-2">
                <div
                  class="w-16 h-16 bg-surface border border-hairline-1"
                  style={{ "border-radius": `var(${t})` }}
                />
                <code class="font-mono text-caption text-fg-tertiary">{t}</code>
              </div>
            )}
          </For>
        </div>
      </section>

      <Divider weight="default" />

      <section class="flex flex-col gap-4">
        <Eyebrow>05 — Page header</Eyebrow>
        <Card elevation="flat" padding="md">
          <PageHeader
            eyebrow="Reviewing"
            title="Pending review"
            description="Proposals from paired MCP clients waiting on your review."
            actions={
              <>
                <Button variant="ghost" size="sm">
                  Filter
                </Button>
                <Button variant="primary" size="sm">
                  Mark all read
                </Button>
              </>
            }
          />
        </Card>
      </section>

      <section class="flex flex-col gap-4">
        <Eyebrow>06 — Buttons</Eyebrow>
        <div class="flex gap-3 flex-wrap items-center">
          <Button variant="primary">Primary</Button>
          <Button variant="secondary">Secondary</Button>
          <Button variant="ghost">Ghost</Button>
          <Button variant="link">Link</Button>
          <Button variant="danger">Danger</Button>
          <Button disabled>Disabled</Button>
        </div>
        <div class="flex gap-3 flex-wrap items-center">
          <Button size="sm">Small</Button>
          <Button size="md">Medium</Button>
          <Button size="lg">Large</Button>
        </div>
        <div class="flex gap-3 flex-wrap items-center">
          <Button variant="primary" size="sm">
            <span class="i-lucide-check icon-sm" aria-hidden="true" />
            Accept
          </Button>
          <Button variant="secondary" size="sm">
            <span class="i-lucide-pencil icon-sm" aria-hidden="true" />
            Edit first
          </Button>
          <Button variant="ghost" size="sm">
            <span class="i-lucide-trash-2 icon-sm" aria-hidden="true" />
            Discard
          </Button>
        </div>
      </section>

      <section class="flex flex-col gap-4">
        <Eyebrow>07 — Badges</Eyebrow>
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
        <Eyebrow>08 — Inputs</Eyebrow>
        <div class="flex flex-col gap-3 max-w-[480px]">
          <Input placeholder="Account number" />
          <Input placeholder="Invalid" invalid value="bad" />
          <Input placeholder="Disabled" disabled />
          <SearchInput placeholder="Search notes…" />
        </div>
      </section>

      <section class="flex flex-col gap-4">
        <Eyebrow>09 — Segmented control & toggle</Eyebrow>
        <div class="flex gap-6 flex-wrap items-center">
          <SegmentedControl
            ariaLabel="Sort"
            options={[
              { value: "first", label: "Newest" },
              { value: "second", label: "Oldest" },
              { value: "third", label: "By source" },
            ]}
            value={segValue()}
            onChange={setSegValue}
          />
          <div class="flex items-center gap-3">
            <Toggle ariaLabel="Toggle A" checked={toggleA()} onChange={setToggleA} />
            <span class="font-sans text-caption text-fg-secondary">{toggleA() ? "on" : "off"}</span>
            <Toggle ariaLabel="Toggle B" checked={toggleB()} onChange={setToggleB} />
            <span class="font-sans text-caption text-fg-secondary">{toggleB() ? "on" : "off"}</span>
          </div>
        </div>
      </section>

      <section class="flex flex-col gap-4">
        <Eyebrow>10 — List rows</Eyebrow>
        <Card elevation="flat" padding="none" class="bg-sidebar">
          <ul class="flex flex-col gap-0.5 list-none p-2 m-0">
            <li>
              <ListRow depth={0} tone="secondary">
                <span class="i-lucide-folder icon-sm" aria-hidden="true" />
                <span class="truncate">inbox</span>
              </ListRow>
            </li>
            <li>
              <ListRow depth={1} tone="secondary">
                <span class="truncate">first-note</span>
              </ListRow>
            </li>
            <li>
              <ListRow depth={1} active>
                <span class="truncate">second-note (active)</span>
              </ListRow>
            </li>
            <li>
              <ListRow depth={1} tone="trashed">
                <span class="truncate">trashed-note</span>
              </ListRow>
            </li>
          </ul>
        </Card>
      </section>

      <section class="flex flex-col gap-4">
        <Eyebrow>11 — Cards</Eyebrow>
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
        <Eyebrow>12 — Dividers</Eyebrow>
        <div class="flex flex-col">
          <p class="text-body text-fg-secondary m-0">whisper</p>
          <Divider />
          <p class="text-body text-fg-secondary m-0">default</p>
          <Divider weight="default" />
          <p class="text-body text-fg-secondary m-0">strong</p>
          <Divider weight="strong" />
        </div>
      </section>
    </main>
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
