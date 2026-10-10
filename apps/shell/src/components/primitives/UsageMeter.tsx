/**
 * How much of a limit is used: a thin bar with the figures beside it. The
 * bar turns to the warning colour near the limit, so being close is visible
 * before a write is refused.
 */
export function UsageMeter(props: {
  readonly label: string;
  readonly used: number;
  /** null: no limit, so no bar. */
  readonly limit: number | null;
  readonly format?: (n: number) => string;
}) {
  const fmt = (n: number) => (props.format ? props.format(n) : String(n));
  const fraction = () => (props.limit ? Math.min(1, props.used / props.limit) : 0);
  const near = () => fraction() >= 0.9;
  return (
    <div class="flex flex-col gap-1.5">
      <div class="flex items-baseline justify-between gap-3 font-sans text-caption">
        <span class="text-fg-secondary">{props.label}</span>
        <span class="font-mono tabular-nums text-fg-tertiary">
          {fmt(props.used)}
          {props.limit === null ? "" : ` of ${fmt(props.limit)}`}
        </span>
      </div>
      {props.limit === null ? null : (
        // Decorative: the figures above say the same thing in words.
        <div class="h-1 w-full bg-surface-2" aria-hidden="true">
          <div
            class={`h-full ${near() ? "bg-warning" : "bg-fg-tertiary"}`}
            style={{ width: `${(fraction() * 100).toFixed(1)}%` }}
          />
        </div>
      )}
    </div>
  );
}
