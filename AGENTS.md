# AGENTS.md

Guidance for coding agents working on this repository.

## What this is

`adsly` is a Meta Ad Library research CLI designed to be driven by coding agents. Source lives in `src/`, compiled output in `dist/`, global command is `~/.local/bin/adsly` (symlink to `dist/cli.js`).

## Build and verify

```bash
cd ~/Dev/adsly
pnpm build                       # tsc -> dist; symlink picks changes up automatically
pnpm test                        # build + fixture-page tests in Chromium (test/)
adsly --version
adsly guide                      # compact agent guide (keep in sync with CLI)
adsly search "kopi" --limit 2 --json --quiet
```

`pnpm link --global` is not supported by Volta on this machine; `pnpm run link` recreates the `~/.local/bin/adsly` symlink if needed.

## CLI contract for agents

Every data command (`search`, `advertiser`, `teardown`, `ad`, `creative`) must:

- Accept `--json` and `--quiet` anywhere (global program options plus subcommand options, and `ADSLY_JSON` / `ADSLY_QUIET` env vars). `--json` implies `--quiet`. With `--json`, stdout is exactly one JSON object (success envelope or error envelope), never mixed with progress text. Progress goes to stderr via `log()` from `src/util.ts`.
- Return the `CliResult` envelope defined in `src/cli.ts`: `ok`, `command`, absolute `outDir`, absolute `files`, `title`, `query`, `advertiser`, `advertiserCandidates`, `counts`, `report`, `totalResultsText`, `warnings`. Keep `resolve` (advertiser candidates only), `info` (CLI metadata JSON), and `batch` (runs child CLI jobs from a JSON manifest with bounded concurrency; exit 1 + `error.code: JOB_FAILED` when any job fails) working.
- Media downloads run with `mapLimit` concurrency (`--concurrency`, default 4); `creative` mode passes `skipExisting: true` so existing non-empty files are reused instead of redownloaded.
- Use `CliError` from `src/errors.ts` with stable exit codes: `0` ok (including 0 ads found), `1` ERROR, `2` USAGE, `3` LOGIN_REQUIRED / LOGIN_INTERACTIVE_REQUIRED, `4` NOT_FOUND.
- Never prompt interactively. `login` is the only interactive command and must refuse non-TTY stdin with exit code 3.
- Persist full data to `outDir/ads.json` and raw-free data to `outDir/ads.compact.json`; stdout only carries paths/counts, not ad payloads.
- Fresh collection commands (search/advertiser/teardown/ad) call `resetGeneratedDirs(outDir)` before downloading so reruns into the same folder cannot leave stale `creative/` or `landing/` files. It must only touch folders that already contain `ads.json`.
- `launchPersistent` takes a PID lock file (`<profile>.lock`) and falls back to a temporary logged-out profile when the main profile is busy, so parallel agent calls work. Release the lock and clean the temp dir on context close; surface `usedEphemeralProfile()` as a warning in the CLI result.
- Add examples + an agent tip to every command's `--help` via `addHelpText`.
- Keep `src/guide.ts` (printed by `adsly guide`), `buildCliInfo()` (printed by `adsly info`), and README's Agent usage section in sync when flags, envelope fields, or exit codes change.

## Scraping invariants

- Page 1 of a listing is streamed inside SSR `<script type="application/json">` blobs (`search_results_connection`) and can arrive several seconds after `domcontentloaded`. `collectSearch` polls for it and merges it before GraphQL pages. Pagination responses (`AdLibrarySearchPaginationQuery`) only cover later pages.
- The listing cards render after the SSR data; `enrichDetails` waits for the "See ad details" buttons before clicking.
- Detail data (`AdLibraryAdDetailsQuery`) is captured by clicking each card button. Register `waitForResponse` before clicking, key results by `variables.adArchiveID`, then close the modal with Escape / Close.
- Single ad (`adsly ad`) reads `deeplink_ad_archive` from the SSR blob at `?id=<libraryId>` and clicks the last "See ad details" button (the deep-link modal's button).
- Advertiser resolution types into the search box on a `q=test` Ad Library URL; the bare Ad Library URL does not reliably render the search input.
- Functions passed to `page.evaluate()` run in the browser, not Node. They must be fully self-contained: no references to module scope helpers (e.g. imported `uniq`) or variables.

## Project layout

- `src/cli.ts`: commander wiring, options, command workflows
- `src/guide.ts`: agent guide text
- `src/errors.ts`: `CliError` and exit codes
- `src/adlibrary.ts`: listing collection, detail capture, typeahead resolution, single ad
- `src/gql.ts`: GraphQL/SSR parsing and normalization
- `src/browser.ts`: persistent Chromium context (`~/.adsly/profile`)
- `src/creative.ts`: media task builder and downloads
- `src/landing.ts`: landing page extraction (browser context) and batch scraping
- `src/report.ts`: summary, ads.md, ads.csv, report.md
- `src/output.ts`: research folder read/write
- `src/types.ts`, `src/config.ts`, `src/util.ts`

## Notes

- Output folders in user projects (e.g. `adsly/search-*`, `adsly/teardown-*`) are research data, not part of this repo.
- No secrets are stored in the repo. Facebook session lives in `~/.adsly/profile`; override with `ADSLY_HOME`.
- Do not commit `node_modules/` or `dist/`.
