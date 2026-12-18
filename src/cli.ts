#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Command } from 'commander';
import type { Page } from 'playwright';
import {
  buildSearchUrl,
  collectSearch,
  collectSingleAd,
  enrichDetails,
  normalizePlatforms,
  resolveAdvertiser,
} from './adlibrary.js';
import { getPage, isLoggedIn, launchPersistent } from './browser.js';
import { DEFAULT_COUNTRY, DEFAULT_LIMIT, VERSION, profileDir } from './config.js';
import { attachMediaResult, downloadAdMedia } from './creative.js';
import { scrapeAdLandings } from './landing.js';
import { resolveOutDir, readResearch, writeResearchOutput } from './output.js';
import { computeSummary } from './report.js';
import type { AdDetails, AdRecord, Filters, PageSuggestion, SearchMeta } from './types.js';
import { log, parseList, slugify } from './util.js';

const ALLOWED_PLATFORMS = new Set(['facebook', 'instagram', 'audience_network', 'messenger', 'threads', 'whatsapp']);

function fail(message: string): never {
  throw new Error(message);
}

function parseFilters(opts: any): Filters {
  const status = String(opts.status ?? 'active').toLowerCase();
  if (!['active', 'inactive', 'all'].includes(status)) fail('--status must be active, inactive, or all');
  const media = String(opts.media ?? 'all').toLowerCase();
  if (!['all', 'video', 'image'].includes(media)) fail('--media must be all, video, or image');

  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  if (opts.startFrom && !dateRe.test(opts.startFrom)) fail('--start-from must be YYYY-MM-DD');
  if (opts.startTo && !dateRe.test(opts.startTo)) fail('--start-to must be YYYY-MM-DD');
  if (opts.startFrom && opts.startTo && opts.startFrom > opts.startTo) fail('--start-from must be before --start-to');

  const platforms = normalizePlatforms(parseList(opts.platform));
  for (const p of platforms) {
    if (!ALLOWED_PLATFORMS.has(p)) {
      fail(`Unknown platform "${p}". Use: facebook, instagram, audience_network, messenger, threads`);
    }
  }

  let country = String(opts.country ?? DEFAULT_COUNTRY).trim().toUpperCase();
  if (!country) country = DEFAULT_COUNTRY;
  if (country !== 'ALL' && !/^[A-Z]{2}$/.test(country)) fail('--country must be a 2-letter code (e.g. ID, US) or ALL');

  return {
    country,
    status: status as Filters['status'],
    media: media as Filters['media'],
    platforms,
    startFrom: opts.startFrom || null,
    startTo: opts.startTo || null,
  };
}

function parseLimit(raw: string | number | undefined): number {
  const n = Number(raw ?? DEFAULT_LIMIT);
  if (!Number.isFinite(n) || n < 0) fail('--limit must be a number >= 0 (0 = all)');
  return Math.floor(n);
}

function parsePick(raw: string | number | undefined): number | undefined {
  if (raw == null || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) fail('--pick must be a positive integer');
  return n;
}

function filterLine(f: Filters): string {
  const bits = [`country ${f.country}`, `status ${f.status}`, `media ${f.media}`, `platforms ${f.platforms.length ? f.platforms.join(',') : 'all'}`];
  if (f.startFrom) bits.push(`from ${f.startFrom}`);
  if (f.startTo) bits.push(`to ${f.startTo}`);
  return bits.join(' · ');
}

function summarizeMeta(meta: SearchMeta, ads: AdRecord[]): string {
  const s = computeSummary(ads);
  const bits = [`${s.totalAds} ads`, `${s.activeAds} active`, `${s.inactiveAds} inactive`];
  if (s.longestRunningDays != null) bits.push(`longest ${s.longestRunningDays} days`);
  if (meta.totalResultsText) bits.push(`${meta.totalResultsText} reported`);
  return bits.join(' · ');
}

function printSaved(dir: string, files: string[], summaryLine: string, footer?: string): void {
  console.log(`\n✓ Saved to ${dir}`);
  console.log(`  ${summaryLine}`);
  console.log(`  Files: ${files.join(', ')}`);
  if (footer) console.log(`  ${footer}`);
}

