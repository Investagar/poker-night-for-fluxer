import { currencyDigits } from '../server/currency.ts';
import type { Settings } from '../server/protocol.ts';

type AmountSettings = Pick<Settings, 'displayUnit' | 'currency' | 'chipValueMinor'>;
const moneyFormats = new Map<string, Intl.NumberFormat>();

export function currencySymbol(currency: string): string {
  return moneyFormat(currency, false).formatToParts(0).find((part) => part.type === 'currency')?.value ?? currency;
}

function moneyFormat(currency: string, receipt: boolean): Intl.NumberFormat {
  const key = `${currency}:${receipt}`;
  let format = moneyFormats.get(key);
  if (!format) {
    format = new Intl.NumberFormat(undefined, { style: 'currency', currency,
      currencyDisplay: receipt ? 'code' : 'symbol', trailingZeroDisplay: receipt ? 'auto' : 'stripIfInteger' });
    moneyFormats.set(key, format);
  }
  return format;
}

function minorText(minor: number | bigint, digits: number): string {
  const value = String(minor);
  if (!digits) return value;
  const negative = value.startsWith('-');
  const padded = (negative ? value.slice(1) : value).padStart(digits + 1, '0');
  return `${negative ? '-' : ''}${padded.slice(0, -digits)}.${padded.slice(-digits)}`;
}

function parseMinor(value: FormDataEntryValue | null, digits: number): bigint | null {
  if (typeof value !== 'string' || !value || value.length > 32) return null;
  const parts = /^(\d*)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(value);
  if (!parts || (!parts[1] && !parts[2])) return null;
  const fraction = parts[2] ?? '';
  const shift = digits + Number(parts[3] ?? 0) - fraction.length;
  if (Math.abs(shift) > 32) return null;
  const mantissa = BigInt(parts[1] + fraction);
  if (shift >= 0) return mantissa * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  return mantissa % divisor === 0n ? mantissa / divisor : null;
}

export function formatMinor(minor: number | bigint, currency: string, receipt = false): string {
  return moneyFormat(currency, receipt).format(minorText(minor, currencyDigits(currency)) as `${number}`);
}

export function formatAmount(chips: number, settings: AmountSettings): string {
  return settings.displayUnit === 'currency'
    ? formatMinor(BigInt(chips) * BigInt(settings.chipValueMinor), settings.currency)
    : chips.toLocaleString();
}

/** Convert values on the table back to exact, whole engine chips. */
export function stackAmounts(settings: AmountSettings) {
  const money = settings.displayUnit === 'currency';
  const digits = money ? currencyDigits(settings.currency) : 0;
  const rate = BigInt(money ? settings.chipValueMinor : 1);
  return {
    unit: money ? currencySymbol(settings.currency) : 'chip units',
    step: minorText(rate, digits),
    inputMode: digits ? 'decimal' as const : 'numeric' as const,
    input: (chips: number) => minorText(BigInt(chips) * rate, digits),
    chips: (value: FormDataEntryValue | null) => {
      const minor = parseMinor(value, digits);
      return minor !== null && minor % rate === 0n ? Number(minor / rate) : NaN;
    },
    describe: (chips: number) => `${formatAmount(chips, settings)}${money ? '' : ' chips'}`,
  };
}

/** Recorded cash uses the same currency precision, independently of the chip price. */
export function cashAmounts({ currency, displayUnit }: Pick<Settings, 'currency' | 'displayUnit'>) {
  const money = displayUnit === 'currency';
  const digits = money ? currencyDigits(currency) : 0;
  const symbol = money ? currencySymbol(currency) : null;
  return {
    unit: symbol ?? `${currency} minor units`,
    summaryUnit: symbol ?? 'minor units',
    step: minorText(1, digits),
    inputMode: digits ? 'decimal' as const : 'numeric' as const,
    input: (minor: number) => minorText(minor, digits),
    minor: (value: FormDataEntryValue | null) => {
      const minor = parseMinor(value, digits);
      return minor === null ? NaN : Number(minor);
    },
    describe: (minor: number) => money ? formatMinor(minor, currency, true) : `${minor} ${currency} minor units`,
  };
}
