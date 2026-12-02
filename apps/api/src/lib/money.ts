import { unprocessable } from './errors';

/** Parse a decimal amount (number or string, max `scale` decimals) into an integer count of minor units. */
export function toMinor(value: string | number, scale = 2, field = 'importe'): number {
  const s = typeof value === 'number' ? String(value) : value.trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw unprocessable(`${field} inválido`);
  const [int, frac = ''] = s.split('.');
  if (frac.length > scale) throw unprocessable(`${field} admite máximo ${scale} decimales`);
  const neg = s.startsWith('-');
  const digits = (int.replace('-', '') + frac.padEnd(scale, '0')).replace(/^0+(?=\d)/, '');
  const n = Number(digits);
  if (!Number.isSafeInteger(n)) throw unprocessable(`${field} fuera de rango`);
  return neg ? -n : n;
}

export function fromMinor(minor: number, scale = 2): string {
  const neg = minor < 0;
  const abs = Math.abs(minor).toString().padStart(scale + 1, '0');
  const out = `${abs.slice(0, -scale)}.${abs.slice(-scale)}`;
  return neg ? `-${out}` : out;
}

/** Line total in cents = round(qty × unitPrice) − discount. qty in thousandths. */
export function lineTotalMinor(qtyMilli: number, unitMinor: number, discountMinor: number): number {
  const gross = Math.round((qtyMilli * unitMinor) / 1000);
  return gross - discountMinor;
}
export function grossMinor(qtyMilli: number, unitMinor: number): number {
  return Math.round((qtyMilli * unitMinor) / 1000);
}
