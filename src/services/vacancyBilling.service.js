/**
 * Vacancy-Based Maintenance Billing Calculation & Policy Engine
 * Implements AAS-SDS-VAC-001 (Pro-rata, Full-month, Overlap detection, Decimal rounding).
 */

const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;

const toUtcMidnight = (dateStr) => {
  if (!dateStr) return null;
  const s = String(dateStr).slice(0, 10);
  const parts = s.split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return null;
  return Date.UTC(parts[0], parts[1] - 1, parts[2]);
};

const MS_PER_DAY = 86400000;

/**
 * Counts inclusive calendar days between startStr and endStr (YYYY-MM-DD).
 * Handles leap-year February (28 vs 29 days) accurately.
 */
const countPeriodDays = (startStr, endStr) => {
  const s = toUtcMidnight(startStr);
  const e = toUtcMidnight(endStr);
  if (s === null || e === null || e < s) return 0;
  return Math.floor((e - s) / MS_PER_DAY) + 1;
};

/**
 * Merges overlapping [startMs, endMs] intervals so no day is ever counted twice.
 * Also returns `hasOverlap: true` if two distinct approved intervals intersect.
 */
const mergeDateRanges = (ranges) => {
  if (!Array.isArray(ranges) || ranges.length === 0) {
    return { merged: [], hasOverlap: false };
  }
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged = [{ start: sorted[0].start, end: sorted[0].end }];
  let hasOverlap = false;

  for (let i = 1; i < sorted.length; i += 1) {
    const curr = sorted[i];
    const last = merged[merged.length - 1];
    if (curr.start <= last.end) {
      hasOverlap = true;
      last.end = Math.max(last.end, curr.end);
    } else {
      merged.push({ start: curr.start, end: curr.end });
    }
  }
  return { merged, hasOverlap };
};

/**
 * Calculates unique eligible vacant days within [periodStart, periodEnd]
 * for a list of approved vacancy requests on a unit.
 * Convention (SDS 7.4): start date inclusive; actualReturnDate is occupied
 * (so last vacant day is actualReturnDate - 1 day).
 */
const calculateEligibleVacantDays = (approvedRequests, periodStartStr, periodEndStr) => {
  const pStart = toUtcMidnight(periodStartStr);
  const pEnd = toUtcMidnight(periodEndStr);
  if (pStart === null || pEnd === null || pEnd < pStart) {
    return { eligibleDays: 0, periodDays: 0, hasOverlap: false, contributingRequests: [] };
  }

  const periodDays = Math.floor((pEnd - pStart) / MS_PER_DAY) + 1;
  const clippedIntervals = [];
  const contributingRequests = [];

  for (const req of approvedRequests || []) {
    const rStart = toUtcMidnight(req.approved_start_date || req.declared_start_date);
    let rEnd = toUtcMidnight(req.approved_end_date || req.expected_end_date);

    // If actual return was reported, the return day itself is occupied
    if (req.actual_return_date) {
      const retMs = toUtcMidnight(req.actual_return_date);
      if (retMs !== null) {
        rEnd = Math.min(rEnd ?? retMs, retMs - MS_PER_DAY);
      }
    }

    if (rStart === null || rEnd === null || rEnd < rStart) continue;

    const effStart = Math.max(rStart, pStart);
    const effEnd = Math.min(rEnd, pEnd);
    if (effEnd >= effStart) {
      clippedIntervals.push({ start: effStart, end: effEnd });
      contributingRequests.push(req);
    }
  }

  const { merged, hasOverlap } = mergeDateRanges(clippedIntervals);
  const eligibleDays = merged.reduce(
    (sum, iv) => sum + Math.floor((iv.end - iv.start) / MS_PER_DAY) + 1,
    0
  );

  return {
    eligibleDays: Math.min(eligibleDays, periodDays),
    periodDays,
    hasOverlap,
    contributingRequests,
  };
};

/**
 * Calculates concession & net amount for a single charge head.
 * Supports PRO_RATA and FULL_MONTH methods.
 */
const calculateChargeHeadConcession = ({
  originalAmount,
  periodDays,
  eligibleDays,
  policy,
  chargeHead,
}) => {
  const M = round2(originalAmount);
  if (M <= 0 || periodDays <= 0 || eligibleDays <= 0) {
    return {
      originalAmount: M,
      concessionPercentage: 0,
      concessionAmount: 0,
      netAmount: M,
      eligible: false,
    };
  }

  const policyEligibleIds = Array.isArray(policy?.eligible_charge_head_ids)
    ? policy.eligible_charge_head_ids
    : [];
  const headEligible =
    Boolean(chargeHead?.vacancy_concession_eligible) ||
    (chargeHead?.id && policyEligibleIds.includes(chargeHead.id));

  if (!headEligible) {
    return {
      originalAmount: M,
      concessionPercentage: 0,
      concessionAmount: 0,
      netAmount: M,
      eligible: false,
    };
  }

  const pctNum =
    chargeHead?.concession_percentage !== null &&
    chargeHead?.concession_percentage !== undefined &&
    Number(chargeHead.concession_percentage) > 0
      ? Number(chargeHead.concession_percentage)
      : Number(policy?.concession_percentage ?? 50);

  const P = Math.max(0, Math.min(100, pctNum)) / 100;
  const method =
    chargeHead?.calculation_method && chargeHead.calculation_method !== 'INHERIT'
      ? String(chargeHead.calculation_method).toUpperCase()
      : String(policy?.calculation_method || 'PRO_RATA').toUpperCase();

  let C = 0;
  if (method === 'FULL_MONTH') {
    const minDays = Number(policy?.minimum_vacancy_days ?? 15);
    if (eligibleDays >= periodDays || eligibleDays >= minDays) {
      C = round2(M * P);
    }
  } else {
    // PRO_RATA: C = M * P * (V / D)
    C = round2(M * P * (eligibleDays / periodDays));
  }

  C = Math.min(M, Math.max(0, C));
  const N = round2(M - C);

  return {
    originalAmount: M,
    concessionPercentage: round2(P * 100),
    concessionAmount: C,
    netAmount: N,
    eligible: true,
    method,
  };
};

module.exports = {
  round2,
  toUtcMidnight,
  countPeriodDays,
  mergeDateRanges,
  calculateEligibleVacantDays,
  calculateChargeHeadConcession,
};
