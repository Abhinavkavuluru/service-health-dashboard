// Dashboard front end. No framework: fetches the API, renders with DOM APIs
// (never innerHTML with data), and keeps filters in the URL so a view can be shared.

const $ = (sel) => document.querySelector(sel);
const SVG_NS = 'http://www.w3.org/2000/svg';

const state = { meta: null, summary: null, requestId: 0 };

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

function s(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

// ---------- formatting ----------
const nf = new Intl.NumberFormat('en-US');
const fmtInt = (n) => nf.format(Math.round(n));
const fmtCompact = (n) => new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(n);
const fmtPct = (x, digits = 2) => (x === null ? '–' : `${(x * 100).toFixed(digits)}%`);
const fmtMs = (x) => (x === null ? '–' : `${Math.round(x)} ms`);
const fmtUsd = (x) => (x === null ? '–' : `$${nf.format(Math.round(x))}`);
const fmtUsd2 = (x) =>
  x === null ? '–' : `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtDate = (d) =>
  new Date(`${d}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const shiftDate = (d, n) => {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};

/** For metrics where higher is worse. Returns text and a tone class. */
function describeChange(ratio) {
  if (ratio === null || ratio === undefined) return { text: 'no earlier period to compare', tone: 'flat' };
  const diff = ratio - 1;
  if (Math.abs(diff) < 0.05) return { text: 'steady', tone: 'flat' };
  const text = ratio >= 2 ? `${ratio.toFixed(1)}×` : `${Math.round(Math.abs(diff) * 100)}%`;
  return { text: `${diff > 0 ? '↑' : '↓'} ${text}`, tone: diff > 0 ? 'worse' : 'better' };
}

// ---------- filters & URL state ----------
function readFilters() {
  return { service: $('#service').value, from: $('#from').value, to: $('#to').value };
}

function writeUrl(filters) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
  const q = params.toString();
  history.replaceState(null, '', q ? `?${q}` : location.pathname);
}

function markPreset() {
  const { from, to } = readFilters();
  const max = state.meta.maxDate;
  for (const btn of document.querySelectorAll('.presets button')) {
    const days = Number(btn.dataset.days);
    btn.setAttribute('aria-pressed', String(to === max && from === shiftDate(max, -(days - 1))));
  }
}

async function api(path) {
  const res = await fetch(path);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

async function load() {
  const filters = readFilters();
  if (filters.from && filters.to && filters.from > filters.to) {
    showError('"From" must be on or before "To".');
    $('#span').textContent = 'Fix the date range to see data';
    return;
  }
  writeUrl(filters);
  markPreset();
  const params = new URLSearchParams();
  if (filters.service) params.set('service', filters.service);
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);

  const id = ++state.requestId;
  try {
    const summary = await api(`/api/summary?${params}`);
    if (id !== state.requestId) return; // a newer request superseded this one
    state.summary = summary;
    showError(null);
    render();
  } catch (err) {
    if (id === state.requestId) showError(err.message);
  }
}

function showError(message) {
  const el = $('#error');
  el.hidden = !message;
  el.textContent = message ?? '';
}

