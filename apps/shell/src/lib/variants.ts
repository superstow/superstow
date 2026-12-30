/**
 * Tiny class-variance-authority-style helper, inlined to avoid the dep.
 *
 * Compose a function that maps variant prop values to a utility-class string,
 * plus optional default variants. The first argument is the always-applied
 * base; remaining variant classes are joined with spaces.
 *
 * Example:
 *   const button = cva("inline-flex items-center rounded-md text-sm", {
 *     variants: {
 *       variant: { primary: "bg-accent text-page", secondary: "bg-transparent" },
 *       size:    { sm: "h-7 px-3", md: "h-9 px-4" },
 *     },
 *     defaults: { variant: "primary", size: "md" },
 *   });
 *   button({ variant: "secondary" });  // → "inline-flex … bg-transparent h-9 px-4"
 */

type VariantMap = Record<string, Record<string, string>>;

type SelectedVariants<V extends VariantMap> = {
  [K in keyof V]?: keyof V[K];
};

type Config<V extends VariantMap> = {
  variants?: V;
  defaults?: SelectedVariants<V>;
};

export function cva<V extends VariantMap>(base: string, config: Config<V> = {}) {
  return (selected: SelectedVariants<V> = {}): string => {
    const parts: string[] = [base];
    if (config.variants) {
      for (const key in config.variants) {
        const pick = selected[key] ?? config.defaults?.[key];
        if (pick !== undefined) {
          const cls = config.variants[key]?.[pick as string];
          if (cls) parts.push(cls);
        }
      }
    }
    return parts.filter(Boolean).join(" ");
  };
}
