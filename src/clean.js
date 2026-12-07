// Turns the raw usage export into rows the dashboard can trust, and records
// every change it makes so the page can show what was fixed or left out.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function normalizeService(name) {
  return String(name).trim().toLowerCase().replace(/[\s_]+/g, '-');
}

export function isValidDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

// Accepts numbers and numeric strings; anything else becomes null.
function toNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

function median(values) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function sameRecord(a, b) {
  return ['region', 'requests', 'errors', 'p95_ms', 'cost_usd'].every((k) => a[k] === b[k]);
}

export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/**
 * @param {unknown} raw parsed JSON from the export
 * @returns {{ rows: object[], issues: object[], stats: object }}
 */
export function cleanData(raw) {
  const issues = [];
  const note = (type, action, row, message) =>
    issues.push({ type, action, date: row?.date ?? null, service: row?.service ?? null, message });

  if (!Array.isArray(raw)) {
    throw new TypeError('Expected the usage export to be a JSON array of records');
  }

  // Pass 1: validate and repair each record on its own.
  const candidates = [];
  raw.forEach((rec, index) => {
    if (rec === null || typeof rec !== 'object') {
      note('invalid-record', 'excluded', null, `Record #${index} is not an object`);
      return;
    }
    if (!isValidDate(rec.date)) {
      note('invalid-date', 'excluded', rec, `Record #${index} has an unreadable date (${JSON.stringify(rec.date)})`);
      return;
    }
    if (rec.service === undefined || rec.service === null || String(rec.service).trim() === '') {
      note('missing-service', 'excluded', rec, `Record #${index} has no service name`);
      return;
    }

    const service = normalizeService(rec.service);
    const row = {
      date: rec.date,
      service,
      region: rec.region ? String(rec.region).trim() : null,
      requests: toNumber(rec.requests),
      errors: toNumber(rec.errors),
      p95_ms: toNumber(rec.p95_ms),
      cost_usd: toNumber(rec.cost_usd),
      _index: index,
      _originalService: rec.service,
    };

    if (service !== rec.service) {
      note('service-name', 'fixed', row, `Service "${rec.service}" renamed to "${service}" (inconsistent casing/spacing)`);
    }
    if (row.requests === null || row.requests < 0) {
      note('invalid-requests', 'excluded', row, `Request count ${JSON.stringify(rec.requests)} is missing or negative`);
      return;
    }
    if (row.errors === null || row.errors < 0 || row.errors > row.requests) {
      note('invalid-errors', 'fixed', row, `Error count ${JSON.stringify(rec.errors)} is not usable; left out of error-rate figures`);
      row.errors = null;
    }
    if (row.p95_ms === null || row.p95_ms <= 0) {
      note('missing-latency', 'fixed', row, `p95 latency is ${JSON.stringify(rec.p95_ms)}; left out of latency figures rather than counted as 0`);
      row.p95_ms = null;
    }
    if (row.cost_usd === null || row.cost_usd < 0) {
      const why = row.cost_usd === null ? 'is missing' : 'is negative (a credit or sign error; not a usage cost)';
      note('invalid-cost', 'fixed', row, `Cost ${JSON.stringify(rec.cost_usd)} ${why}; left out of cost figures`);
      row.cost_usd = null;
    }
    candidates.push(row);
  });

  // Pass 2: one record per service per day.
  const groups = new Map();
  for (const row of candidates) {
    const key = `${row.date}|${row.service}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  // Typical daily volume per service, from days that are not in dispute.
  const volumes = new Map();
  for (const group of groups.values()) {
    if (group.length !== 1) continue;
    const r = group[0];
    if (!volumes.has(r.service)) volumes.set(r.service, []);
    volumes.get(r.service).push(r.requests);
  }
  const typicalVolume = new Map([...volumes].map(([s, v]) => [s, median(v)]));

  const rows = [];
  const quarantined = [];
  for (const group of groups.values()) {
    // Drop exact copies first.
    const unique = [];
    for (const r of group) {
      if (unique.some((u) => sameRecord(u, r))) {
        note('duplicate', 'excluded', r, 'Exact duplicate of another record for the same day; kept one copy');
      } else {
        unique.push(r);
      }
    }
    if (unique.length === 1) {
      rows.push(unique[0]);
      continue;
    }
    // Conflicting records: keep the one closest to the service's normal volume.
    const typical = typicalVolume.get(unique[0].service) ?? 0;
    unique.sort((a, b) => Math.abs(a.requests - typical) - Math.abs(b.requests - typical));
    rows.push(unique[0]);
    for (const r of unique.slice(1)) {
      quarantined.push(r);
      note(
        'conflicting-duplicate',
        'excluded',
        r,
        `Two different records for ${r.service} on ${r.date}; kept the one in line with its usual volume ` +
          `(~${Math.round(typical).toLocaleString('en-US')} requests/day) and left out this one ` +
          `(${r.requests.toLocaleString('en-US')} requests, label "${r._originalService}")`,
      );
    }
  }

  rows.sort((a, b) => a.date.localeCompare(b.date) || a.service.localeCompare(b.service));

  // Pass 3: gaps. Every service should report every day in the export's span.
  const dates = rows.map((r) => r.date);
  const minDate = dates[0] ?? null;
  const maxDate = dates[dates.length - 1] ?? null;
  const services = [...new Set(rows.map((r) => r.service))].sort();
  const present = new Set(rows.map((r) => `${r.date}|${r.service}`));
  const gaps = [];
  if (minDate) {
    for (let d = minDate; d <= maxDate; d = addDays(d, 1)) {
      for (const s of services) {
        if (!present.has(`${d}|${s}`)) gaps.push({ date: d, service: s });
      }
    }
  }
  for (const gap of gaps) {
    // A record we set aside that day may well be the missing one, mislabelled.
    const suspect = quarantined.find(
      (q) => q.date === gap.date && typicalVolume.get(gap.service) &&
        Math.abs(q.requests - typicalVolume.get(gap.service)) / typicalVolume.get(gap.service) < 0.25,
    );
    const hint = suspect
      ? ` The record set aside for "${suspect._originalService}" that day matches ${gap.service}'s usual volume, so it was probably mislabelled. It was not reassigned automatically.`
      : '';
    note('missing-day', 'info', gap, `No record for ${gap.service} on ${gap.date}; totals for that day are understated.${hint}`);
  }

  issues.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  const clean = rows.map(({ _index, _originalService, ...r }) => r);
  return {
    rows: clean,
    issues,
    stats: {
      rawRecords: raw.length,
      cleanRecords: clean.length,
      excluded: issues.filter((i) => i.action === 'excluded').length,
      fixed: issues.filter((i) => i.action === 'fixed').length,
      minDate,
      maxDate,
      services,
    },
  };
}
