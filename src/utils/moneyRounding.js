/**
 * Approved PD-05 monetary rounding contract:
 *   roundedLineTotal = round2(quantity × unitPrice)
 *   documentTotal    = sum(roundedLineTotal for every line)
 *
 * round2 rounds half-up to cents using a 12-significant-digit normalization of
 * the scaled value so binary floating-point artefacts such as
 * `1.005 * 100 = 100.49999999999999` round as decimal half-up (1.01), not 1.00.
 * Negative values round half-away-from-zero; -0 is normalized to 0.
 */
export const round2 = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const sign = n < 0 ? -1 : 1;
  const scaled = Number((Math.abs(n) * 100).toPrecision(12));
  const result = (sign * Math.round(scaled)) / 100;
  return Object.is(result, -0) ? 0 : result;
};

/** One sale/quotation line: round2(quantity × unitPrice). */
export const roundLineTotal = (quantity, unitPrice) => {
  const q = Number(quantity);
  const p = Number(unitPrice);
  if (!Number.isFinite(q) || !Number.isFinite(p)) return 0;
  return round2(q * p);
};

/** Sum already-rounded line totals and normalize the document total to cents. */
export const sumRoundedLineTotals = (lineTotals = []) =>
  round2(lineTotals.reduce((sum, value) => sum + (Number(value) || 0), 0));

/** Integer minor units for payment fingerprints/comparisons. */
export const toMinorUnits = (value) => Math.round(round2(value) * 100);
