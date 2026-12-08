/** Round to cents, avoiding binary float drift (e.g. 1.005 -> 1.01). */
export const round2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;

export const sum = (xs: number[]): number => round2(xs.reduce((a, b) => a + b, 0));

/** Percent change from `from` to `to`; null when the baseline is zero but target isn't. */
export function pctChange(from: number, to: number): number | null {
  if (from === 0) return to === 0 ? 0 : null;
  return round2(((to - from) / Math.abs(from)) * 100);
}
