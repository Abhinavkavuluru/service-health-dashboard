import { addDays } from './clean.js';

// Figures for the dashboard, computed from cleaned rows.
// Rates are ratios of sums (not averages of daily rates), and missing values
// are skipped rather than treated as zero.

export const THRESHOLDS = {
  errorRateRatioWarn: 1.5, // recent error rate vs previous window
  errorRateRatioCritical: 2,
  errorRateMinIncrease: 0.0025, // ignore moves under 0.25 percentage points
  errorRateAbsoluteWarn: 0.02, // 2% of requests failing is worth a look regardless of trend
  latencyRatioWarn: 1.3,
  latencyRatioCritical: 1.75,
  costRatioWarn: 1.3,
};

export function filterRows(rows, { services = [], from = null, to = null } = {}) {
  const wanted = new Set(services);
  return rows.filter(
    (r) =>
      (wanted.size === 0 || wanted.has(r.service)) &&
      (!from || r.date >= from) &&
      (!to || r.date <= to),
  );
}

export function aggregate(rows) {
  let requests = 0;
  let errRequests = 0;
  let errors = 0;
  let latencyWeight = 0;
  let latencySum = 0;
  let cost = 0;
  let costRequests = 0;
  const costDates = new Set();
  const missing = { errors: 0, p95_ms: 0, cost_usd: 0 };

  for (const r of rows) {
    requests += r.requests;
    if (r.errors === null) missing.errors++;
    else {
      errors += r.errors;
      errRequests += r.requests;
    }
    if (r.p95_ms === null) missing.p95_ms++;
    else {
      // Weight each day's p95 by its traffic so quiet days don't dominate.
      latencySum += r.p95_ms * r.requests;
      latencyWeight += r.requests;
    }
    if (r.cost_usd === null) missing.cost_usd++;
    else {
      cost += r.cost_usd;
      costRequests += r.requests;
      costDates.add(r.date);
    }
  }

  const days = new Set(rows.map((r) => r.date)).size;
  return {
    days,
    records: rows.length,
    requests,
    errors,
    errorRate: errRequests ? errors / errRequests : null,
    p95Ms: latencyWeight ? latencySum / latencyWeight : null,
    costUsd: Math.round(cost * 100) / 100,
    costPerMillion: costRequests ? (cost / costRequests) * 1e6 : null,
    // Per-day figures keep comparisons fair when a window is missing a day.
    requestsPerDay: days ? requests / days : null,
    costPerDay: costDates.size ? cost / costDates.size : null,
    missing,
  };
}

/** Every calendar day from the first to the last of the given dates. */
export function calendar(dates) {
  const sorted = [...new Set(dates)].sort();
  const days = [];
  if (!sorted.length) return days;
  for (let d = sorted[0]; d <= sorted.at(-1); d = addDays(d, 1)) days.push(d);
  return days;
}

/**
 * Splits the calendar span of the given dates into a recent window and the
 * window before it. Calendar days, not "days that have data", so a missing
 * day shortens a window instead of silently pulling in an older day.
 */
export function splitWindows(dates) {
  const sorted = calendar(dates);
  const size = Math.min(7, Math.floor(sorted.length / 2));
  if (size < 1) return null;
  return {
    size,
    recent: sorted.slice(-size),
    previous: sorted.slice(-2 * size, -size),
  };
}

export function ratio(now, before) {
  if (now === null || before === null || before === 0) return null;
  return now / before;
}

/**
 * @param {object[]} rows
 * @param {string[]} [spanDates] dates that define the windows; defaults to the rows' own.
 *   Pass the whole selection's dates so every service is compared over the same days.
 */
export function compareWindows(rows, spanDates = rows.map((r) => r.date)) {
  const windows = splitWindows(spanDates);
  if (!windows) return null;
  const recentSet = new Set(windows.recent);
  const previousSet = new Set(windows.previous);
  const recent = aggregate(rows.filter((r) => recentSet.has(r.date)));
  const previous = aggregate(rows.filter((r) => previousSet.has(r.date)));
  return {
    windowDays: windows.size,
    recentRange: [windows.recent[0], windows.recent.at(-1)],
    previousRange: [windows.previous[0], windows.previous.at(-1)],
    recent,
    previous,
    change: {
      errorRate: ratio(recent.errorRate, previous.errorRate),
      p95Ms: ratio(recent.p95Ms, previous.p95Ms),
      costUsd: ratio(recent.costPerDay, previous.costPerDay),
      requests: ratio(recent.requestsPerDay, previous.requestsPerDay),
    },
  };
}

const pct = (x) => `${(x * 100).toFixed(2)}%`;
const times = (r) => `${r.toFixed(1)}×`;