function focusService(service) {
  $('#service').value = service;
  $('#search').value = '';
  load();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// ---------- rendering ----------
function render() {
  const { summary } = state;
  const scope = $('#service').value || `${state.meta.services.length} services`;
  const span = summary.daily.length;
  const gaps = summary.daily.filter((p) => p.requests === null).length;
  $('#span').textContent = summary.range.from
    ? `${scope} · ${fmtDate(summary.range.from)} – ${fmtDate(summary.range.to)}, ${span} ${span === 1 ? 'day' : 'days'}` +
      (gaps ? ` (${gaps} with no data)` : '')
    : `${scope} · no data in this range`;
  renderAlerts(summary);
  renderKpis(summary);
  renderChart($('#chart-errors'), summary, 'errorRate', (v) => fmtPct(v, v < 0.01 ? 2 : 1), (v) => fmtPct(v, 2));
  renderChart($('#chart-latency'), summary, 'p95Ms', (v) => `${Math.round(v)}`, fmtMs);
  renderTable();
}

function renderAlerts(summary) {
  const list = $('#alerts');
  list.replaceChildren();
  if (!summary.alerts.length) {
    let text = 'No data for this selection.';
    if (summary.services.length) {
      text = summary.totals.comparison
        ? ($('#service').value
          ? `Nothing unusual: ${$('#service').value} is within its normal range for this period.`
          : 'Nothing unusual: every service is within its normal range for this period.')
        : 'No error-rate problems. Pick at least 2 days to compare trends.';
    }
    list.append(h('li', { class: 'ok' }, text));
    return;
  }
  // One line per service, listing all of its findings.
  const byService = new Map();
  for (const a of summary.alerts) {
    if (!byService.has(a.service)) byService.set(a.service, []);
    byService.get(a.service).push(a);
  }
  for (const [service, alerts] of byService) {
    const severity = alerts.some((a) => a.severity === 'critical') ? 'critical' : 'warning';
    const focused = $('#service').value === service;
    list.append(
      h('li', { class: severity },
        h('span', { class: 'svc' }, service),
        h('span', {}, alerts.map((a) => a.message).join(' · ')),
        focused ? null : h('button', { type: 'button', onclick: () => focusService(service) }, 'View'),
      ),
    );
  }
}

function kpi(label, value, ratio, sub) {
  const change = describeChange(ratio);
  const cmp = state.summary.totals.comparison;
  const vs = cmp ? ` vs previous ${cmp.windowDays} days` : '';
  return h('div', { class: 'kpi' },
    h('div', { class: 'label' }, label),
    h('div', { class: 'value' }, value),
    h('div', { class: `delta ${change.tone}` }, change.text === 'no earlier period to compare' ? change.text : `${change.text}${vs}`),
    h('div', { class: 'sub' }, sub),
  );
}

function renderKpis(summary) {
  const t = summary.totals;
  const c = t.comparison;
  const recent = c?.recent;
  const label = c ? `last ${c.windowDays} days` : 'selected range';
  const box = $('#kpis');
  if (!t.records) {
    box.replaceChildren(
      kpi('Error rate', '–', null, 'No requests in this range'),
      kpi('p95 latency', '–', null, 'No requests in this range'),
      kpi('Spend', '–', null, 'No requests in this range'),
    );
    return;
  }
  box.replaceChildren(
    kpi(
      `Error rate, ${label}`,
      fmtPct(recent ? recent.errorRate : t.errorRate),
      c?.change.errorRate,
      `${fmtInt(recent ? recent.errors : t.errors)} failed of ${fmtCompact(recent ? recent.requests : t.requests)} requests`,
    ),
    kpi(
      `p95 latency, ${label}`,
      fmtMs(recent ? recent.p95Ms : t.p95Ms),
      c?.change.p95Ms,
      'Traffic-weighted average of daily p95',
    ),
    kpi(
      `Spend, ${label}`,
      fmtUsd(recent ? recent.costUsd : t.costUsd),
      c?.change.costUsd,
      `${fmtUsd2(recent ? recent.costPerMillion : t.costPerMillion)} per 1M requests · ${fmtUsd(t.costUsd)} whole range`,
    ),
  );
}

function renderChart(container, summary, key, tickFmt, valueFmt) {
  container.replaceChildren();
  const points = summary.daily;
  if (!points.length) {
    container.append(h('p', { class: 'muted small' }, 'No data'));
    return;
  }
  const W = 520, H = 170, L = 40, R = 10, T = 10, B = 22;
  const values = points.map((p) => p[key]).filter((v) => v !== null);
  const max = Math.max(...values, 0) * 1.1 || 1;
  const x = (i) => L + (points.length === 1 ? (W - L - R) / 2 : (i * (W - L - R)) / (points.length - 1));
  const y = (v) => T + (H - T - B) * (1 - v / max);

  const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': container.previousElementSibling?.textContent ?? '' });

  // Shade the "recent" window that trends are measured on.
  const cmp = summary.totals.comparison;
  if (cmp) {
    const start = points.findIndex((p) => p.date === cmp.recentRange[0]);
    if (start > 0) {
      const x0 = (x(start - 1) + x(start)) / 2;
      svg.append(s('rect', { class: 'recent-band', x: x0, y: T, width: W - R - x0, height: H - T - B }));
    }
  }

  for (const v of [0, max / 2, max / 1.1]) {
    svg.append(s('line', { class: 'axis', x1: L, x2: W - R, y1: y(v), y2: y(v) }));
    const label = s('text', { class: 'tick', x: L - 6, y: y(v) + 3, 'text-anchor': 'end' });
    label.textContent = tickFmt(v);
    svg.append(label);
  }
  const xTicks = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];
  for (const i of xTicks) {
    const label = s('text', { class: 'tick', x: x(i), y: H - 6, 'text-anchor': i === 0 ? 'start' : i === points.length - 1 ? 'end' : 'middle' });
    label.textContent = fmtDate(points[i].date);
    svg.append(label);
  }

  // Line with gaps where a day's value is missing (we never draw a fake 0).
  let d = '';
  let pen = false;
  points.forEach((p, i) => {
    if (p[key] === null) { pen = false; return; }
    d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(p[key]).toFixed(1)}`;
    pen = true;
  });
  svg.append(s('path', { class: 'line', d }));
  if (points.length === 1 && points[0][key] !== null) {
    svg.append(s('circle', { class: 'dot', cx: x(0), cy: y(points[0][key]), r: 3 }));
  }

  // Hover read-out.
  const cursor = s('line', { class: 'cursor', y1: T, y2: H - B, visibility: 'hidden' });
  const dot = s('circle', { class: 'dot', r: 3.5, visibility: 'hidden' });
  const hit = s('rect', { x: L, y: T, width: W - L - R, height: H - T - B, fill: 'transparent' });
  svg.append(cursor, dot, hit);
  const tip = $('#tooltip');
  hit.addEventListener('mousemove', (e) => {
    const box = svg.getBoundingClientRect();
    const px = ((e.clientX - box.left) / box.width) * W;
    const i = Math.max(0, Math.min(points.length - 1, Math.round(((px - L) / (W - L - R)) * (points.length - 1))));
    const p = points[i];
    cursor.setAttribute('x1', x(i));
    cursor.setAttribute('x2', x(i));
    cursor.setAttribute('visibility', 'visible');
    if (p[key] !== null) {
      dot.setAttribute('cx', x(i));
      dot.setAttribute('cy', y(p[key]));
      dot.setAttribute('visibility', 'visible');
    } else dot.setAttribute('visibility', 'hidden');
    tip.textContent = p.requests === null
      ? `${fmtDate(p.date)}: no record`
      : `${fmtDate(p.date)}: ${p[key] === null ? 'no data' : valueFmt(p[key])} · ${fmtCompact(p.requests)} req`;
    tip.hidden = false;
    tip.style.left = `${e.clientX + 12}px`;
    tip.style.top = `${e.clientY - 30}px`;
  });
  hit.addEventListener('mouseleave', () => {
    cursor.setAttribute('visibility', 'hidden');
    dot.setAttribute('visibility', 'hidden');
    tip.hidden = true;
  });

  container.append(svg);
}

function sparkline(daily, status) {
  const W = 110, H = 26;
  const vals = daily.map((p) => p.p95Ms);
  const present = vals.filter((v) => v !== null);
  const svg = s('svg', { class: `spark ${status}`, viewBox: `0 0 ${W} ${H}`, 'aria-hidden': 'true' });
  if (present.length < 2) return svg;
  // Scale from zero so day-to-day noise looks small and a real climb stands out.
  const min = 0, max = Math.max(...present);
  const span = max - min || 1;
  let d = '';
  let pen = false;
  vals.forEach((v, i) => {
    if (v === null) { pen = false; return; }
    const px = (i * (W - 2)) / (vals.length - 1) + 1;
    const py = H - 2 - ((v - min) / span) * (H - 4);
    d += `${pen ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`;
    pen = true;
  });
  svg.append(s('path', { d }));
  return svg;
}

function changeBadge(ratio) {
  const c = describeChange(ratio);
  if (c.tone === 'flat') return null;
  return h('span', { class: `change delta ${c.tone}` }, c.text);
}

function renderTable() {
  const tbody = $('#services tbody');
  const q = $('#search').value.trim().toLowerCase();
  const rows = state.summary.services.filter(
    (svc) => !q || svc.service.includes(q) || (svc.region ?? '').toLowerCase().includes(q),
  );
  tbody.replaceChildren();
  if (!rows.length) {
    tbody.append(h('tr', {}, h('td', { colspan: 9, class: 'empty' }, q ? `No service matches "${q}"` : 'No data')));
    return;
  }
  for (const svc of rows) {
    const change = svc.comparison?.change ?? {};
    const statusText = { ok: 'OK', warning: 'Watch', critical: 'Act now' }[svc.status];
    const tr = h('tr', {
      tabindex: '0',
      title: svc.alerts.map((a) => a.message).join('\n') || 'Within normal range',
      onclick: () => focusService(svc.service),
      onkeydown: (e) => { if (e.key === 'Enter') focusService(svc.service); },
    },
      h('td', {}, h('strong', {}, svc.service)),
      h('td', { class: 'muted' }, svc.region ?? '–'),
      h('td', { class: 'num' }, fmtCompact(svc.requests)),
      h('td', { class: 'num' }, fmtPct(svc.errorRate), changeBadge(change.errorRate)),
      h('td', { class: 'num' }, fmtMs(svc.p95Ms), changeBadge(change.p95Ms)),
      h('td', { class: 'num' }, fmtUsd(svc.costUsd)),
      h('td', { class: 'num' }, fmtUsd2(svc.costPerMillion)),
      h('td', {}, sparkline(svc.daily, svc.status)),
      h('td', {}, h('span', { class: `pill ${svc.status}` }, statusText)),
    );
    tbody.append(tr);
  }
}

async function renderQuality() {
  const { stats, issues } = await api('/api/data-quality');
  const gaps = issues.filter((i) => i.action === 'info').length;
  $('#quality summary').textContent =
    `Data quality: ${stats.fixed} fixed, ${stats.excluded} excluded, ${gaps} missing ${gaps === 1 ? 'day' : 'days'}`;
  $('#quality-summary').textContent =
    `${stats.rawRecords} records in the export, ${stats.cleanRecords} used. ` +
    'Nothing is silently changed: every correction is listed here.';
  $('#quality-list').replaceChildren(
    ...issues.map((i) =>
      h('li', {},
        h('span', { class: `tag ${i.action}` }, i.action),
        i.date ? `${fmtDate(i.date)} · ` : '',
        i.service ? h('strong', {}, i.service) : '',
        i.service ? ' · ' : '',
        i.message,
      ),
    ),
  );
}

// ---------- boot ----------
async function init() {
  try {
    state.meta = await api('/api/meta');
  } catch (err) {
    showError(`Could not load the dashboard: ${err.message}`);
    return;
  }
  const { services, minDate, maxDate } = state.meta;
  const select = $('#service');
  for (const svc of services) select.append(h('option', { value: svc }, svc));
  for (const input of [$('#from'), $('#to')]) {
    input.min = minDate;
    input.max = maxDate;
  }

  const params = new URLSearchParams(location.search);
  if (services.includes(params.get('service'))) select.value = params.get('service');
  $('#from').value = params.get('from') || minDate;
  $('#to').value = params.get('to') || maxDate;

  $('#filters').addEventListener('change', load);
  $('#filters').addEventListener('submit', (e) => e.preventDefault());
  $('#filters').addEventListener('reset', (e) => {
    e.preventDefault();
    select.value = '';
    $('#from').value = minDate;
    $('#to').value = maxDate;
    $('#search').value = '';
    load();
  });
  for (const btn of document.querySelectorAll('.presets button')) {
    btn.addEventListener('click', () => {
      $('#to').value = maxDate;
      const from = shiftDate(maxDate, -(Number(btn.dataset.days) - 1));
      $('#from').value = from < minDate ? minDate : from;
      load();
    });
  }
  $('#search').addEventListener('input', () => state.summary && renderTable());

  await load();
  renderQuality().catch(() => {});
}

init();