function applyDetails(ads: AdRecord[], map: Map<string, AdDetails>): void {
  for (const ad of ads) {
    const d = map.get(ad.libraryId);
    if (d) ad.details = d;
  }
}

function enrichAdvertiserFromAds(adv: PageSuggestion, ads: AdRecord[]): PageSuggestion {
  const first = ads[0];
  if (!first) return adv;
  const detPage = ads.find((a) => a.details?.pageInfo)?.details?.pageInfo || null;
  const genericName = !adv.name || adv.name === adv.pageId || /^\d+$/.test(adv.name);
  return {
    ...adv,
    name: genericName ? first.pageName : adv.name,
    category: adv.category || detPage?.page_category || first.pageCategories[0] || null,
    likes: adv.likes ?? detPage?.likes ?? first.pageLikeCount ?? null,
    igUsername: adv.igUsername || detPage?.ig_username || null,
    igFollowers: adv.igFollowers ?? detPage?.ig_followers ?? null,
    verification: adv.verification || detPage?.page_verification || null,
    image: adv.image || null,
  };
}

function logCandidates(chosen: PageSuggestion, candidates: PageSuggestion[]): void {
  log(`  Advertiser: ${chosen.name} (page ${chosen.pageId})${chosen.category ? ` · ${chosen.category}` : ''}${chosen.likes != null ? ` · ${chosen.likes.toLocaleString('en-US')} likes` : ''}`);
  if (candidates.length > 1) {
    log('  Other matches (use --pick N or --page-id <id> to choose):');
    candidates.slice(0, 6).forEach((c, i) => {
      if (c.pageId === chosen.pageId) return;
      log(`    ${i + 1}. ${c.name} · page ${c.pageId}${c.likes != null ? ` · ${c.likes.toLocaleString('en-US')} likes` : ''}`);
    });
  }
}

type PageTarget =
  | { kind: 'id'; pageId: string; label: string }
  | { kind: 'name'; name: string };

