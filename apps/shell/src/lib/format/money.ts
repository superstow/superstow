/**
 * Money formatters. Display-only.
 *
 * The payment provider reports amounts in the currency's smallest unit, so
 * USD 5.00 is 500 but JPY 831 is 831: yen have no minor unit. Dividing by 100
 * regardless showed "8.31 JPY". The number of decimals comes from the
 * currency itself instead.
 */

/** Decimals per currency code, filled on first use. */
const digitsByCurrency = new Map<string, number>();

function minorUnitDigits(currency: string): number {
  const cached = digitsByCurrency.get(currency);
  if (cached !== undefined) return cached;
  let digits = 2;
  try {
    digits =
      new Intl.NumberFormat("en", { style: "currency", currency }).resolvedOptions()
        .maximumFractionDigits ?? 2;
  } catch {
    // Not a currency code Intl knows; most currencies have two decimals.
  }
  digitsByCurrency.set(currency, digits);
  return digits;
}

/**
 * Format an amount given in the currency's smallest unit, as "5.00 USD" or
 * "831 JPY".
 */
export function formatMinorAmount(amount: number, currency: string): string {
  const code = currency.toUpperCase();
  const digits = minorUnitDigits(code);
  return `${(amount / 10 ** digits).toFixed(digits)} ${code}`;
}
