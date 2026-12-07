# Service health: the morning view

A dashboard for an operations lead who has 30 days of usage data for eight services and about ten minutes each morning. It answers one question first: **does anything need my attention today, and why?**

The page, top to bottom: needs attention → three headline numbers → daily trends → per-service table → data-quality log.

## Run it

Requires Node.js 20 or newer. There are no dependencies to install.

```bash
npm start      # http://localhost:3000
npm run dev    # same, restarts when you edit a file
npm test       # 27 tests: cleaning, metrics, and the API against the real export
```

`PORT` and `DATA_FILE` environment variables override the defaults (`3000`, `data/service-usage.json`).

## What's on the page

1. **Needs attention.** Services the page flags on its own, worst first, in plain language. For example: *search: error rate up 3.2× (0.84% → 2.70%) and p95 up 3.3× (336 ms → 1105 ms), last 7 days vs the 7 before.* A **View** button focuses the page on that service.
2. **Three numbers to decide from:** error rate, p95 latency and spend for the most recent window, each with its change against the window before. Spend also shows **cost per 1M requests**, which separates "busier" from "more expensive".
3. **Daily trend charts** for error rate and p95. The shaded band marks the window the trend numbers are measured on. Missing days show as gaps, never as zero.
4. **Services table**, sorted by severity and then by traffic. It has a p95 sparkline and a status for each service (OK / Watch / Act now). Click a row to filter to that service.
5. **Data quality log**: every record that was fixed, excluded or found missing, with the reason.

**Filters:** service, date range (with 7d/14d/30d presets), and a search box for service or region. Filters are kept in the URL, so a view can be bookmarked or shared.

### How "getting worse" is decided

Each service's **last 7 days are compared with the 7 days before**. For short ranges the window shrinks to half the range. Comparing whole weeks matters here because traffic drops sharply at weekends (for example, payments-api handles about 50k requests on a Sunday against about 90k on a weekday), so day-over-day comparisons would raise false alarms every Monday.

Windows are **calendar days shared by every service**, not "the last 7 days that have data". Spend and volume are compared **per day**. Together these keep a missing day from distorting a trend. Without them, web-gateway's missing 10-19 would pull an older day into its window, and its spend would look 1.23× higher when it's really 1.05×. A test covers this.

| Signal | Watch | Act now |
|---|---|---|
| Error rate vs previous window | ≥ 1.5× (and at least +0.25 pts) | ≥ 2× |
| Error rate, absolute | ≥ 2% of requests | |
| p95 latency vs previous window | ≥ 1.3× | ≥ 1.75× |
| Spend vs previous window | ≥ 1.3× | |

The thresholds live in one place (`THRESHOLDS` in `src/metrics.js`). On this data only **search** is flagged. The other seven services stay quiet, and a test covers that.

## The data's rough edges, and what I did

The export has 241 records. 239 are used.

| Found | What I did | Why |
|---|---|---|
| `Payments-API` (different casing) on 2026-10-19 | Normalized service names to lowercase | Otherwise one service would show up as two |
| That `Payments-API` row has 588,035 requests and a 46 ms p95, about 6.5× payments-api's normal volume, and conflicts with the real payments-api row for that day | **Kept the record that matches the service's usual volume and excluded the other.** Logged it. | Adding it in would show a 6× traffic spike that never happened |
| web-gateway has **no record for 2026-10-19**, and the excluded row matches web-gateway's profile almost exactly | Reported the gap and noted the likely mislabel. **Did not reassign it automatically.** | It's very probably web-gateway's row, but relabelling data on a guess is a decision for whoever owns the export. The page says that day's totals are understated. |
| Exact duplicate of payments-api on 2026-10-12 | Kept one copy | Double counting |
| `p95_ms: null` for media-resize (10-05) and auth-api (10-15) | Left out of latency figures | Counting a missing value as 0 ms would make latency look better |
| `cost_usd: -130.28` for search on 10-09 | Left out of cost figures | A negative usage cost is a credit or a sign error. Using its absolute value would be a guess. |

The cleaner (`src/clean.js`) also handles problems this file doesn't have, so a future export doesn't break the page: unparseable or impossible dates, missing service names, numeric strings, negative request counts, and errors greater than requests. Every change it makes is recorded and shown on the page under **Data quality**.

Aggregation choices: error rate is **total errors ÷ total requests**, not an average of daily rates. p95 across days or services is a **traffic-weighted average of daily p95s**. That's an approximation, because true percentiles can't be combined without the raw latency data, and the page labels it that way.

## Layout

```
src/clean.js     validate, normalize, dedupe, find gaps (pure, no I/O)
src/metrics.js   aggregation, window comparison, alert rules (pure)
src/server.js    node:http server: JSON API + static files
public/          index.html, app.js (vanilla JS, SVG charts), styles.css
test/            node:test suites
data/            the provided export
```

**API** (all `GET`; bad parameters return `400` with a message):

| Endpoint | Returns |
|---|---|
| `/api/meta` | services and date span |
| `/api/summary?service=&from=&to=` | totals, window comparison, daily series, per-service figures, alerts |
| `/api/usage?service=&from=&to=` | cleaned rows |
| `/api/data-quality` | cleaning stats and every issue found |

`service` accepts a comma-separated list. Dates use the `YYYY-MM-DD` format.

## Decisions and trade-offs

- **No dependencies.** Node's built-in `http` and `node:test`, plus hand-drawn SVG charts. `npm start` works straight after cloning, and there's nothing to audit or keep updated. The cost is a small amount of hand-written chart code that a library would have provided.
- **Clean once at startup.** The dataset is small and static. For a live feed I'd clean on ingest and store the results.
- **Explain rather than hide.** Every excluded or corrected record is visible on the page. An operations lead should be able to see why a number is what it is.

## What I'd change with more time

**Make the alert thresholds per-service and learned from each service's own history** (for example, flag anything more than 3 standard deviations from its trailing 4-week baseline for that weekday) instead of fixed ratios. Fixed ratios work on this data, but `reports` normally runs at around 1% errors and 900 ms p95, while `web-gateway` runs at 0.1% and 45 ms. One rule can't be right for both as more services are added.

Next on the list: a "what changed" annotation feed (deploys, incidents) on the charts, and a browser-level test of the page itself.


