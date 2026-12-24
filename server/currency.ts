const precision = new Map<string, number>();

export const MAX_CHIP_VALUE = 10_000; // Major currency units per chip.

/** ISO currency precision shared by chip valuation and recorded cash. */
export function currencyDigits(currency: string): number {
  let digits = precision.get(currency);
  if (digits === undefined) {
    digits =
      new Intl.NumberFormat(undefined, { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
    precision.set(currency, digits);
  }
  return digits;
}
