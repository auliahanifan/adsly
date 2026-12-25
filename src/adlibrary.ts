import type { Page, Response } from 'playwright';
import { loginRequiredError, notFoundError, usageError } from './errors.js';
import {
  extractDetails,
  extractSearchConnection,
  extractTypeaheadPages,
  friendlyName,
  isGraphqlResponse,
  normalizeAd,
  normalizeDetails,
  normalizeSuggestion,
  requestVars,
} from './gql.js';
import type { AdDetails, AdRecord, Filters, PageSuggestion } from './types.js';
import { log, tsToDate } from './util.js';

export const PLATFORM_ALIASES: Record<string, string> = {
  facebook: 'facebook',
  fb: 'facebook',
  instagram: 'instagram',
  ig: 'instagram',
  audience_network: 'audience_network',
  audience: 'audience_network',
  messenger: 'messenger',
  threads: 'threads',
  whatsapp: 'whatsapp',
};

export function normalizePlatforms(input: string[]): string[] {
  return [...new Set(input.map((p) => PLATFORM_ALIASES[p] || p).filter(Boolean))];
}

export function buildSearchUrl(opts: { keyword?: string | null; pageId?: string | null; filters: Filters }): string {
  const { keyword, pageId, filters } = opts;
  const parts: string[] = [];
  const add = (k: string, v: string): void => {
    parts.push(`${k}=${encodeURIComponent(v)}`);
  };
  add('active_status', filters.status);
  add('ad_type', 'all');
  add('country', filters.country || 'ID');
  if (pageId) {
    add('view_all_page_id', pageId);
    add('search_type', 'page');
  } else {
    if (keyword) add('q', keyword);
    add('search_type', 'keyword_unordered');
  }
  add('media_type', filters.media || 'all');
  filters.platforms.forEach((p, i) => {
    parts.push(`publisher_platforms[${i}]=${encodeURIComponent(p)}`);
  });
  if (filters.startFrom) add('start_date[min]', filters.startFrom);
  if (filters.startTo) add('start_date[max]', filters.startTo);
  return `https://www.facebook.com/ads/library/?${parts.join('&')}`;
}

export interface CollectResult {
  ads: AdRecord[];
  totalResultsText: string | null;
  notices: string[];
  finalUrl: string;
}

// Logged-in sessions render Ad Library in the account's language.
const EMPTY_RESULT_TEXT = /No ads match your search criteria|Tidak ada iklan yang sesuai dengan kriteria pencarian/i;

// A logged-out Ad Library always shows "Log in" in its header, so page wording
// says nothing. A real wall redirects to /login or shows a password field.
async function isLoginWall(page: Page): Promise<boolean> {
  if (/^\/(login|checkpoint)(\.php)?(\/|$)/.test(new URL(page.url()).pathname)) return true;
  const passwordFields = await page
    .locator('input[type="password"]')
    .count()
    .catch(() => 0);
  return passwordFields > 0;
}

