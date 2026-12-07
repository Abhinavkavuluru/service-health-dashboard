import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanData, isValidDate, normalizeService } from '../src/clean.js';

const rec = (over = {}) => ({
  date: '2026-10-01',
  service: 'auth-api',
  region: 'ap-south-1',
  requests: 1000,
  errors: 10,
  p95_ms: 100,
  cost_usd: 5,
  ...over,
});

test('normalizes service names so one service is not split in two', () => {
  assert.equal(normalizeService(' Payments-API '), 'payments-api');
  assert.equal(normalizeService('Web Gateway'), 'web-gateway');
  const { rows, issues } = cleanData([rec({ service: 'Auth-API' })]);
  assert.equal(rows[0].service, 'auth-api');
  assert.equal(issues[0].type, 'service-name');
});

test('drops exact duplicates and keeps one copy', () => {
  const { rows, issues } = cleanData([rec(), rec()]);
  assert.equal(rows.length, 1);
  assert.deepEqual(issues.map((i) => i.type), ['duplicate']);
});

test('on conflicting records for one day, keeps the one matching the usual volume', () => {
  const raw = [
    rec({ date: '2026-10-01', requests: 1000 }),
    rec({ date: '2026-10-02', requests: 1100 }),
    rec({ date: '2026-10-03', requests: 900 }),
    rec({ date: '2026-10-03', service: 'AUTH-API', requests: 50000 }),
  ];
  const { rows, issues } = cleanData(raw);
  const oct3 = rows.filter((r) => r.date === '2026-10-03');
  assert.equal(oct3.length, 1);
  assert.equal(oct3[0].requests, 900);
  assert.ok(issues.some((i) => i.type === 'conflicting-duplicate' && i.action === 'excluded'));
});

test('treats missing latency and negative cost as unknown, not zero', () => {
  const { rows, issues } = cleanData([rec({ p95_ms: null, cost_usd: -12.5 })]);
  assert.equal(rows[0].p95_ms, null);
  assert.equal(rows[0].cost_usd, null);
  assert.deepEqual(issues.map((i) => i.type).sort(), ['invalid-cost', 'missing-latency']);
});

test('excludes records that cannot be placed or counted', () => {
  const { rows, issues } = cleanData([
    rec({ date: '2026-02-30' }),
    rec({ date: '10/01/2026' }),
    rec({ service: '' }),
    rec({ requests: -5 }),
    null,
    rec(),
  ]);
  assert.equal(rows.length, 1);
  assert.equal(issues.filter((i) => i.action === 'excluded').length, 5);
});

test('errors greater than requests are not trusted', () => {
  const { rows } = cleanData([rec({ requests: 10, errors: 50 })]);
  assert.equal(rows[0].errors, null);
});

test('reports days a service did not report', () => {
  const { issues } = cleanData([
    rec({ date: '2026-10-01' }),
    rec({ date: '2026-10-03' }),
    rec({ date: '2026-10-01', service: 'ledger' }),
    rec({ date: '2026-10-02', service: 'ledger' }),
    rec({ date: '2026-10-03', service: 'ledger' }),
  ]);
  const gaps = issues.filter((i) => i.type === 'missing-day');
  assert.deepEqual(gaps.map((g) => [g.service, g.date]), [['auth-api', '2026-10-02']]);
});

test('accepts numeric strings but rejects garbage', () => {
  const { rows } = cleanData([rec({ requests: '1200', cost_usd: 'n/a' })]);
  assert.equal(rows[0].requests, 1200);
  assert.equal(rows[0].cost_usd, null);
});

test('date validation rejects impossible dates', () => {
  assert.ok(isValidDate('2026-10-31'));
  assert.ok(!isValidDate('2026-11-31'));
  assert.ok(!isValidDate(20261001));
});

test('rejects input that is not an array', () => {
  assert.throws(() => cleanData({ rows: [] }), TypeError);
});
