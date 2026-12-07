import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cleanData, isValidDate, normalizeService } from './clean.js';
import { buildSummary, filterRows } from './metrics.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DEFAULT_DATA_FILE = path.join(ROOT, 'data', 'service-usage.json');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

export function loadDataset(file = DEFAULT_DATA_FILE) {
  return cleanData(JSON.parse(readFileSync(file, 'utf8')));
}

class BadRequest extends Error {}

function parseFilters(params, dataset) {
  const known = new Set(dataset.stats.services);
  const services = (params.get('service') ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s !== 'all')
    .map(normalizeService);
  const unknown = services.filter((s) => !known.has(s));
  if (unknown.length) throw new BadRequest(`Unknown service: ${unknown.join(', ')}`);

  const from = params.get('from') || null;
  const to = params.get('to') || null;
  for (const [name, value] of [['from', from], ['to', to]]) {
    if (value && !isValidDate(value)) throw new BadRequest(`"${name}" must be a date like 2026-10-01`);
  }
  if (from && to && from > to) throw new BadRequest('"from" must not be after "to"');
  return { services, from, to };
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function serveStatic(res, pathname) {
  let relative;
  try {
    relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch {
    return sendJson(res, 404, { error: 'Not found' }); // malformed %-encoding
  }
  const file = path.resolve(PUBLIC_DIR, relative);
  if (file !== PUBLIC_DIR && !file.startsWith(PUBLIC_DIR + path.sep)) {
    return sendJson(res, 404, { error: 'Not found' });
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(body);
  } catch {
    sendJson(res, 404, { error: 'Not found' });
  }
}

export function createServer(dataset) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method !== 'GET') return sendJson(res, 405, { error: 'Only GET is supported' });

      switch (url.pathname) {
        case '/api/health':
          return sendJson(res, 200, { ok: true });
        case '/api/meta':
          return sendJson(res, 200, {
            services: dataset.stats.services,
            minDate: dataset.stats.minDate,
            maxDate: dataset.stats.maxDate,
          });
        case '/api/summary':
          return sendJson(res, 200, buildSummary(dataset.rows, parseFilters(url.searchParams, dataset)));
        case '/api/usage':
          return sendJson(res, 200, { rows: filterRows(dataset.rows, parseFilters(url.searchParams, dataset)) });
        case '/api/data-quality':
          return sendJson(res, 200, { stats: dataset.stats, issues: dataset.issues });
        default:
          if (url.pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found' });
          return await serveStatic(res, url.pathname);
      }
    } catch (err) {
      if (err instanceof BadRequest) return sendJson(res, 400, { error: err.message });
      console.error(err);
      return sendJson(res, 500, { error: 'Something went wrong' });
    }
  });
}

// Run directly: `npm start`
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const file = process.env.DATA_FILE || DEFAULT_DATA_FILE;
  let dataset;
  try {
    dataset = loadDataset(file);
  } catch (err) {
    console.error(`Could not load usage data from ${file}: ${err.message}`);
    process.exit(1);
  }
  const port = Number(process.env.PORT) || 3000;
  const { stats } = dataset;
  console.log(
    `Loaded ${stats.rawRecords} records → ${stats.cleanRecords} clean ` +
      `(${stats.fixed} fixed, ${stats.excluded} excluded) for ${stats.services.length} services, ${stats.minDate} to ${stats.maxDate}`,
  );
  createServer(dataset).listen(port, () => console.log(`Dashboard running at http://localhost:${port}`));
}