export async function collectSearch(
  page: Page,
  url: string,
  opts: { limit: number; nowMs?: number; onProgress?: (count: number) => void }
): Promise<CollectResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const limit = opts.limit > 0 ? opts.limit : Number.MAX_SAFE_INTEGER;
  const ssrMap = new Map<string, AdRecord>();
  const gqlMap = new Map<string, AdRecord>();
  let ssrCount: number | null = null;
  let noMore = false;
  let emptyConfirmed = false;

  const orderedAds = (): AdRecord[] => {
    const out = [...ssrMap.values()];
    for (const ad of gqlMap.values()) if (!ssrMap.has(ad.libraryId)) out.push(ad);
    return out;
  };

  const onResponse = async (res: Response): Promise<void> => {
    try {
      if (!isGraphqlResponse(res.url())) return;
      if (friendlyName(res.request().postData()) !== 'AdLibrarySearchPaginationQuery') return;
      const json = await res.json();
      const conn = extractSearchConnection(json);
      if (!conn) return;
      for (const raw of conn.ads) {
        const ad = normalizeAd(raw, nowMs);
        if (ad.libraryId && !gqlMap.has(ad.libraryId)) gqlMap.set(ad.libraryId, ad);
      }
      if (conn.hasNextPage === false) noMore = true;
      opts.onProgress?.(orderedAds().length);
    } catch {
      // Response body can disappear if the page navigates; ignore.
    }
  };

  // Page 1 is embedded in streamed SSR JSON blobs and never goes through the
  // pagination GraphQL query, so read it straight from the JSON scripts.
  const readSsr = async (): Promise<{ ads: any[]; count: number | null; empty: boolean }> =>
    page
      .evaluate(() => {
        const out: any[] = [];
        let count: number | null = null;
        let empty = false;
        const visited = new Set<unknown>();
        const walk = (o: any): void => {
          if (!o || typeof o !== 'object' || visited.has(o)) return;
          visited.add(o);
          const conn = o.search_results_connection;
          if (conn && Array.isArray(conn.edges)) {
            if (typeof conn.count === 'number') count = conn.count;
            // `count` can be non-zero on an empty result, so go by the edges.
            if (conn.edges.length === 0 && conn.page_info?.has_next_page === false) empty = true;
            for (const edge of conn.edges) {
              for (const ad of edge?.node?.collated_results || []) out.push(ad);
            }
            return;
          }
          for (const k of Object.keys(o)) walk(o[k]);
        };
        for (const s of Array.from(document.querySelectorAll('script[type="application/json"]'))) {
          try {
            walk(JSON.parse(s.textContent || ''));
          } catch {
            // ignore non-JSON or partially streamed blobs
          }
        }
        return { ads: out, count, empty };
      })
      .catch(() => ({ ads: [] as any[], count: null as number | null, empty: false }));

  page.on('response', onResponse);
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });

    const waitStart = Date.now();
    let nudges = 0;
    while (orderedAds().length === 0 && !noMore && Date.now() - waitStart < 20000) {
      const ssr = await readSsr();
      if (ssr.ads.length > 0) {
        for (const raw of ssr.ads) {
          const ad = normalizeAd(raw, nowMs);
          if (ad.libraryId && !ssrMap.has(ad.libraryId)) ssrMap.set(ad.libraryId, ad);
        }
        if (ssr.count != null) ssrCount = ssr.count;
        opts.onProgress?.(orderedAds().length);
        break;
      }
      if (ssr.empty) {
        emptyConfirmed = true;
        noMore = true;
        break;
      }
      await page.waitForTimeout(350);
      // Some variants only hydrate after a scroll event; nudge if still idle.
      if (Date.now() - waitStart > 1500 + nudges * 700 && nudges < 25) {
        nudges++;
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
        await page.mouse.wheel(0, 500).catch(() => {});
      }
    }
    if (orderedAds().length === 0 && !emptyConfirmed) {
      const body = await page.evaluate(() => document.body.innerText).catch(() => '');
      if (EMPTY_RESULT_TEXT.test(body)) {
        emptyConfirmed = true;
        noMore = true;
      } else if (await isLoginWall(page)) {
        throw loginRequiredError('Ad Library is asking for a login. Ask the human to run `adsly login`, then try again.');
      } else {
        log('  No results captured yet, trying to scroll...');
      }
    }

    let stagnant = 0;
    while (orderedAds().length < limit && !noMore && stagnant < 8) {
      const before = orderedAds().length;
      await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight)).catch(() => {});
      await page.waitForTimeout(1500);
      if (orderedAds().length === before) {
        await page.mouse.wheel(0, 2600).catch(() => {});
        await page.waitForTimeout(1500);
        if (orderedAds().length === before) stagnant++;
      } else {
        stagnant = 0;
      }
      opts.onProgress?.(orderedAds().length);
    }
  } finally {
    page.off('response', onResponse);
  }

  const info = await page
    .evaluate(() => {
      const text = document.body.innerText;
      const total = text.match(/[>~]?\s?[\d.,]+\+?\s+results/i);
      const notices: string[] = [];
      for (const line of text.split('\n')) {
        const l = line.trim();
        if (/unable to display every ad/i.test(l) || /only shows ads/i.test(l)) notices.push(l);
      }
      return { total: total ? total[0].replace(/\s+/g, ' ').trim() : null, notices: [...new Set(notices)].slice(0, 5) };
    })
    .catch(() => ({ total: null, notices: [] as string[] }));

  const ads = orderedAds().slice(0, opts.limit > 0 ? opts.limit : undefined);
  if (ads.length === 0 && !emptyConfirmed) {
    info.notices.push(
      'No ads were captured, but Ad Library did not confirm an empty result (the page may not have loaded). Retry before treating this as no ads.'
    );
  }
  const totalResultsText = info.total ?? (ssrCount != null ? `~${ssrCount.toLocaleString('en-US')} results` : null);
  return {
    ads,
    totalResultsText,
    notices: info.notices,
    finalUrl: page.url(),
  };
}

