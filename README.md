# adsly

Meta Ad Library research CLI. Search ads, tear down a brand page end-to-end, download creatives, and scrape landing pages into an AI-ready research folder.

Built with Node.js + TypeScript and Playwright (Chromium). It reads Meta's own page data (SSR JSON + the same GraphQL pagination the Ad Library UI calls), not fragile CSS scraping.

Repository: https://github.com/auliahanifan/adsly

## Requirements

- Node.js 20+ (tested on 24)
- pnpm
- Chromium via Playwright (installed by the command below)

## Install

```bash
git clone https://github.com/auliahanifan/adsly.git
cd adsly
pnpm install
pnpm exec playwright install chromium   # one-time browser download (~170 MB)
pnpm build
pnpm run link                           # makes the `adsly` command available globally
```

`pnpm run link` creates a symlink in `~/.local/bin/adsly` pointing at `dist/cli.js`. Make sure `~/.local/bin` is on your `PATH`. Alternatively run `pnpm link --global` if your pnpm supports it, or call the CLI directly with `node dist/cli.js ...`.

To update later:

```bash
git pull
pnpm install
pnpm build
```

## Login (optional, recommended)

```bash
adsly login
```

Opens a Chromium window where you can sign in to Facebook; the session is stored in `~/.adsly/profile` and reused by every command. The public Ad Library often works without login, but logging in makes it more reliable. Set `ADSLY_HOME` to move the profile elsewhere.

> `adsly login` is interactive and must be run by a human in a terminal. When it detects no TTY (for example when an agent runs it), it exits with code `3` and asks the human to run it.

## Quick start

```bash
# 1. Teardown a brand: ads, details, creatives, landing pages, report.md
adsly teardown skin1004 --pick 2 --limit 30

# 2. Search a keyword (Indonesia by default)
adsly search "jasa website" --limit 12

# 3. Profile one advertiser by page name, page ID, or Ad Library URL
adsly advertiser 106338831229463 --detail --download

# 4. Inspect one ad by Library ID
adsly ad 2307890703105576

# 5. Download creatives for an existing research folder
adsly creative ./adsly/skin1004-indonesia
```

Each command creates a folder under `./adsly/<slug>/` (or `--out <dir>`) containing `ads.json`, `ads.md`, `ads.csv`, and for teardowns also `report.md`, `creative/`, and `landing/`.

## Agent usage

`adsly` is designed to be driven by coding agents. Run `adsly guide` for a compact machine-oriented guide.

- Pass `--json` to any data command (`search`, `advertiser`, `resolve`, `teardown`, `ad`, `creative`, `batch`). It implies `--quiet`: stdout becomes a single JSON object with absolute paths and counts, and progress logs on stderr are suppressed. The flag can go before or after the subcommand, or set `ADSLY_JSON=1`. `ADSLY_QUIET=1`, `ADSLY_OUT=<base dir>`, and `ADSLY_HOME=<dir>` are also supported.
- `adsly guide` prints a compact guide for coding agents. `adsly info` prints command, option, envelope, and exit-code metadata as JSON.
- On success, the JSON envelope is:

```json
{
  "ok": true,
  "command": "teardown",
  "outDir": "/abs/path/adsly/brand",
  "files": ["/abs/path/adsly/brand/ads.json", "..."],
  "title": "Teardown: Brand",
  "query": "brand",
  "advertiser": { "pageId": "123", "name": "Brand" },
  "advertiserCandidates": [{ "pick": 1, "pageId": "123", "name": "Brand", "category": "...", "likes": 54884 }],
  "counts": {
    "ads": 30, "active": 30, "inactive": 0, "versions": 32,
    "longestRunningDays": 356, "avgDaysRunning": 120, "medianDaysRunning": 90,
    "uniqueLandingUrls": 12, "landingsScraped": 11, "landingsFailed": 1,
    "creativeVideos": 10, "creativeImages": 25, "creativeFiles": 35
  },
  "report": "/abs/path/adsly/brand/report.md",
  "totalResultsText": "~100 results",
  "warnings": []
}
```

- On failure, stdout is still JSON when `--json` is passed: `{"ok":false,"error":{"code":"USAGE","message":"...","exitCode":2}}`.
- Exit codes: `0` success, `1` unexpected error (`ERROR`), `2` usage error (`USAGE`), `3` login required or login needs a human (`LOGIN_REQUIRED` / `LOGIN_INTERACTIVE_REQUIRED`), `4` not found (`NOT_FOUND`).
- `ads.json` meta includes `tool`, `toolVersion`, and `schemaVersion` (`1`).
- A run with 0 ads still exits `0`. Check `counts.ads === 0`, `warnings`, and `advertiserCandidates` before treating it as done.
- Reruns into the same output folder overwrite results and reset generated `creative/` and `landing/` folders so stale files do not linger. For `--out` folders that do not already contain `ads.json`, subfolders are left untouched.
- Parallel invocations are safe. If the logged-in profile is busy, the run falls back to a temporary logged-out profile and adds a warning to the JSON result.
- Typical agent pattern:

