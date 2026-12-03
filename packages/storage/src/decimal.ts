/** 定点十进制：value = units / 10^scale。金额只走这里，不经过浮点 */
export interface Decimal {
  units: bigint;
  scale: number;
}

const maxScale = 18;
const maxDigits = 38;
const pattern = /^([+-]?)(\d+)(?:\.(\d+))?$/;

export function parseDecimal(input: string, label = 'amount'): Decimal {
  const match = pattern.exec(input.trim());
  if (!match) throw new RangeError(`${label} must be a decimal number such as 12.34, got ${JSON.stringify(input)}`);
  const [, sign, whole, fraction = ''] = match;
  const trimmed = fraction.replace(/0+$/, '');
  if (trimmed.length > maxScale) throw new RangeError(`${label} has more than ${maxScale} decimal places`);
  const digits = (whole + trimmed).replace(/^0+(?=\d)/, '');
  if (digits.length > maxDigits) throw new RangeError(`${label} has more than ${maxDigits} digits`);
  const units = BigInt(whole + trimmed);
  return { units: sign === '-' ? -units : units, scale: trimmed.length };
}

/** 规范形式：去掉多余的前导零和末尾零，-0 写成 0 */
export function formatDecimal(value: Decimal): string {
  let { units, scale } = value;
  while (scale > 0 && units % 10n === 0n) {
    units /= 10n;
    scale -= 1;
  }
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, '0');
  const body = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return negative ? `-${body}` : body;
}

export function normalizeDecimal(input: string, label?: string): string {
  return formatDecimal(parseDecimal(input, label));
}

function align(a: Decimal, b: Decimal): [bigint, bigint, number] {
  const scale = Math.max(a.scale, b.scale);
  return [a.units * 10n ** BigInt(scale - a.scale), b.units * 10n ** BigInt(scale - b.scale), scale];
}

export function addDecimal(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = align(a, b);
  return { units: x + y, scale };
}

export function subtractDecimal(a: Decimal, b: Decimal): Decimal {
  const [x, y, scale] = align(a, b);
  return { units: x - y, scale };
}

export function compareDecimal(a: Decimal, b: Decimal): number {
  const [x, y] = align(a, b);
  return x < y ? -1 : x > y ? 1 : 0;
}

/** 小数点移位：shift 为正时除以 10^shift（例如分转元用 2），为负时乘以 10^-shift */
export function shiftDecimal(value: Decimal, shift: number): Decimal {
  const scale = value.scale + shift;
  return scale >= 0 ? { units: value.units, scale } : { units: value.units * 10n ** BigInt(-scale), scale: 0 };
}

/** numerator / denominator，四舍五入（远离零）保留 digits 位小数 */
export function divideDecimal(numerator: Decimal, denominator: bigint, digits = 6): string {
  if (denominator === 0n) throw new RangeError('Division by zero');
  const top = numerator.units * 10n ** BigInt(digits);
  const bottom = denominator * 10n ** BigInt(numerator.scale);
  const negative = (top < 0n) !== (bottom < 0n);
  const [a, b] = [top < 0n ? -top : top, bottom < 0n ? -bottom : bottom];
  let quotient = a / b;
  if ((a % b) * 2n >= b) quotient += 1n;
  return formatDecimal({ units: negative ? -quotient : quotient, scale: digits });
}