export async function resolveAdvertiser(
  page: Page,
  name: string,
  country: string,
  pick?: number
): Promise<{ chosen: PageSuggestion; candidates: PageSuggestion[] }> {
  const captured: { query: string; pages: PageSuggestion[] }[] = [];

  const onResponse = async (res: Response): Promise<void> => {
    try {
      if (!isGraphqlResponse(res.url())) return;
      if (friendlyName(res.request().postData()) !== 'useAdLibraryTypeaheadSuggestionDataSourceQuery') return;
      const vars = requestVars(res.request().postData());
      const json = await res.json();
      const pages = extractTypeaheadPages(json).map(normalizeSuggestion);
      captured.push({ query: String(vars?.queryString ?? ''), pages });
    } catch {
      // ignore
    }
  };

  page.on('response', onResponse);
  try {
    // The bare Ad Library URL does not always render the search box; a
    // keyword query URL does, which is what we need for the typeahead.
    const base = `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=${encodeURIComponent(
      country
    )}&q=test&search_type=keyword_unordered&media_type=all`;
    await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const input = page.locator('input[type="search"]').first();
    await input.waitFor({ state: 'visible', timeout: 20000 });
    await input.click();
    await input.fill('');
    await input.pressSequentially(name, { delay: 35 });

    const target = name.trim().toLowerCase();
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      if (captured.some((c) => c.query.trim().toLowerCase() === target)) break;
      await page.waitForTimeout(200);
    }
    await page.waitForTimeout(400);
  } finally {
    page.off('response', onResponse);
  }

  const target = name.trim().toLowerCase();
  const exactEntry = [...captured].reverse().find((c) => c.query.trim().toLowerCase() === target);
  const latest = captured[captured.length - 1];
  let candidates = (exactEntry ?? latest)?.pages ?? [];

  // Preserve Facebook's ordering but put exact name matches first when no explicit pick.
  const order = new Map(candidates.map((c, i) => [c.pageId, i]));
  if (!pick) {
    const score = (p: PageSuggestion): number => {
      const n = p.name.trim().toLowerCase();
      if (n === target) return 3;
      if (n.startsWith(target)) return 2;
      if (n.includes(target)) return 1;
      return 0;
    };
    candidates = [...candidates].sort((a, b) => score(b) - score(a) || (order.get(a.pageId) ?? 0) - (order.get(b.pageId) ?? 0));
  }

  if (candidates.length === 0) {
    throw notFoundError(`Could not find an advertiser matching "${name}". Try a page ID or Ad Library URL instead.`);
  }
  if (pick) {
    if (pick < 1 || pick > candidates.length) {
      throw usageError(`--pick ${pick} is out of range. Found ${candidates.length} advertiser candidates.`);
    }
    return { chosen: candidates[pick - 1], candidates };
  }
  return { chosen: candidates[0], candidates };
}

function isDetailResponse(res: Response): boolean {
  if (!isGraphqlResponse(res.url())) return false;
  return friendlyName(res.request().postData()) === 'AdLibraryAdDetailsQuery';
}

async function closeDetailsModal(page: Page): Promise<void> {
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(250);
  const stillOpen = await page
    .getByText('Ad details', { exact: true })
    .first()
    .isVisible()
    .catch(() => false);
  if (stillOpen) {
    await page
      .getByRole('button', { name: 'Close', exact: true })
      .last()
      .click({ timeout: 1500 })
      .catch(() => {});
    await page.waitForTimeout(250);
  }
}

/**
 * Clicks every "See ad details" card button on the current listing page and
 * captures the structured AdLibraryAdDetailsQuery responses.
 */