```bash
result=$(adsly search "jasa website" --limit 5 --json --quiet)
out=$(printf '%s' "$result" | jq -r '.outDir')
jq '.ads[] | {libraryId, pageName, daysRunning, ctaText}' "$out/ads.json"
```

- If the CLI exits with code `3`, ask the human to run `adsly login` in their terminal. Do not attempt to log in from the agent.

## Commands

### `adsly search <keyword>`

Search the Ad Library by keyword.

```bash
adsly search "skincare" --limit 30
adsly search "kopi" --media video --platform facebook,instagram --status active
adsly search "protein" --country US --status inactive --start-from 2026-01-01 --start-to 2026-06-30
adsly search "skincare" --detail --download
```

Options:

| Flag | Description |
| --- | --- |
| `-c, --country <code>` | Country code, default `ID`; `ALL` for all countries |
| `-s, --status <status>` | `active` (default), `inactive`, or `all` |
| `-m, --media <type>` | `all` (default), `video`, `image` |
| `-p, --platform <list>` | Comma-separated: `facebook,instagram,audience_network,messenger,threads,whatsapp` |
| `--start-from`, `--start-to` | Date range `YYYY-MM-DD` |
| `-l, --limit <n>` | Max ads (default `30`, `0` = all) |
| `-o, --out <dir>` | Research folder (default `./adsly/search-<keyword>`) |
| `--detail` | Open every ad's detail modal for transparency, payer, EU/BR reach |
| `--download` | Download creative media into `creative/` |
| `--headed` | Show the browser window |
| `--json` | Print a machine-readable JSON result to stdout |
| `--quiet` | Suppress progress logs on stderr |
| `--concurrency <n>` | Parallel media downloads / landing scrapes (1-16, default 4) |

### `adsly resolve <target>`

Resolve an advertiser name or Ad Library URL to candidate pages without writing any files. Useful before a teardown when the brand name is ambiguous. The `pick` numbers match `--pick N`.

```bash
adsly resolve "skin1004" --json
adsly resolve "skin1004" --country ID
```

### `adsly advertiser <target>`

Fetch active ads from one advertiser. `target` can be a page name (resolved via Ad Library typeahead), a numeric page ID, or an Ad Library URL containing `view_all_page_id`.

```bash
adsly advertiser skin1004
adsly advertiser 106338831229463 --detail --download
adsly advertiser skin1004 --pick 2      # choose another typeahead match
```

Supports the same filter options as `search`.

### `adsly ad <libraryId>`

Fetch one ad by Library ID: full ad data, detail modal data (transparency/payer), creative downloads, and landing page scrape (all distinct links, up to 10).

```bash
adsly ad 2307890703105576
adsly ad 2307890703105576 --country US --no-landing --no-creatives
```

### `adsly teardown <brand>`

Full brand teardown: resolve advertiser → collect ads → details → creative downloads → landing page scrape → `report.md` + `ads.json` + `ads.csv` + `ads.md`.

```bash
adsly teardown skin1004
adsly teardown skin1004 --pick 2 --limit 50 --max-landings 20
adsly teardown skin1004 --page-id 106338831229463 --status all --limit 100
```

Extra options on top of the filter options:

| Flag | Description |
| --- | --- |
| `--page-id <id>` | Skip name resolution and use this advertiser page ID |
| `--pick <n>` | Choose candidate N from the typeahead list printed on screen |
| `--no-detail` | Skip opening ad detail modals |
| `--no-creatives` | Skip creative downloads |
| `--no-landing` | Skip landing page scraping |
| `--max-landings <n>` | Max unique landing URLs to scrape (default `30`) |
| `--concurrency <n>` | Parallel media downloads and landing scrapes (1-16, default 4) |

If the brand name is ambiguous, `adsly` prints the candidates (with page IDs and likes) and picks the exact-name match first. Pass `--pick N` or `--page-id` to use another page.

### `adsly batch <manifest>`

Run several adsly jobs from a JSON manifest with bounded concurrency. Use `-` to read the manifest from stdin. Each job runs as an isolated child process with `--json --quiet`, so parallel Chromium sessions and profile-lock fallback behave like separate CLI calls.

```json
{
  "jobs": [
    { "command": "search", "target": "jasa website", "options": { "limit": 5 } },
    { "command": "teardown", "target": "skin1004", "options": { "pick": 2, "limit": 10, "noCreatives": true } },
    { "command": "resolve", "target": "smart growth society", "options": { "country": "ID" } }
  ]
}
```

```bash
adsly batch jobs.json --concurrency 3 --json
adsly batch - --json < jobs.json
```

Options: `command` is one of `search`, `advertiser`, `teardown`, `ad`, `creative`, `resolve`; `target` is the positional argument; `options` maps camelCase CLI flags to values (`country`, `limit`, `pick`, `pageId`, `detail`, `download`, `noCreatives`, `noLanding`, `noDetail`, `maxLandings`, `out`, ...). Batch concurrency is 1-8 (default 2).

