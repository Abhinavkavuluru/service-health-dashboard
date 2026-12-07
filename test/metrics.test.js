import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, buildSummary, compareWindows, filterRows } from '../src/metrics.js';
import { addDays } from '../src/clean.js';

const day = (n) => addDays('2026-10-01', n);

/** n days of one service, with values from fn(dayIndex). */
function series(service, n, fn) {
  return Array.from({ length: n }, (_, i) => ({
    date: day(i),
    service,
    region: 'r1',
    requests: 1000,
    errors: 5,
    p95_ms: 100,
    cost_usd: 10,
    ...fn(i),
  }));
}

test('error rate is total errors over total requests, not an average of daily rates', () => {
  const a = aggregate([
    { date: day(0), requests: 1000, errors: 10, p95_ms: 100, cost_usd: 1 },
    { date: day(1), requests: 9000, errors: 0, p95_ms: 100, cost_usd: 1 },
  ]);
  assert.equal(a.errorRate, 10 / 10000);
});

test('missing values are skipped, not counted as zero', () => {
  const a = aggregate([
    { date: day(0), requests: 100, errors: 1, p95_ms: 200, cost_usd: null },
    { date: day(1), requests: 100, errors: 1, p95_ms: null, cost_usd: 4 },
  ]);
  assert.equal(a.p95Ms, 200);
  assert.equal(a.costUsd, 4);
  assert.equal(a.costPerMillion, (4 / 100) * 1e6);
  assert.deepEqual(a.missing, { errors: 0, p95_ms: 1, cost_usd: 1 });
});

test('compares the last 7 days with the 7 before', () => {
  const rows = series('search', 14, (i) => ({ p95_ms: i < 7 ? 100 : 300 }));
  const c = compareWindows(rows);
  assert.equal(c.windowDays, 7);
  assert.deepEqual(c.recentRange, [day(7), day(13)]);
  assert.equal(c.change.p95Ms, 3);
});

test('flags a service that is getting worse, and only that one', () => {
  const rows = [
    ...series('steady', 30, () => ({})),
    ...series('degrading', 30, (i) => (i >= 23 ? { errors: 40, p95_ms: 400 } : {})),
  ];
  const summary = buildSummary(rows);
  assert.deepEqual([...new Set(summary.alerts.map((a) => a.service))], ['degrading']);
  assert.equal(summary.services[0].service, 'degrading', 'worst service is listed first');
  assert.equal(summary.services[0].status, 'critical');
  assert.ok(summary.alerts.some((a) => a.metric === 'errorRate'));
  assert.ok(summary.alerts.some((a) => a.metric === 'p95Ms'));
});

test('ignores noise below the thresholds', () => {
  const rows = series('noisy', 30, (i) => ({ p95_ms: 100 + (i % 3) * 5, errors: 5 + (i % 2) }));
  assert.deepEqual(buildSummary(rows).alerts, []);
});

test('filters by service and date range', () => {
  const rows = [...series('a', 10, () => ({})), ...series('b', 10, () => ({}))];
  const out = filterRows(rows, { services: ['b'], from: day(2), to: day(4) });
  assert.equal(out.length, 3);
  assert.ok(out.every((r) => r.service === 'b'));
});

test('a single day has no trend to compare and raises no trend alerts', () => {
  const summary = buildSummary(series('a', 1, () => ({})));
  assert.equal(summary.totals.comparison, null);
  assert.deepEqual(summary.alerts, []);
});

test('a high error rate is flagged even when the range is too short for a trend', () => {
  const summary = buildSummary(series('failing', 1, () => ({ errors: 50 })));
  assert.equal(summary.alerts.length, 1);
  assert.equal(summary.alerts[0].metric, 'errorRate');
  assert.match(summary.alerts[0].message, /5\.00% of requests failing/);
});

test('a service missing a day is compared over the same calendar days as everyone else', () => {
  const full = series('full', 14, () => ({}));
  const gappy = series('gappy', 14, () => ({})).filter((r) => r.date !== day(3));
  const summary = buildSummary([...full, ...gappy]);
  const svc = summary.services.find((s) => s.service === 'gappy');
  assert.deepEqual(svc.comparison.previousRange, [day(0), day(6)]);
  assert.equal(svc.comparison.previous.days, 6);
  // Same spend every day: one missing day must not look like a 7/6 rise in spend.
  assert.equal(svc.comparison.change.costUsd, 1);
  assert.deepEqual(summary.alerts, []);
  // The gap shows as an empty point, not a skipped one.
  assert.equal(svc.daily.length, 14);
  assert.equal(svc.daily[3].requests, null);
});