export async function enrichDetails(
  page: Page,
  opts: { onProgress?: (done: number, total: number) => void; max?: number; expected?: number } = {}
): Promise<Map<string, AdDetails>> {
  const details = new Map<string, AdDetails>();
  const buttons = page.getByRole('button', { name: 'See ad details' });
  // SSR data can arrive before React has rendered the listing cards; wait for
  // the "See ad details" buttons (up to the expected number) before clicking.
  const want = Math.max(1, opts.expected ? Math.min(opts.expected, opts.max ?? opts.expected) : 1);
  const deadline = Date.now() + 15000;
  let count = await buttons.count();
  while (count < want && Date.now() < deadline) {
    await page.waitForTimeout(400);
    count = await buttons.count();
  }
  const total = Math.min(count, opts.max ?? Number.MAX_SAFE_INTEGER);

  for (let i = 0; i < total; i++) {
    // Register the response waiter before clicking so a fast response is never missed.
    const respP = page.waitForResponse(isDetailResponse, { timeout: 8000 }).catch(() => null);
    const clicked = await buttons
      .nth(i)
      .click({ timeout: 5000 })
      .then(() => true)
      .catch(() => false);
    if (!clicked) {
      await respP;
      continue;
    }

    const res = await respP;
    if (res) {
      try {
        const json = await res.json();
        const vars = requestVars(res.request().postData());
        const det = extractDetails(json);
        const id = String(vars?.adArchiveID ?? '');
        if (id && det) details.set(id, normalizeDetails(det));
      } catch {
        // ignore malformed response
      }
    }
    await closeDetailsModal(page);
    opts.onProgress?.(i + 1, total);
  }
  return details;
}

export async function collectSingleAd(
  page: Page,
  libraryId: string,
  country: string,
  nowMs: number
): Promise<{ ad: AdRecord; details: AdDetails | null; finalUrl: string }> {
  const url = `https://www.facebook.com/ads/library/?id=${encodeURIComponent(libraryId)}&country=${encodeURIComponent(country)}`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
  // The deep-link ad lives in its own modal; wait until it is rendered so the
  // "See ad details" button we click belongs to this ad, not a listing card.
  await page
    .getByText(/is from a URL link/i)
    .first()
    .waitFor({ timeout: 10000 })
    .catch(() => {});
  await page.waitForTimeout(800);

  const extractFromSsr = async (): Promise<any | null> =>
    page
      .evaluate((id: string) => {
        const found: any[] = [];
        const visited = new Set<unknown>();
        const walk = (o: any): void => {
          if (!o || typeof o !== 'object' || visited.has(o)) return;
          visited.add(o);
          if (o.ad_archive_id && o.snapshot) found.push(o);
          for (const k of Object.keys(o)) walk(o[k]);
        };
        for (const s of Array.from(document.querySelectorAll('script[type="application/json"]'))) {
          try {
            walk(JSON.parse(s.textContent || ''));
          } catch {
            // ignore
          }
        }
        return found.find((a) => String(a.ad_archive_id) === id) || null;
      }, libraryId)
      .catch(() => null);

  let rawAd = await extractFromSsr();
  if (!rawAd) {
    await page.waitForTimeout(2500);
    rawAd = await extractFromSsr();
  }
  if (!rawAd) {
    throw notFoundError(`Ad ${libraryId} was not found (it may be removed or unavailable in country ${country}).`);
  }

  let details: AdDetails | null = null;
  const buttons = page.getByRole('button', { name: 'See ad details' });
  const btnCount = await buttons.count().catch(() => 0);
  if (btnCount > 0) {
    const respP = page.waitForResponse(isDetailResponse, { timeout: 8000 }).catch(() => null);
    await buttons
      .nth(btnCount - 1)
      .click({ timeout: 5000 })
      .catch(() => {});
    const res = await respP;
    if (res) {
      try {
        const json = await res.json();
        const vars = requestVars(res.request().postData());
        const det = extractDetails(json);
        if (det && String(vars?.adArchiveID ?? '') === String(libraryId)) details = normalizeDetails(det);
      } catch {
        // ignore
      }
    }
    await closeDetailsModal(page);
  }

  return { ad: normalizeAd(rawAd, nowMs), details, finalUrl: page.url() };
}

export function advertiserSummaryLine(a: PageSuggestion): string {
  const bits: string[] = [a.name, `page ${a.pageId}`];
  if (a.category) bits.push(a.category);
  if (a.likes != null) bits.push(`${a.likes.toLocaleString('en-US')} likes`);
  return bits.join(' · ');
}

export function datesInfo(ad: AdRecord): string {
  const start = ad.startDate ?? '?';
  const end = ad.isActive ? 'active' : ad.endDate ?? tsToDate(ad.endTimestamp) ?? '?';
  return `${start} → ${end} (${ad.daysRunning ?? '?'} days)`;
}
