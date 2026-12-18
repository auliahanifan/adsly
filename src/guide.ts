export const AGENT_GUIDE = `# adsly - coding agent guide

Meta Ad Library research CLI built for agents. Non-interactive (except \`adsly login\`),
machine-readable with \`--json\`, predictable exit codes.

## Golden rules

- Pass \`--json\` (it implies \`--quiet\`): stdout becomes one JSON object (result or
  error) and stderr progress is suppressed. You can put the flag before or after the
  subcommand, or set \`ADSLY_JSON=1\` in the environment.
- Never build your own Ad Library scraper when adsly can do it.
- Read full ad data from \`outDir/ads.json\` (compact version: \`outDir/ads.compact.json\`,
  report: \`outDir/report.md\`). stdout only returns paths and counts.
- Start small: \`--limit 3\` to 10 to validate a keyword/advertiser, then raise it.
- Before a teardown on an ambiguous brand, run \`adsly resolve "<brand>" --json\` to see
  candidates with \`pick\` numbers. Then pass \`--pick N\` or \`--page-id <id>\`.
- A run with 0 ads still exits \`0\`. Check \`counts.ads === 0\`, \`warnings\`, and
  \`advertiserCandidates\`, then retry with another \`--pick\` or relax filters.
- Reruns into the same \`outDir\` overwrite the files and reset \`creative/\` + \`landing/\`
  so stale assets do not linger. Use \`--out\` for a different folder.
- Parallel calls are safe: if the logged-in profile is busy, a run automatically falls
  back to a temporary logged-out profile and adds a warning to the JSON result.

## Commands

| Command | Purpose |
| --- | --- |
| \`adsly search "<keyword>" [opts]\` | Keyword search |
| \`adsly advertiser <name\\|pageId\\|url> [opts]\` | Ads from one advertiser |
| \`adsly resolve <name\\|url> [opts]\` | Resolve advertiser candidates only (no files) |
| \`adsly teardown <brand> [opts]\` | Full brand report + creatives + landing pages |
| \`adsly ad <libraryId> [opts]\` | One ad + details + creatives + landing page |
| \`adsly creative <folder\\|libraryId> [opts]\` | Download media for existing ads |
| \`adsly batch <manifest\\|-> [opts]\` | Run multiple jobs from a JSON manifest with bounded concurrency |
| \`adsly guide\` | This guide |
| \`adsly info\` | Command/option/envelope metadata as JSON |
| \`adsly login\` | Human-only: sign in to Facebook in a browser window |

### Common filter options (search, advertiser, teardown)

- \`-c, --country <code>\` country code, default \`ID\`; \`ALL\` for all countries
- \`-s, --status <active|inactive|all>\` default \`active\`
- \`-m, --media <all|video|image>\` default \`all\`
- \`-p, --platform <list>\` comma-separated: facebook, instagram, audience_network, messenger, threads, whatsapp
- \`--start-from <YYYY-MM-DD>\`, \`--start-to <YYYY-MM-DD>\`
- \`-l, --limit <n>\` max ads, default 30, \`0\` = all (avoid \`0\` on broad keywords)
- \`-o, --out <dir>\` research folder (default \`./adsly/<slug>\`, or \`$ADSLY_OUT/<slug>\`)
- \`--headed\` show the browser window (debug only)
- \`--json\` machine-readable stdout (implies \`--quiet\`)
- \`--quiet\` suppress progress on stderr
- \`--concurrency <n>\` parallel media downloads / landing scrapes (1-16, default 4)

### Command specific

- \`search\`: \`--detail\` (transparency/payer/EU reach), \`--download\` (creatives)
- \`advertiser\`: \`--pick <n>\`, \`--detail\`, \`--download\`
- \`resolve\`: \`--country <code>\`
- \`teardown\`: \`--page-id <id>\`, \`--pick <n>\`, \`--no-detail\`, \`--no-creatives\`, \`--no-landing\`, \`--max-landings <n>\` (default 30)
- \`ad\`: \`--country <code>\`, \`--out <dir>\`, \`--no-creatives\`, \`--no-landing\`
- \`creative\`: \`--country <code>\`, \`--out <dir>\` (only used for Library ID targets); skips files that already exist
- \`batch\`: \`--concurrency <n>\` parallel jobs (1-8, default 2); manifest is \`{"jobs":[{"command":"search|advertiser|teardown|ad|creative|resolve","target":"...","options":{...}}]}\`; option keys are camelCase CLI flags (country, limit, pick, pageId, detail, download, noCreatives, noLanding, noDetail, maxLandings, out, ...); use \`-\` to read the manifest from stdin

## Environment variables

- \`ADSLY_JSON=1\` force JSON output for every command
- \`ADSLY_QUIET=1\` suppress progress logs
- \`ADSLY_OUT=<dir>\` base directory for default research folders
- \`ADSLY_HOME=<dir>\` profile/config directory (default \`~/.adsly\`)

## JSON result on stdout

Success:

\`\`\`json
{
  "ok": true,
  "command": "teardown",
  "outDir": "/abs/path/adsly/brand",
  "files": ["/abs/path/adsly/brand/ads.json", "/abs/path/adsly/brand/ads.compact.json", "..."],
  "title": "Teardown: Brand",
  "query": "brand",
  "advertiser": { "pageId": "123", "name": "Brand" },
  "advertiserCandidates": [
    { "pick": 1, "pageId": "123", "name": "Brand", "category": "...", "likes": 54884 }
  ],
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
\`\`\`

\`adsly resolve\` returns:

\`\`\`json
{
  "ok": true,
  "command": "resolve",
  "query": "skin1004",
  "country": "ID",
  "candidates": [
    { "pick": 1, "pageId": "101611335423197", "name": "SKIN1004", "category": "...", "likes": 54884, "igUsername": null, "igFollowers": null, "verification": "BLUE_VERIFIED" }
  ]
}
\`\`\`

\`adsly batch\` returns \`{ ok, command: "batch", total, succeeded, failed, jobs: [...] }\`.
Each job entry has \`index, command, target, ok, exitCode\` plus \`result\` (its normal
JSON envelope) or \`error\`. Batch exits \`0\` when all jobs succeed, \`1\` when any job
fails and adds \`error: { code: "JOB_FAILED" }\`.

Failure (stdout is still JSON when \`--json\` is passed):

\`\`\`json
{ "ok": false, "error": { "code": "USAGE", "message": "...", "exitCode": 2 } }
\`\`\`

## Exit codes

- \`0\` success (also when 0 ads were found: inspect \`counts.ads\`)
- \`1\` unexpected error (\`ERROR\`)
- \`2\` usage error (\`USAGE\`): bad flag values, invalid --pick range, unknown option
- \`3\` login required (\`LOGIN_REQUIRED\`) or login must be run by a human (\`LOGIN_INTERACTIVE_REQUIRED\`)
- \`4\` not found (\`NOT_FOUND\`): unknown ad, advertiser, or missing ads.json

If you get exit code 3, tell the user to run \`adsly login\` in their terminal and wait.
Do not try to log in yourself.

## Output files

- \`outDir/ads.json\`: \`{ meta, ads[] }\`; \`meta.schemaVersion\` is 1, includes filters,
  advertiser, advertiserCandidates, totalResultsText, summary counts.
- \`outDir/ads.compact.json\`: same shape but normalized ads without \`raw\` snapshot,
  details raw payload, or landing \`links\`/\`forms\` (smaller, ideal for reading).
- \`outDir/ads.md\`: swipe file sorted by longest running.
- \`outDir/ads.csv\`: one row per ad.
- \`outDir/report.md\`: teardown report (teardown only).
- \`outDir/creative/<libraryId>/\`: videos, images, thumbnails.
- \`outDir/landing/\`: screenshots (metadata lives in each ad's \`landingResults\`).

Key fields per ad in \`ads.json\` / \`ads.compact.json\`:
\`libraryId\`, \`pageId\`, \`pageName\`, \`isActive\`, \`startDate\`, \`endDate\`, \`daysRunning\`,
\`platforms\`, \`displayFormat\`, \`mediaType\`, \`body\`, \`title\`, \`caption\`, \`ctaText\`, \`ctaType\`,
\`linkUrl\`, \`linkDomain\`, \`images[]\`, \`videos[]\`, \`cards[]\`, \`versionsCount\`, \`details\`
(EU/BR reach, payer, targeted countries), \`landingResults[]\` (title, text, ctas, prices,
products, pixels, screenshot), \`creativeFiles[]\`, and in \`ads.json\` only \`raw\`
(original Facebook snapshot).

## Examples

\`\`\`bash
adsly resolve "skin1004" --json
adsly search "jasa website" --limit 5 --json
adsly advertiser 106338831229463 --detail --json
adsly teardown "skin1004" --pick 2 --limit 10 --no-creatives --json
adsly ad 2307890703105576 --json
adsly creative ./adsly/skin1004-indonesia --json
adsly teardown 106338831229463 --limit 10 --concurrency 6 --json
\`\`\`

Batch manifest example (\`jobs.json\`):

\`\`\`json
{
  "jobs": [
    { "command": "search", "target": "jasa website", "options": { "limit": 5 } },
    { "command": "teardown", "target": "skin1004", "options": { "pick": 2, "limit": 10, "noCreatives": true } },
    { "command": "resolve", "target": "smart growth society", "options": { "country": "ID" } }
  ]
}
\`\`\`

\`\`\`bash
adsly batch jobs.json --concurrency 3 --json
\`\`\`

Typical agent pattern:

\`\`\`bash
result=$(adsly teardown 106338831229463 --limit 10 --json)
out=$(printf '%s' "$result" | jq -r '.outDir')
jq '.ads[] | {libraryId, pageName, daysRunning, body: (.body | .[0:80])}' "$out/ads.compact.json"
\`\`\`
`;