function parseTarget(raw: string): PageTarget {
  const t = raw.trim();
  if (/^\d+$/.test(t)) return { kind: 'id', pageId: t, label: t };
  if (/^https?:\/\//i.test(t) || /facebook\.com/i.test(t)) {
    try {
      const u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`);
      const id = u.searchParams.get('view_all_page_id');
      if (id && /^\d+$/.test(id)) return { kind: 'id', pageId: id, label: t };
      const segs = u.pathname.split('/').filter(Boolean);
      const last = segs[segs.length - 1] || '';
      if (/^\d+$/.test(last) && /\/ads\/library/i.test(u.pathname)) return { kind: 'id', pageId: last, label: t };
      const slug = last.replace(/[-_]+/g, ' ').trim();
      if (slug) return { kind: 'name', name: slug };
    } catch {
      // fall through to name
    }
  }
  return { kind: 'name', name: t };
}

async function resolveTarget(
  page: Page,
  raw: string,
  country: string,
  pick?: number
): Promise<{ chosen: PageSuggestion; candidates: PageSuggestion[] }> {
  const target = parseTarget(raw);
  if (target.kind === 'id') {
    const placeholder: PageSuggestion = {
      pageId: target.pageId,
      name: target.label === target.pageId ? target.pageId : target.label,
      category: null,
      likes: null,
      igUsername: null,
      igFollowers: null,
      verification: null,
      image: null,
    };
    return { chosen: placeholder, candidates: [placeholder] };
  }
  return resolveAdvertiser(page, target.name, country, pick);
}

async function downloadCreativesForAds(
  ctx: import('playwright').BrowserContext,
  ads: AdRecord[],
  outDir: string,
  opts: { onProgress?: (done: number, total: number) => void } = {}
): Promise<{ files: number; errors: number }> {
  let files = 0;
  let errors = 0;
  for (let i = 0; i < ads.length; i++) {
    const ad = ads[i];
    const res = await downloadAdMedia(ctx, ad, outDir);
    attachMediaResult(ad, res);
    files += res.files.length;
    if (res.errors.length > 0) {
      errors += res.errors.length;
      log(`  ! ${ad.libraryId}: ${res.errors[0]}`);
    }
    opts.onProgress?.(i + 1, ads.length);
  }
  return { files, errors };
}

function makeMeta(partial: Partial<SearchMeta> & Pick<SearchMeta, 'title' | 'command' | 'filters'>): SearchMeta {
  return {
    title: partial.title,
    command: partial.command,
    query: partial.query ?? null,
    filters: partial.filters,
    createdAt: new Date().toISOString(),
    sourceUrls: partial.sourceUrls ?? [],
    totalResultsText: partial.totalResultsText ?? null,
    notices: partial.notices ?? [],
    advertiser: partial.advertiser ?? null,
    advertiserCandidates: partial.advertiserCandidates,
    adsCount: partial.adsCount ?? 0,
  };
}

function waitForEnter(prompt: string): Promise<void> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      rl.close();
      resolve();
    };
    rl.question(prompt, finish);
    rl.on('close', finish);
  });
}

async function cmdLogin(): Promise<void> {
  const ctx = await launchPersistent({ headed: true });
  try {
    const page = await getPage(ctx);
    await page
      .goto(`https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=${DEFAULT_COUNTRY}&media_type=all`, {
        waitUntil: 'domcontentloaded',
        timeout: 60000,
      })
      .catch(() => {});
    log('A Chromium window is open.');
    const already = await isLoggedIn(ctx);
    log(already ? '✓ Facebook session found in this profile.' : 'No Facebook session yet. Log in inside the window if Ad Library asks you to.');
    await waitForEnter('When you are done, press Enter here to save the session and close the browser... ');
    const loggedIn = await isLoggedIn(ctx);
    if (loggedIn) {
      console.log(`✓ Session saved in ${profileDir()}`);
    } else {
      console.log(`! No Facebook login cookie found. Profile is saved at ${profileDir()}; run \`adsly login\` again if you need to sign in.`);
    }
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function cmdSearch(keyword: string, opts: any): Promise<void> {
  const filters = parseFilters(opts);
  const limit = parseLimit(opts.limit);
  const nowMs = Date.now();
  const ctx = await launchPersistent({ headed: Boolean(opts.headed) });
  try {
    const page = await getPage(ctx);
    const url = buildSearchUrl({ keyword, filters });
    log(`Searching Ad Library: "${keyword}" · ${filterLine(filters)} · limit ${limit || 'all'}`);

    let lastLogged = 0;
    const res = await collectSearch(page, url, {
      limit,
      nowMs,
      onProgress: (n) => {
        if (n >= lastLogged + 10) {
          lastLogged = n;
          log(`  collected ${n} ads...`);
        }
      },
    });
    log(`  ${res.ads.length} ads collected${res.totalResultsText ? ` (${res.totalResultsText})` : ''}`);

    if (opts.detail && res.ads.length > 0) {
      log('Fetching ad details (transparency, payer, reach)...');
      const map = await enrichDetails(page, {
        max: res.ads.length,
        expected: res.ads.length,
        onProgress: (d, t) => {
          if (d % 5 === 0 || d === t) log(`  details ${d}/${t}`);
        },
      });
      applyDetails(res.ads, map);
      log(`  got details for ${map.size} ads`);
    }

    await page.close().catch(() => {});
    const outDir = resolveOutDir(opts.out, `search-${slugify(keyword)}`);

    if (opts.download && res.ads.length > 0) {
      log('Downloading creatives...');
      const r = await downloadCreativesForAds(ctx, res.ads, outDir, {
        onProgress: (d, t) => {
          if (d % 5 === 0 || d === t) log(`  creatives ${d}/${t} ads`);
        },
      });
      log(`  ${r.files} files downloaded${r.errors ? ` (${r.errors} errors)` : ''}`);
    }

    const meta = makeMeta({
      title: `Search: "${keyword}"`,
      command: 'search',
      query: keyword,
      filters,
      createdAt: new Date(nowMs).toISOString(),
      sourceUrls: [res.finalUrl],
      totalResultsText: res.totalResultsText,
      notices: res.notices,
    });
    const out = writeResearchOutput(outDir, meta, res.ads);
    printSaved(out.dir, out.files, summarizeMeta(meta, res.ads));
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function cmdAdvertiser(target: string, opts: any): Promise<void> {
  const filters = parseFilters(opts);
  const limit = parseLimit(opts.limit);
  const pick = parsePick(opts.pick);
  const nowMs = Date.now();
  const ctx = await launchPersistent({ headed: Boolean(opts.headed) });
  try {
    const page = await getPage(ctx);
    const resolved = await resolveTarget(page, target, filters.country, pick);
    let advertiser = resolved.chosen;
    if (resolved.candidates.length > 1 || resolved.chosen.pageId) logCandidates(advertiser, resolved.candidates);

    const url = buildSearchUrl({ pageId: advertiser.pageId, filters });
    log(`Fetching advertiser ads: page ${advertiser.pageId} · ${filterLine(filters)} · limit ${limit || 'all'}`);
    let lastLogged = 0;
    const res = await collectSearch(page, url, {
      limit,
      nowMs,
      onProgress: (n) => {
        if (n >= lastLogged + 10) {
          lastLogged = n;
          log(`  collected ${n} ads...`);
        }
      },
    });
    log(`  ${res.ads.length} ads collected${res.totalResultsText ? ` (${res.totalResultsText})` : ''}`);

    if (opts.detail && res.ads.length > 0) {
      log('Fetching ad details...');
      const map = await enrichDetails(page, {
        max: res.ads.length,
        expected: res.ads.length,
        onProgress: (d, t) => {
          if (d % 5 === 0 || d === t) log(`  details ${d}/${t}`);
        },
      });
      applyDetails(res.ads, map);
    }
    advertiser = enrichAdvertiserFromAds(advertiser, res.ads);
    await page.close().catch(() => {});

    const outDir = resolveOutDir(opts.out, `advertiser-${slugify(advertiser.name)}`);
    if (opts.download && res.ads.length > 0) {
      log('Downloading creatives...');
      const r = await downloadCreativesForAds(ctx, res.ads, outDir, {
        onProgress: (d, t) => {
          if (d % 5 === 0 || d === t) log(`  creatives ${d}/${t} ads`);
        },
      });
      log(`  ${r.files} files downloaded${r.errors ? ` (${r.errors} errors)` : ''}`);
    }

    const meta = makeMeta({
      title: `Advertiser: ${advertiser.name}`,
      command: 'advertiser',
      query: target,
      filters,
      createdAt: new Date(nowMs).toISOString(),
      sourceUrls: [res.finalUrl],
      totalResultsText: res.totalResultsText,
      notices: res.notices,
      advertiser,
      advertiserCandidates: resolved.candidates.slice(0, 8),
    });
    const out = writeResearchOutput(outDir, meta, res.ads);
    printSaved(out.dir, out.files, summarizeMeta(meta, res.ads));
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function cmdAd(libraryId: string, opts: any): Promise<void> {
  if (!/^\d+$/.test(libraryId)) fail('libraryId must be numeric (e.g. 2307890703105576)');
  const country = String(opts.country ?? DEFAULT_COUNTRY).trim().toUpperCase();
  const nowMs = Date.now();
  const ctx = await launchPersistent({ headed: Boolean(opts.headed) });
  try {
    const page = await getPage(ctx);
    log(`Fetching ad ${libraryId} (country ${country})...`);
    let result;
    try {
      result = await collectSingleAd(page, libraryId, country, nowMs);
    } finally {
      await page.close().catch(() => {});
    }
    const ad = result.ad;
    if (result.details) ad.details = result.details;
    log(`  ${ad.pageName} · started ${ad.startDate ?? '?'} · ${ad.daysRunning ?? '?'} days · ${ad.mediaType}`);

    const outDir = resolveOutDir(opts.out, `ad-${libraryId}`);
    if (opts.creatives !== false) {
      log('Downloading creatives...');
      const r = await downloadAdMedia(ctx, ad, outDir);
      attachMediaResult(ad, r);
      log(`  ${r.files.length} files downloaded${r.errors.length ? ` (${r.errors.length} errors)` : ''}`);
    }
    if (opts.landing !== false) {
      log('Scraping landing page...');
      const r = await scrapeAdLandings(ctx, [ad], outDir, { max: 10, concurrency: 2, onProgress: (d, t, url, ok) => log(`  landing ${d}/${t} ${ok ? 'ok' : 'failed'} — ${url}`) });
      log(`  ${r.ok}/${r.attempted} landing pages scraped`);
    }

    const meta = makeMeta({
      title: `Ad ${libraryId} — ${ad.pageName}`,
      command: 'ad',
      query: libraryId,
      filters: { country, status: 'all', media: 'all', platforms: [] },
      createdAt: new Date(nowMs).toISOString(),
      sourceUrls: [result.finalUrl],
    });
    meta.advertiser = advertiserSuggestionFromAd(ad);
    const out = writeResearchOutput(outDir, meta, [ad]);
    printSaved(out.dir, out.files, summarizeMeta(meta, [ad]));
  } finally {
    await ctx.close().catch(() => {});
  }
}

function advertiserSuggestionFromAd(ad: AdRecord): PageSuggestion {
  const detPage = ad.details?.pageInfo || null;
  return {
    pageId: ad.pageId,
    name: ad.pageName,
    category: detPage?.page_category || ad.pageCategories[0] || null,
    likes: detPage?.likes ?? ad.pageLikeCount ?? null,
    igUsername: detPage?.ig_username ?? null,
    igFollowers: detPage?.ig_followers ?? null,
    verification: detPage?.page_verification ?? null,
    image: null,
  };
}

async function cmdTeardown(brand: string, opts: any): Promise<void> {
  const filters = parseFilters(opts);
  const limit = parseLimit(opts.limit);
  const pick = parsePick(opts.pick);
  const maxLandings = Number(opts.maxLandings ?? 30);
  if (!Number.isFinite(maxLandings) || maxLandings < 1) fail('--max-landings must be >= 1');
  const nowMs = Date.now();
  const ctx = await launchPersistent({ headed: Boolean(opts.headed) });
  try {
    const page = await getPage(ctx);
    let resolved: { chosen: PageSuggestion; candidates: PageSuggestion[] };
    if (opts.pageId) {
      if (!/^\d+$/.test(String(opts.pageId))) fail('--page-id must be numeric');
      const placeholder: PageSuggestion = {
        pageId: String(opts.pageId),
        name: brand,
        category: null,
        likes: null,
        igUsername: null,
        igFollowers: null,
        verification: null,
        image: null,
      };
      resolved = { chosen: placeholder, candidates: [placeholder] };
    } else {
      resolved = await resolveTarget(page, brand, filters.country, pick);
    }
    let advertiser = resolved.chosen;
    if (advertiser.pageId) logCandidates(advertiser, resolved.candidates);

    const url = buildSearchUrl({ pageId: advertiser.pageId, filters });
    log(`Teardown: ${advertiser.name} · ${filterLine(filters)} · limit ${limit || 'all'}`);
    let lastLogged = 0;
    const res = await collectSearch(page, url, {
      limit,
      nowMs,
      onProgress: (n) => {
        if (n >= lastLogged + 10) {
          lastLogged = n;
          log(`  collected ${n} ads...`);
        }
      },
    });
    log(`  ${res.ads.length} ads collected${res.totalResultsText ? ` (${res.totalResultsText})` : ''}`);
    if (res.ads.length === 0) {
      log('  0 ads for this advertiser with the current filters.');
      if (resolved.candidates.length > 1 && !opts.pageId) {
        log('  Try another match with --pick N or --page-id <id>, or relax --status / --country / --media.');
      } else {
        log('  Try relaxing --status / --country / --media / --start-from.');
      }
    }

    if (opts.detail !== false && res.ads.length > 0) {
      log('Fetching ad details (transparency, payer, reach)...');
      const map = await enrichDetails(page, {
        max: res.ads.length,
        expected: res.ads.length,
        onProgress: (d, t) => {
          if (d % 5 === 0 || d === t) log(`  details ${d}/${t}`);
        },
      });
      applyDetails(res.ads, map);
      log(`  got details for ${map.size} ads`);
    }
    advertiser = enrichAdvertiserFromAds(advertiser, res.ads);
    await page.close().catch(() => {});

    const outDir = resolveOutDir(opts.out, slugify(advertiser.name || brand));

    if (opts.creatives !== false && res.ads.length > 0) {
      log('Downloading creatives (videos, images, thumbnails)...');
      const r = await downloadCreativesForAds(ctx, res.ads, outDir, {
        onProgress: (d, t) => {
          if (d % 5 === 0 || d === t) log(`  creatives ${d}/${t} ads`);
        },
      });
      log(`  ${r.files} files downloaded${r.errors ? ` (${r.errors} errors)` : ''}`);
    }

    if (opts.landing !== false && res.ads.length > 0) {
      log('Scraping landing pages...');
      const r = await scrapeAdLandings(ctx, res.ads, outDir, {
        max: maxLandings,
        concurrency: 3,
        onProgress: (d, t, u, ok) => log(`  landing ${d}/${t} ${ok ? 'ok' : 'failed'} — ${u}`),
      });
      log(`  ${r.ok}/${r.attempted} landing pages scraped`);
    }

    const meta = makeMeta({
      title: `Teardown: ${advertiser.name}`,
      command: 'teardown',
      query: brand,
      filters,
      createdAt: new Date(nowMs).toISOString(),
      sourceUrls: [res.finalUrl],
      totalResultsText: res.totalResultsText,
      notices: res.notices,
      advertiser,
      advertiserCandidates: resolved.candidates.slice(0, 8),
    });
    const out = writeResearchOutput(outDir, meta, res.ads, { teardown: true });
    const s = computeSummary(res.ads);
    const footer = `Report: ${path.join(out.dir, 'report.md')} · ${s.uniqueLandingUrls} landing URLs · ${s.creativeVideos} videos / ${s.creativeImages} images`;
    printSaved(out.dir, out.files, summarizeMeta(meta, res.ads), footer);
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function cmdCreative(target: string, opts: any): Promise<void> {
  const country = String(opts.country ?? DEFAULT_COUNTRY).trim().toUpperCase();
  const looksLikeDir = fs.existsSync(target) && fs.statSync(target).isDirectory();
  const ctx = await launchPersistent({ headed: Boolean(opts.headed) });
  try {
    if (looksLikeDir || /ads\.json$/.test(target)) {
      const dirAbs = path.resolve(target.endsWith('ads.json') ? path.dirname(target) : target);
      const research = readResearch(dirAbs);
      log(`Downloading creatives for ${research.ads.length} ads from ${dirAbs}...`);
      const r = await downloadCreativesForAds(ctx, research.ads, dirAbs, {
        onProgress: (d, t) => {
          if (d % 5 === 0 || d === t) log(`  creatives ${d}/${t} ads`);
        },
      });
      const teardown = fs.existsSync(path.join(dirAbs, 'report.md'));
      const out = writeResearchOutput(dirAbs, research.meta, research.ads, { teardown });
      printSaved(out.dir, out.files, `${r.files} creative files downloaded${r.errors ? ` · ${r.errors} errors` : ''}`);
      return;
    }

    if (!/^\d+$/.test(target)) fail('creative target must be a research folder (with ads.json) or a numeric Library ID');
    const page = await getPage(ctx);
    log(`Fetching ad ${target} for creatives...`);
    let result;
    try {
      result = await collectSingleAd(page, target, country, Date.now());
    } finally {
      await page.close().catch(() => {});
    }
    const ad = result.ad;
    if (result.details) ad.details = result.details;
    const outDir = resolveOutDir(opts.out, `ad-${target}`);
    const r = await downloadAdMedia(ctx, ad, outDir);
    attachMediaResult(ad, r);

    // Merge into existing research data in the same folder if present.
    let meta: SearchMeta;
    let ads: AdRecord[];
    if (fs.existsSync(path.join(outDir, 'ads.json'))) {
      const existing = readResearch(outDir);
      meta = existing.meta;
      ads = existing.ads.filter((a) => a.libraryId !== ad.libraryId).concat([ad]);
    } else {
      meta = makeMeta({
        title: `Ad ${target} — ${ad.pageName}`,
        command: 'ad',
        query: target,
        filters: { country, status: 'all', media: 'all', platforms: [] },
        sourceUrls: [result.finalUrl],
        advertiser: advertiserSuggestionFromAd(ad),
      });
      ads = [ad];
    }
    const out = writeResearchOutput(outDir, meta, ads);
    printSaved(out.dir, out.files, `${r.files.length} creative files downloaded${r.errors.length ? ` · ${r.errors.length} errors` : ''}`);
  } finally {
    await ctx.close().catch(() => {});
  }
}

function addFilterOptions(cmd: Command): Command {
  return cmd
    .option('-c, --country <code>', 'Country code (default ID; use ALL for all countries)', DEFAULT_COUNTRY)
    .option('-s, --status <status>', 'Active status: active | inactive | all', 'active')
    .option('-m, --media <type>', 'Media type: all | video | image', 'all')
    .option('-p, --platform <list>', 'Platforms, comma-separated: facebook,instagram,audience_network,messenger,threads')
    .option('--start-from <YYYY-MM-DD>', 'Only ads started on or after this date')
    .option('--start-to <YYYY-MM-DD>', 'Only ads started on or before this date')
    .option('-l, --limit <n>', `Maximum number of ads to collect (0 = all, default ${DEFAULT_LIMIT})`, String(DEFAULT_LIMIT))
    .option('-o, --out <dir>', 'Research folder (default ./adsly/<slug>)')
    .option('--headed', 'Show the browser window', false);
}

async function guard(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    process.exitCode = 1;
    log(`Error: ${(err as Error).message}`);
  }
}

const program = new Command();
program
  .name('adsly')
  .description('Meta Ad Library research CLI: search ads, teardown brands, download creatives, scrape landing pages')
  .version(VERSION, '-V, --version');

program
  .command('login')
  .description('Open a browser to log in to Facebook and save the session for adsly')
  .action(() => guard(cmdLogin));

const searchCmd = addFilterOptions(
  program
    .command('search <keyword>')
    .description('Search Meta Ad Library by keyword and save results')
    .option('--detail', 'Fetch ad details (transparency, payer, reach) for each ad', false)
    .option('--download', 'Download creative media (videos, images, thumbnails)', false)
);
searchCmd.action((keyword: string, opts: any) => guard(() => cmdSearch(keyword, opts)));

const advertiserCmd = addFilterOptions(
  program
    .command('advertiser <target>')
    .description('Fetch ads from one advertiser (page name, page ID, or Ad Library URL)')
    .option('--pick <n>', 'Pick candidate N when the advertiser name is ambiguous')
    .option('--detail', 'Fetch ad details (transparency, payer, reach) for each ad', false)
    .option('--download', 'Download creative media (videos, images, thumbnails)', false)
);
advertiserCmd.action((target: string, opts: any) => guard(() => cmdAdvertiser(target, opts)));

program
  .command('ad <libraryId>')
  .description('Fetch one ad by Library ID with details, creatives, and its landing page')
  .option('-c, --country <code>', 'Country context (default ID)', DEFAULT_COUNTRY)
  .option('-o, --out <dir>', 'Research folder (default ./adsly/ad-<libraryId>)')
  .option('--no-creatives', 'Skip downloading creative media')
  .option('--no-landing', 'Skip scraping the landing page')
  .option('--headed', 'Show the browser window', false)
  .action((libraryId: string, opts: any) => guard(() => cmdAd(libraryId, opts)));

const teardownCmd = addFilterOptions(
  program
    .command('teardown <brand>')
    .description('Full brand teardown: ads, details, creatives, landing pages, and report.md')
    .option('--page-id <id>', 'Advertiser page ID (skips name resolution)')
    .option('--pick <n>', 'Pick candidate N when the advertiser name is ambiguous')
    .option('--no-detail', 'Skip fetching ad details (transparency, payer, reach)')
    .option('--no-creatives', 'Skip downloading creative media')
    .option('--no-landing', 'Skip scraping landing pages')
    .option('--max-landings <n>', 'Maximum unique landing URLs to scrape', '30')
);
teardownCmd.action((brand: string, opts: any) => guard(() => cmdTeardown(brand, opts)));

program
  .command('creative <target>')
  .description('Download creative media for a Library ID or every ad in a research folder')
  .option('-c, --country <code>', 'Country context for a Library ID (default ID)', DEFAULT_COUNTRY)
  .option('-o, --out <dir>', 'Research folder for a Library ID (default ./adsly/ad-<libraryId>)')
  .option('--headed', 'Show the browser window', false)
  .action((target: string, opts: any) => guard(() => cmdCreative(target, opts)));

program.showHelpAfterError();
program.parseAsync(process.argv).catch((err) => {
  process.exitCode = 1;
  log(`Error: ${(err as Error).message}`);
});