Result envelope: `{ ok, command: "batch", total, succeeded, failed, jobs: [...] }`. Each job entry has `index`, `command`, `target`, `ok`, `exitCode`, and either `result` (the normal JSON envelope) or `error`. Exit code is `0` when all jobs succeed, `1` when any job fails (with `error.code: "JOB_FAILED"`).

### `adsly creative <target>`

Download creatives (videos, images, thumbnails) for every ad in a research folder, or for a single Library ID. Existing non-empty creative files are skipped, so reruns are fast. Downloads run in parallel with `--concurrency`.

```bash
adsly creative ./adsly/skin1004-indonesia
adsly creative 2307890703105576
```

## Output folders

Each research run creates a folder like `./adsly/<slug>/` and keeps run data beside generated assets.

For `search` / `advertiser`:

- `ads.json` — complete structured data (meta, filters, summary, ads with raw snapshot + details + landing results)
- `ads.compact.json` — same shape but normalized ads without the raw Facebook snapshot, details raw payload, or landing `links`/`forms` (smaller, ideal for agents to read)
- `ads.md` — readable ad-by-ad swipe file, sorted by longest running
- `ads.csv` — one row per ad (good for spreadsheets)

For `teardown`:

- everything above, plus:
- `report.md` — key numbers, top long-running ads, swipe copy, creative mix, CTA/platform breakdown, landing pages & offers, copy themes
- `creative/<libraryId>/` — `video-1.mp4`, `image-1.jpg`, `thumb-1.jpg`, `card-N-image.jpg`, etc.
- `landing/` — `NN-domain.jpg` screenshots (landing metadata lives in `ads.json` under each ad's `landingResults`)

For `ad`:

- `ads.json`, `ads.compact.json`, `ads.md`, `ads.csv` for the single ad, plus `creative/<libraryId>/` and `landing/`

A typical recorded ad includes: library ID, advertiser (page ID, name, URL, categories, likes), active status, start/end dates, days running, platforms, display format, media type, body copy, title, caption, CTA text/type, link URL/domain/description, images, videos (HD/SD/preview), card items, version count, spend/currency, impressions text, transparency fields (EU reach, BR reach, payer/beneficiary, targeted countries), landing page data (title, meta, headings, visible text, CTAs, links, contact/checkout/social links, forms, tracking pixels, prices, product offers from JSON-LD, screenshot path), creative file list, and the raw Facebook snapshot.

## How it works

- **Page 1 ads** come from the streamed SSR JSON blobs embedded in the Ad Library HTML (`search_results_connection`).
- **More ads** are collected by scrolling and capturing the `AdLibrarySearchPaginationQuery` GraphQL responses.
- **Detail data** is captured by clicking each card's "See ad details" button and reading the `AdLibraryAdDetailsQuery` response keyed by its `adArchiveID`.
- **Single ad** (`adsly ad`) reads the deep-link SSR payload (`deeplink_ad_archive`) from `?id=<libraryId>`.
- **Advertiser resolution** uses the Ad Library typeahead query (`useAdLibraryTypeaheadSuggestionDataSourceQuery`).
- **Landing pages** are opened in real Chromium pages (1440px wide) with a 30s navigation timeout, then extracted and screenshotted.

## Notes & limits

- Meta changes the Ad Library UI/data shapes from time to time. The core queries are isolated in `src/gql.ts` (parsing) and `src/adlibrary.ts` (capture).
- "This ad has multiple versions" is recorded as `versionsCount` (`collation_count`). Meta shows one representative version per collation; individual versions are not exposed in the listing payloads this CLI reads.
- EU transparency fields only exist for ads targeting EU audiences; other ads will have `details` without reach/payer values.
- Landing pages are fetched like a bot; shops (Shopee, TikTok Shop, etc.) may show a verification page or block access. Screenshots and data reflect what the browser actually received.
- Keep `--limit` modest and add pauses if you run large batches; Meta may rate-limit or captcha aggressive browsing. If Ad Library starts asking for login, run `adsly login`.
- Playwright's Chromium lives in its own cache (`~/Library/Caches/ms-playwright` on macOS, `~/.cache/ms-playwright` on Linux); the session profile is at `~/.adsly/profile` (override with `ADSLY_HOME`).
- This project is not affiliated with Meta. You are responsible for how you use the scraped data and for complying with Meta's terms and applicable law.

## Project layout

```
src/
  cli.ts          command definitions and workflows
  adlibrary.ts    search collection, detail capture, typeahead resolution, single ad
  gql.ts          GraphQL/SSR payload parsing and normalization
  browser.ts      persistent Chromium context
  creative.ts     media task builder + downloads
  landing.ts      landing page scrape + batch orchestration
  report.ts       summary, Markdown, CSV, teardown report
  output.ts       research folder read/write
  types.ts        shared types
  config.ts, util.ts
```
