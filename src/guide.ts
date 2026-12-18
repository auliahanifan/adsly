export const AGENT_GUIDE = `# adsly - coding agent guide

Meta Ad Library research CLI built for agents. Non-interactive (except \`adsly login\`),
machine-readable with \`--json\`, predictable exit codes.

## Golden rules

- Always pass \`--json --quiet\`. stdout becomes one JSON object (result or error);
  stderr progress is suppressed.
- Never build your own Ad Library scraper when adsly can do it.
- Read full ad data from \`outDir/ads.json\` (or \`outDir/report.md\` after teardown),
  not from stdout. stdout only returns paths and counts.
- Start small: \`--limit 3\` to 10 to validate a keyword/advertiser, then raise it.
- If \`counts.ads\` is 0, check \`warnings\` and the candidate list printed on stderr
  (or rerun with \`--quiet\` off). Retry with \`--pick N\`, \`--page-id <id>\`, or relax
  \`--status\`, \`--country\`, \`--media\`.
- Advertiser names can be ambiguous. \`--pick N\` (1-based) or \`--page-id\` selects one.

## Commands

| Command | Purpose |
| --- | --- |
| \`adsly search "<keyword>" [opts]\` | Keyword search |
| \`adsly advertiser <name\\|pageId\\|url> [opts]\` | Ads from one advertiser |
| \`adsly teardown <brand> [opts]\` | Full brand report + creatives + landing pages |
| \`adsly ad <libraryId> [opts]\` | One ad + details + creatives + landing page |
| \`adsly creative <folder\\|libraryId> [opts]\` | Download media for existing ads |
| \`adsly login\` | Human-only: sign in to Facebook in a browser window |
| \`adsly guide\` | This guide |

### Common filter options (search, advertiser, teardown)

- \`-c, --country <code>\` country code, default \`ID\`; \`ALL\` for all countries
- \`-s, --status <active|inactive|all>\` default \`active\`
- \`-m, --media <all|video|image>\` default \`all\`
- \`-p, --platform <list>\` comma-separated: facebook, instagram, audience_network, messenger, threads, whatsapp
- \`--start-from <YYYY-MM-DD>\`, \`--start-to <YYYY-MM-DD>\`
- \`-l, --limit <n>\` max ads, default 30, \`0\` = all (avoid \`0\` on broad keywords)
- \`-o, --out <dir>\` research folder (default \`./adsly/<slug>\`)
- \`--headed\` show the browser window (debug only)
- \`--json\` machine-readable stdout
- \`--quiet\` suppress progress on stderr

### Command specific

- \`search\`: \`--detail\` (transparency/payer/EU reach), \`--download\` (creatives)
- \`advertiser\`: \`--pick <n>\`, \`--detail\`, \`--download\`
- \`teardown\`: \`--page-id <id>\`, \`--pick <n>\`, \`--no-detail\`, \`--no-creatives\`, \`--no-landing\`, \`--max-landings <n>\` (default 30)
- \`ad\`: \`--country <code>\`, \`--out <dir>\`, \`--no-creatives\`, \`--no-landing\`
- \`creative\`: \`--country <code>\`, \`--out <dir>\` (only used for Library ID targets)

## JSON result on stdout

Success:

\`\`\`json
{
  "ok": true,
  "command": "teardown",
  "outDir": "/abs/path/adsly/brand",
  "files": ["/abs/path/adsly/brand/ads.json", "...report.md"],
  "title": "Teardown: Brand",
  "query": "brand",
  "advertiser": { "pageId": "123", "name": "Brand" },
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

Failure (stdout is still JSON when \`--json\` is passed):

\`\`\`json
{ "ok": false, "error": { "code": "USAGE", "message": "...", "exitCode": 2 } }
\`\`\`

## Exit codes

- \`0\` success
- \`1\` unexpected error (\`ERROR\`)
- \`2\` usage error (\`USAGE\`): bad flag values, invalid --pick range, etc.
- \`3\` login required (\`LOGIN_REQUIRED\`) or login must be run by a human (\`LOGIN_INTERACTIVE_REQUIRED\`)
- \`4\` not found (\`NOT_FOUND\`): unknown ad, advertiser, or missing ads.json

If you get exit code 3, tell the user to run \`adsly login\` in their terminal and wait.
Do not try to log in yourself.

## Output files

- \`outDir/ads.json\`: \`{ meta, ads[] }\`; \`meta.schemaVersion\` is 1, includes filters,
  advertiser, totalResultsText, summary counts.
- \`outDir/ads.md\`: swipe file sorted by longest running.
- \`outDir/ads.csv\`: one row per ad.
- \`outDir/report.md\`: teardown report (teardown only).
- \`outDir/creative/<libraryId>/\`: videos, images, thumbnails.
- \`outDir/landing/\`: screenshots (metadata lives in each ad's \`landingResults\`).

Key fields per ad in \`ads.json\`:
\`libraryId\`, \`pageId\`, \`pageName\`, \`isActive\`, \`startDate\`, \`endDate\`, \`daysRunning\`,
\`platforms\`, \`displayFormat\`, \`mediaType\`, \`body\`, \`title\`, \`caption\`, \`ctaText\`, \`ctaType\`,
\`linkUrl\`, \`linkDomain\`, \`images[]\`, \`videos[]\`, \`cards[]\`, \`versionsCount\`, \`details\`
(EU/BR reach, payer, targeted countries), \`landingResults[]\` (title, text, ctas, prices,
products, pixels, screenshot), \`creativeFiles[]\`, \`raw\` (original Facebook snapshot).

## Examples

\`\`\`bash
adsly search "jasa website" --limit 5 --json --quiet
adsly advertiser skin1004 --pick 2 --detail --json --quiet
adsly teardown 106338831229463 --limit 10 --no-creatives --json --quiet
adsly ad 2307890703105576 --json --quiet
adsly creative ./adsly/skin1004-indonesia --json --quiet
\`\`\`

Typical agent pattern:

\`\`\`bash
result=$(adsly teardown "brand" --limit 10 --json --quiet)
out=$(printf '%s' "$result" | jq -r '.outDir')
jq '.ads[] | {libraryId, pageName, daysRunning, body: (.body | .[0:80])}' "$out/ads.json"
\`\`\`
`;