/**
 * Plain-language findings for one service, worst first.
 * @param {string} service
 * @param {object|null} comparison from compareWindows (null when the range is too short for a trend)
 * @param {object} overall aggregate of the whole selected range
 */
export function detectAlerts(service, comparison, overall, t = THRESHOLDS) {
  const alerts = [];

  // Level check: works even for a one-day range.
  const level = comparison ? comparison.recent : overall;
  const levelSpan = comparison ? `the last ${comparison.windowDays} days` : 'the selected range';
  const absoluteAlert = level?.errorRate !== null && level?.errorRate >= t.errorRateAbsoluteWarn
    ? { service, metric: 'errorRate', severity: 'warning', message: `${pct(level.errorRate)} of requests failing over ${levelSpan}` }
    : null;

  if (!comparison) return absoluteAlert ? [absoluteAlert] : [];
  const { recent, previous, change, windowDays } = comparison;
  const span = `last ${windowDays} days vs the ${windowDays} before`;

  if (change.errorRate !== null && recent.errorRate - previous.errorRate >= t.errorRateMinIncrease) {
    if (change.errorRate >= t.errorRateRatioWarn) {
      alerts.push({
        service,
        metric: 'errorRate',
        severity: change.errorRate >= t.errorRateRatioCritical ? 'critical' : 'warning',
        message: `Error rate up ${times(change.errorRate)}: ${pct(previous.errorRate)} → ${pct(recent.errorRate)} (${span})`,
      });
    }
  }
  if (absoluteAlert && !alerts.some((a) => a.metric === 'errorRate')) alerts.push(absoluteAlert);
  if (change.p95Ms !== null && change.p95Ms >= t.latencyRatioWarn) {
    alerts.push({
      service,
      metric: 'p95Ms',
      severity: change.p95Ms >= t.latencyRatioCritical ? 'critical' : 'warning',
      message: `p95 latency up ${times(change.p95Ms)}: ${Math.round(previous.p95Ms)} ms → ${Math.round(recent.p95Ms)} ms (${span})`,
    });
  }
  if (change.costUsd !== null && change.costUsd >= t.costRatioWarn) {
    alerts.push({
      service,
      metric: 'costUsd',
      severity: 'warning',
      message: `Daily spend up ${times(change.costUsd)}: $${previous.costPerDay.toFixed(0)} → $${recent.costPerDay.toFixed(0)} a day (${span})`,
    });
  }
  const rank = { critical: 0, warning: 1 };
  return alerts.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

/** One point per calendar day; days with no records come back as nulls (drawn as gaps). */
function dailySeries(rows, days) {
  const byDate = new Map();
  for (const r of rows) {
    if (!byDate.has(r.date)) byDate.set(r.date, []);
    byDate.get(r.date).push(r);
  }
  return days.map((date) => {
    if (!byDate.has(date)) {
      return { date, requests: null, errorRate: null, p95Ms: null, costUsd: null, records: 0 };
    }
    const a = aggregate(byDate.get(date));
    return {
      date,
      requests: a.requests,
      errorRate: a.errorRate,
      p95Ms: a.p95Ms,
      costUsd: a.costUsd,
      records: a.records,
    };
  });
}

/**
 * Everything the page needs for one filter selection.
 * @param {object[]} rows cleaned rows
 * @param {{services?: string[], from?: string|null, to?: string|null}} filters
 */
export function buildSummary(rows, filters = {}) {
  const selected = filterRows(rows, filters);
  const names = [...new Set(selected.map((r) => r.service))].sort();
  const allDates = selected.map((r) => r.date);
  const days = calendar(allDates);

  const services = names.map((service) => {
    const own = selected.filter((r) => r.service === service);
    const comparison = compareWindows(own, allDates);
    const overall = aggregate(own);
    const alerts = detectAlerts(service, comparison, overall);
    return {
      service,
      region: own.find((r) => r.region)?.region ?? null,
      ...overall,
      comparison,
      alerts,
      status: alerts[0]?.severity ?? 'ok',
      daily: dailySeries(own, days),
    };
  });

  const rank = { critical: 0, warning: 1, ok: 2 };
  services.sort((a, b) => rank[a.status] - rank[b.status] || b.requests - a.requests);

  return {
    filters: {
      services: filters.services ?? [],
      from: filters.from ?? null,
      to: filters.to ?? null,
    },
    range: { from: days[0] ?? null, to: days.at(-1) ?? null },
    totals: { ...aggregate(selected), comparison: compareWindows(selected, allDates) },
    daily: dailySeries(selected, days),
    services,
    alerts: services.flatMap((s) => s.alerts),
  };
}
