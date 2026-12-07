// End-to-end checks against the real export in data/service-usage.json.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, loadDataset } from '../src/server.js';

let server;
let base;

before(async () => {
  server = createServer(loadDataset());
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://localhost:${server.address().port}`;
});

after(() => new Promise((resolve) => server.close(resolve)));

const get = async (path) => {
  const res = await fetch(base + path);
  return { status: res.status, body: res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text() };
};

test('the real export cleans to 8 services over 30 days', async () => {
  const { body } = await get('/api/data-quality');
  assert.equal(body.stats.rawRecords, 241);
  assert.equal(body.stats.cleanRecords, 239);
  assert.equal(body.stats.services.length, 8);
  assert.equal(body.stats.minDate, '2026-10-01');
  assert.equal(body.stats.maxDate, '2026-10-30');
  const types = new Set(body.issues.map((i) => i.type));
  for (const t of ['duplicate', 'conflicting-duplicate', 'service-name', 'missing-latency', 'invalid-cost', 'missing-day']) {
    assert.ok(types.has(t), `expected a ${t} issue`);
  }
});

test('the mislabelled 588k-request row does not inflate payments-api', async () => {
  const { body } = await get('/api/usage?service=payments-api&from=2026-10-19&to=2026-10-19');
  assert.equal(body.rows.length, 1);
  assert.ok(body.rows[0].requests < 200000);
});

test('search is the service the page points out', async () => {
  const { body } = await get('/api/summary');
  const flagged = [...new Set(body.alerts.map((a) => a.service))];
  assert.deepEqual(flagged, ['search']);
  assert.equal(body.services[0].service, 'search');
});

test('service filter accepts any casing and limits the result', async () => {
  const { status, body } = await get('/api/summary?service=Search');
  assert.equal(status, 200);
  assert.deepEqual(body.services.map((s) => s.service), ['search']);
});

test('bad filters get a clear 400', async () => {
  assert.equal((await get('/api/summary?service=nope')).status, 400);
  assert.equal((await get('/api/summary?from=yesterday')).status, 400);
  assert.equal((await get('/api/summary?from=2026-10-20&to=2026-10-01')).status, 400);
});

test('serves the page but not files outside public/', async () => {
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.match(page.body, /Service health/);
  assert.equal((await get('/..%2Fpackage.json')).status, 404);
  assert.equal((await get('/api/unknown')).status, 404);
});

test('malformed URLs get a 404, not a server error', async () => {
  assert.equal((await get('/%E0%A4%A')).status, 404);
});

test('web-gateway is compared over calendar days despite its missing 2026-10-19', async () => {
  const { body } = await get('/api/summary?service=web-gateway');
  const c = body.services[0].comparison;
  assert.deepEqual(c.previousRange, ['2026-10-17', '2026-10-23']);
  assert.equal(c.previous.days, 6);
  assert.ok(Math.abs(c.change.costUsd - 1) < 0.15, 'spend per day is roughly flat');
});
