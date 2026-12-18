#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError } from 'commander';
import type { BrowserContext, Page } from 'playwright';
import {
  buildSearchUrl,
  collectSearch,
  collectSingleAd,
  enrichDetails,
  normalizePlatforms,
  resolveAdvertiser,
} from './adlibrary.js';
import { getPage, isLoggedIn, launchPersistent, usedEphemeralProfile } from './browser.js';
import { DEFAULT_COUNTRY, DEFAULT_LIMIT, VERSION, profileDir } from './config.js';
import { attachMediaResult, downloadAdMedia } from './creative.js';
import { CliError, notFoundError, toCliError, usageError } from './errors.js';
import { AGENT_GUIDE } from './guide.js';
import { scrapeAdLandings } from './landing.js';
import { resolveOutDir, readResearch, resetGeneratedDirs, writeResearchOutput } from './output.js';
import { computeSummary } from './report.js';
import type { AdDetails, AdRecord, Filters, PageSuggestion, SearchMeta } from './types.js';
import { log, mapLimit, parseList, safeJsonParse, setQuiet, slugify, truncate } from './util.js';

const ALLOWED_PLATFORMS = new Set(['facebook', 'instagram', 'audience_network', 'messenger', 'threads', 'whatsapp']);

export interface CliResult {
  ok: true;
  command: 'search' | 'advertiser' | 'teardown' | 'ad' | 'creative';
  outDir: string;
  files: string[];
  title: string;
  query: string | null;
  advertiser: { pageId: string; name: string } | null;
  advertiserCandidates: {
    pick: number;
    pageId: string;
    name: string;
    category: string | null;
    likes: number | null;
  }[];
  counts: {
    ads: number;
    active: number;
    inactive: number;
    versions: number;
    longestRunningDays: number | null;
    avgDaysRunning: number | null;
    medianDaysRunning: number | null;
    uniqueLandingUrls: number;
    landingsScraped: number;
    landingsFailed: number;
    creativeVideos: number;
    creativeImages: number;
    creativeFiles: number;
  };
  report: string | null;
  totalResultsText: string | null;
  warnings: string[];
}

function fail(message: string): never {
  throw usageError(message);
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
      fail(`Unknown platform "${p}". Use: facebook, instagram, audience_network, messenger, threads, whatsapp`);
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

function parseConcurrency(raw: any, fallback = 4, max = 16): number {
  const n = Number(raw ?? fallback);
  if (!Number.isInteger(n) || n < 1 || n > max) fail(`--concurrency must be an integer between 1 and ${max}`);
  return n;
}

function filterLine(f: Filters): string {
  const bits = [
    `country ${f.country}`,
    `status ${f.status}`,
    `media ${f.media}`,
    `platforms ${f.platforms.length ? f.platforms.join(',') : 'all'}`,
  ];
  if (f.startFrom) bits.push(`from ${f.startFrom}`);
  if (f.startTo) bits.push(`to ${f.startTo}`);
  return bits.join(' · ');
}

function buildResult(args: {
  command: CliResult['command'];
  out: { dir: string; files: string[] };
  meta: SearchMeta;
  ads: AdRecord[];
  report?: string | null;
  warnings?: string[];
  candidates?: PageSuggestion[];
}): CliResult {
  const s = computeSummary(args.ads);
  const report = args.report ?? null;
  const warnings = [...(args.meta.notices ?? []), ...(args.warnings ?? [])];
  if (usedEphemeralProfile()) warnings.push('Main adsly profile was busy; ran with a temporary logged-out profile');
  return {
    ok: true,
    command: args.command,
    outDir: args.out.dir,
    files: args.out.files.map((f) => path.join(args.out.dir, f)),
    title: args.meta.title,
    query: args.meta.query ?? null,
    advertiser: args.meta.advertiser ? { pageId: args.meta.advertiser.pageId, name: args.meta.advertiser.name } : null,
    advertiserCandidates: (args.candidates ?? []).map((c, i) => ({
      pick: i + 1,
      pageId: c.pageId,
      name: c.name,
      category: c.category,
      likes: c.likes,
    })),
    counts: {
      ads: s.totalAds,
      active: s.activeAds,
      inactive: s.inactiveAds,
      versions: s.totalVersions,
      longestRunningDays: s.longestRunningDays,
      avgDaysRunning: s.avgDaysRunning,
      medianDaysRunning: s.medianDaysRunning,
      uniqueLandingUrls: s.uniqueLandingUrls,
      landingsScraped: s.landingsScraped,
      landingsFailed: s.landingsFailed,
      creativeVideos: s.creativeVideos,
      creativeImages: s.creativeImages,
      creativeFiles: s.creativeVideos + s.creativeImages,
    },
    report,
    totalResultsText: args.meta.totalResultsText ?? null,
    warnings: [...new Set(warnings)],
  };
}

function printHumanResult(res: CliResult): void {
  const c = res.counts;
  const bits = [`${c.ads} ads`, `${c.active} active`, `${c.inactive} inactive`];
  if (c.longestRunningDays != null) bits.push(`longest ${c.longestRunningDays} days`);
  if (res.totalResultsText) bits.push(`${res.totalResultsText} reported`);
  if (res.command === 'teardown' || res.command === 'creative' || c.creativeFiles > 0) {
    bits.push(`${c.uniqueLandingUrls} landing URLs`);
    bits.push(`${c.creativeVideos} videos / ${c.creativeImages} images`);
  }
  console.log(`\n✓ Saved to ${res.outDir}`);
  console.log(`  ${bits.join(' · ')}`);
  console.log(`  Files: ${res.files.map((f) => path.relative(res.outDir, f)).join(', ')}`);
  if (res.report) console.log(`  Report: ${res.report}`);
  for (const w of res.warnings) console.log(`  Note: ${w}`);
}

async function guard(fn: () => Promise<void>, json: boolean): Promise<void> {
  try {
    await fn();
  } catch (err) {
    const e = toCliError(err);
    process.exitCode = e.exitCode;
    if (json) {
      process.stdout.write(
        JSON.stringify({ ok: false, error: { code: e.code, message: e.message, exitCode: e.exitCode } }, null, 2) + '\n'
      );
    } else {
      log(`Error: ${e.message}`);
    }
  }
}

function agentFlags(opts: any, cmd?: Command): { json: boolean; quiet: boolean } {
  const merged = cmd && typeof cmd.optsWithGlobals === 'function' ? cmd.optsWithGlobals() : opts || {};
  const truthy = (v: unknown): boolean => v === true || ['1', 'true', 'yes'].includes(String(v ?? '').toLowerCase());
  const globals = program.opts ? program.opts() : {};
  const json = Boolean(opts?.json) || Boolean(merged?.json) || Boolean(globals?.json) || truthy(process.env.ADSLY_JSON);
  const quiet = Boolean(opts?.quiet) || Boolean(merged?.quiet) || Boolean(globals?.quiet) || truthy(process.env.ADSLY_QUIET) || json;
  return { json, quiet };
}

function runCommand(opts: any, cmd: Command | undefined, fn: () => Promise<CliResult>): Promise<void> {
  const { json, quiet } = agentFlags(opts, cmd);
  if (quiet) setQuiet(true);
  return guard(async () => {
    const result = await fn();
    if (json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    else printHumanResult(result);
  }, json);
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
  log(
    `  Advertiser: ${chosen.name} (page ${chosen.pageId})${chosen.category ? ` · ${chosen.category}` : ''}${
      chosen.likes != null ? ` · ${chosen.likes.toLocaleString('en-US')} likes` : ''
    }`
  );
  if (candidates.length > 1) {
    log('  Other matches (use --pick N or --page-id <id> to choose):');
    candidates.slice(0, 6).forEach((c, i) => {
      if (c.pageId === chosen.pageId) return;
      log(`    ${i + 1}. ${c.name} · page ${c.pageId}${c.likes != null ? ` · ${c.likes.toLocaleString('en-US')} likes` : ''}`);
    });
  }
}

type PageTarget = { kind: 'id'; pageId: string; label: string } | { kind: 'name'; name: string };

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
  ctx: BrowserContext,
  ads: AdRecord[],
  outDir: string,
  opts: { onProgress?: (done: number, total: number) => void; concurrency?: number; skipExisting?: boolean } = {}
): Promise<{ files: number; errors: number }> {
  let files = 0;
  let errors = 0;
  let done = 0;
  await mapLimit(ads, opts.concurrency ?? 4, async (ad) => {
    const res = await downloadAdMedia(ctx, ad, outDir, { skipExisting: opts.skipExisting });
    attachMediaResult(ad, res);
    files += res.files.length;
    if (res.errors.length > 0) {
      errors += res.errors.length;
      log(`  ! ${ad.libraryId}: ${res.errors[0]}`);
    }
    done++;
    opts.onProgress?.(done, ads.length);
  });
  return { files, errors };
}

function makeMeta(partial: Partial<SearchMeta> & Pick<SearchMeta, 'title' | 'command' | 'filters'>): SearchMeta {
  return {
    tool: 'adsly',
    toolVersion: VERSION,
    schemaVersion: 1,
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
  if (!process.stdin.isTTY) {
    throw new CliError(
      'LOGIN_INTERACTIVE_REQUIRED',
      'adsly login is interactive. Ask the human to run `adsly login` in a terminal.',
      3
    );
  }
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
    log(
      already
        ? '✓ Facebook session found in this profile.'
        : 'No Facebook session yet. Log in inside the window if Ad Library asks you to.'
    );
    await waitForEnter('When you are done, press Enter here to save the session and close the browser... ');
    const loggedIn = await isLoggedIn(ctx);
    if (loggedIn) {
      console.log(`✓ Session saved in ${profileDir()}`);
    } else {
      console.log(
        `! No Facebook login cookie found. Profile is saved at ${profileDir()}; run \`adsly login\` again if you need to sign in.`
      );
    }
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function cmdSearch(keyword: string, opts: any): Promise<CliResult> {
  const filters = parseFilters(opts);
  const limit = parseLimit(opts.limit);
  const concurrency = parseConcurrency(opts.concurrency);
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
    const warnings: string[] = [];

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
      if (map.size < res.ads.length) warnings.push(`details captured for ${map.size} of ${res.ads.length} ads`);
    }

    await page.close().catch(() => {});
    const outDir = resolveOutDir(opts.out, `search-${slugify(keyword)}`);
    resetGeneratedDirs(outDir);

    if (opts.download && res.ads.length > 0) {
      log('Downloading creatives...');
      const r = await downloadCreativesForAds(ctx, res.ads, outDir, {
        concurrency,
        onProgress: (d, t) => {
          if (d % 5 === 0 || d === t) log(`  creatives ${d}/${t} ads`);
        },
      });
      log(`  ${r.files} files downloaded${r.errors ? ` (${r.errors} errors)` : ''}`);
      if (r.errors > 0) warnings.push(`${r.errors} creative downloads failed`);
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
    return buildResult({ command: 'search', out, meta, ads: res.ads, warnings });
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function cmdAdvertiser(target: string, opts: any): Promise<CliResult> {
  const filters = parseFilters(opts);
  const limit = parseLimit(opts.limit);
  const pick = parsePick(opts.pick);
  const concurrency = parseConcurrency(opts.concurrency);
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
    const warnings: string[] = [];
    if (res.ads.length === 0) {
      log('  0 ads for this advertiser with the current filters.');
      if (resolved.candidates.length > 1 && parseTarget(target).kind === 'name') {
        log('  Try another match with --pick N or --page-id <id>, or relax --status / --country / --media.');
      } else {
        log('  Try relaxing --status / --country / --media / --start-from.');
      }
      warnings.push('0 ads found for this advertiser with the current filters');
    }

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
      if (map.size < res.ads.length) warnings.push(`details captured for ${map.size} of ${res.ads.length} ads`);
    }
    advertiser = enrichAdvertiserFromAds(advertiser, res.ads);
    await page.close().catch(() => {});

    const outDir = resolveOutDir(opts.out, `advertiser-${slugify(advertiser.name)}`);
    resetGeneratedDirs(outDir);
    if (opts.download && res.ads.length > 0) {
      log('Downloading creatives...');
      const r = await downloadCreativesForAds(ctx, res.ads, outDir, {
        concurrency,
        onProgress: (d, t) => {
          if (d % 5 === 0 || d === t) log(`  creatives ${d}/${t} ads`);
        },
      });
      log(`  ${r.files} files downloaded${r.errors ? ` (${r.errors} errors)` : ''}`);
      if (r.errors > 0) warnings.push(`${r.errors} creative downloads failed`);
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
    return buildResult({ command: 'advertiser', out, meta, ads: res.ads, warnings, candidates: resolved.candidates });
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

async function cmdAd(libraryId: string, opts: any): Promise<CliResult> {
  if (!/^\d+$/.test(libraryId)) fail('libraryId must be numeric (e.g. 2307890703105576)');
  const concurrency = parseConcurrency(opts.concurrency);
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
    const warnings: string[] = [];

    const outDir = resolveOutDir(opts.out, `ad-${libraryId}`);
    resetGeneratedDirs(outDir);
    if (opts.creatives !== false) {
      log('Downloading creatives...');
      const r = await downloadAdMedia(ctx, ad, outDir);
      attachMediaResult(ad, r);
      log(`  ${r.files.length} files downloaded${r.errors.length ? ` (${r.errors.length} errors)` : ''}`);
      if (r.errors.length > 0) warnings.push(`${r.errors.length} creative downloads failed`);
    }
    if (opts.landing !== false) {
      log('Scraping landing page...');
      const r = await scrapeAdLandings(ctx, [ad], outDir, {
        max: 10,
        concurrency,
        onProgress: (d, t, url, ok) => log(`  landing ${d}/${t} ${ok ? 'ok' : 'failed'} — ${url}`),
      });
      log(`  ${r.ok}/${r.attempted} landing pages scraped`);
      if (r.failed > 0) warnings.push(`${r.failed} landing page(s) failed to scrape`);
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
    return buildResult({ command: 'ad', out, meta, ads: [ad], warnings });
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function cmdTeardown(brand: string, opts: any): Promise<CliResult> {
  const filters = parseFilters(opts);
  const limit = parseLimit(opts.limit);
  const pick = parsePick(opts.pick);
  const concurrency = parseConcurrency(opts.concurrency);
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
    const warnings: string[] = [];
    if (res.ads.length === 0) {
      log('  0 ads for this advertiser with the current filters.');
      if (resolved.candidates.length > 1 && !opts.pageId) {
        log('  Try another match with --pick N or --page-id <id>, or relax --status / --country / --media.');
      } else {
        log('  Try relaxing --status / --country / --media / --start-from.');
      }
      warnings.push('0 ads found for this advertiser with the current filters');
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
      if (map.size < res.ads.length) warnings.push(`details captured for ${map.size} of ${res.ads.length} ads`);
    }
    advertiser = enrichAdvertiserFromAds(advertiser, res.ads);
    await page.close().catch(() => {});

    const outDir = resolveOutDir(opts.out, slugify(advertiser.name || brand));
    resetGeneratedDirs(outDir);

    if (opts.creatives !== false && res.ads.length > 0) {
      log('Downloading creatives (videos, images, thumbnails)...');
      const r = await downloadCreativesForAds(ctx, res.ads, outDir, {
        concurrency,
        onProgress: (d, t) => {
          if (d % 5 === 0 || d === t) log(`  creatives ${d}/${t} ads`);
        },
      });
      log(`  ${r.files} files downloaded${r.errors ? ` (${r.errors} errors)` : ''}`);
      if (r.errors > 0) warnings.push(`${r.errors} creative downloads failed`);
    }

    if (opts.landing !== false && res.ads.length > 0) {
      log('Scraping landing pages...');
      const r = await scrapeAdLandings(ctx, res.ads, outDir, {
        max: maxLandings,
        concurrency,
        onProgress: (d, t, u, ok) => log(`  landing ${d}/${t} ${ok ? 'ok' : 'failed'} — ${u}`),
      });
      log(`  ${r.ok}/${r.attempted} landing pages scraped`);
      if (r.failed > 0) warnings.push(`${r.failed} landing page(s) failed to scrape`);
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
    return buildResult({
      command: 'teardown',
      out,
      meta,
      ads: res.ads,
      report: path.join(out.dir, 'report.md'),
      warnings,
      candidates: resolved.candidates,
    });
  } finally {
    await ctx.close().catch(() => {});
  }
}

async function cmdCreative(target: string, opts: any): Promise<CliResult> {
  const concurrency = parseConcurrency(opts.concurrency);
  const country = String(opts.country ?? DEFAULT_COUNTRY).trim().toUpperCase();
  const looksLikeDir = fs.existsSync(target) && fs.statSync(target).isDirectory();
  const ctx = await launchPersistent({ headed: Boolean(opts.headed) });
  try {
    if (looksLikeDir || /ads\.json$/.test(target)) {
      const dirAbs = path.resolve(target.endsWith('ads.json') ? path.dirname(target) : target);
      const research = readResearch(dirAbs);
      log(`Downloading creatives for ${research.ads.length} ads from ${dirAbs}...`);
      const r = await downloadCreativesForAds(ctx, research.ads, dirAbs, {
        concurrency,
        skipExisting: true,
        onProgress: (d, t) => {
          if (d % 5 === 0 || d === t) log(`  creatives ${d}/${t} ads`);
        },
      });
      const teardown = fs.existsSync(path.join(dirAbs, 'report.md'));
      const out = writeResearchOutput(dirAbs, research.meta, research.ads, { teardown });
      return buildResult({
        command: 'creative',
        out,
        meta: research.meta,
        ads: research.ads,
        report: teardown ? path.join(out.dir, 'report.md') : null,
        warnings: r.errors > 0 ? [`${r.errors} creative downloads failed`] : [],
        candidates: research.meta.advertiserCandidates,
      });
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
    const r = await downloadAdMedia(ctx, ad, outDir, { skipExisting: true });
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
    return buildResult({
      command: 'creative',
      out,
      meta,
      ads,
      report: null,
      warnings: r.errors.length > 0 ? [`${r.errors.length} creative downloads failed`] : [],
    });
  } finally {
    await ctx.close().catch(() => {});
  }
}

function addAgentOptions(cmd: Command): Command {
  return cmd
    .option('--json', 'Print a machine-readable JSON result to stdout (implies --quiet)', false)
    .option('--quiet', 'Suppress progress logs on stderr', false);
}

function addFilterOptions(cmd: Command): Command {
  return cmd
    .option('-c, --country <code>', 'Country code (default ID; use ALL for all countries)', DEFAULT_COUNTRY)
    .option('-s, --status <status>', 'Active status: active | inactive | all', 'active')
    .option('-m, --media <type>', 'Media type: all | video | image', 'all')
    .option('-p, --platform <list>', 'Platforms, comma-separated: facebook,instagram,audience_network,messenger,threads,whatsapp')
    .option('--start-from <YYYY-MM-DD>', 'Only ads started on or after this date')
    .option('--start-to <YYYY-MM-DD>', 'Only ads started on or before this date')
    .option('-l, --limit <n>', `Maximum number of ads to collect (0 = all, default ${DEFAULT_LIMIT})`, String(DEFAULT_LIMIT))
    .option('-o, --out <dir>', 'Research folder (default ./adsly/<slug>)')
    .option('--headed', 'Show the browser window', false);
}

interface ResolveResult {
  ok: true;
  command: 'resolve';
  query: string;
  country: string;
  candidates: {
    pick: number;
    pageId: string;
    name: string;
    category: string | null;
    likes: number | null;
    igUsername: string | null;
    igFollowers: number | null;
    verification: string | null;
  }[];
}

async function cmdResolve(target: string, opts: any): Promise<{ result: ResolveResult; human: string }> {
  let country = String(opts.country ?? DEFAULT_COUNTRY).trim().toUpperCase();
  if (!country) country = DEFAULT_COUNTRY;
  if (country !== 'ALL' && !/^[A-Z]{2}$/.test(country)) fail('--country must be a 2-letter code (e.g. ID, US) or ALL');
  const ctx = await launchPersistent({ headed: Boolean(opts.headed) });
  try {
    const page = await getPage(ctx);
    const resolved = await resolveTarget(page, target, country);
    await page.close().catch(() => {});
    const candidates = resolved.candidates.map((c, i) => ({
      pick: i + 1,
      pageId: c.pageId,
      name: c.name,
      category: c.category,
      likes: c.likes,
      igUsername: c.igUsername,
      igFollowers: c.igFollowers,
      verification: c.verification,
    }));
    const lines = [`Advertiser candidates for "${target}" (country ${country}):`];
    for (const c of candidates) {
      lines.push(
        `  ${c.pick}. ${c.name} · page ${c.pageId}${c.category ? ` · ${c.category}` : ''}${
          c.likes != null ? ` · ${c.likes.toLocaleString('en-US')} likes` : ''
        }`
      );
    }
    lines.push('Use the pick number with: adsly teardown "<brand>" --pick N  (or use --page-id <id>)');
    return { result: { ok: true, command: 'resolve', query: target, country, candidates }, human: lines.join('\n') };
  } finally {
    await ctx.close().catch(() => {});
  }
}

const BATCH_COMMANDS = new Set(['search', 'advertiser', 'teardown', 'ad', 'creative', 'resolve']);

interface BatchJob {
  command: string;
  target: string;
  options: Record<string, unknown>;
}

function readBatchJobs(manifestPath: string): BatchJob[] {
  let raw: string;
  try {
    raw = fs.readFileSync(manifestPath === '-' ? 0 : path.resolve(manifestPath), 'utf8');
  } catch (err) {
    throw notFoundError(`Cannot read batch manifest "${manifestPath}": ${(err as Error).message.split('\n')[0]}`);
  }
  const parsed = safeJsonParse<any>(raw);
  if (!parsed || !Array.isArray(parsed.jobs) || parsed.jobs.length === 0) {
    fail('Batch manifest must be JSON: {"jobs":[{"command":"search","target":"...","options":{...}}]}');
  }
  return parsed.jobs.map((j: any, i: number) => {
    const idx = i + 1;
    if (!j || typeof j !== 'object' || Array.isArray(j)) fail(`Job ${idx}: must be an object`);
    const command = String(j.command ?? '');
    if (!BATCH_COMMANDS.has(command)) {
      fail(`Job ${idx}: unsupported command "${command}". Use one of: ${[...BATCH_COMMANDS].join(', ')}`);
    }
    if (typeof j.target !== 'string' || !j.target.trim()) fail(`Job ${idx}: "target" must be a non-empty string`);
    if (j.options != null && (typeof j.options !== 'object' || Array.isArray(j.options))) {
      fail(`Job ${idx}: "options" must be an object`);
    }
    return { command, target: j.target, options: j.options || {} };
  });
}

function optionsToArgs(options: Record<string, unknown>): string[] {
  const args: string[] = [];
  for (const [k, v] of Object.entries(options)) {
    if (v == null || v === false) continue;
    const flag = `--${k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}`;
    if (v === true) {
      args.push(flag);
      continue;
    }
    if (Array.isArray(v)) {
      args.push(flag, v.map(String).join(','));
      continue;
    }
    if (typeof v === 'object') fail(`Batch option "${k}" must be a string, number, boolean, or array`);
    args.push(flag, String(v));
  }
  return args;
}

function runBatchJob(job: BatchJob, index: number, cliPath: string): Promise<any> {
  return new Promise((resolve) => {
    const args = [cliPath, job.command, job.target, '--json', '--quiet', ...optionsToArgs(job.options)];
    let stdout = '';
    let stderr = '';
    const child = spawn(process.execPath, args, {
      cwd: process.cwd(),
      env: { ...process.env, ADSLY_JSON: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      if (stderr.length < 2000) stderr += d.toString();
    });
    child.on('error', (err) => {
      resolve({
        index,
        command: job.command,
        target: job.target,
        ok: false,
        exitCode: 1,
        error: { code: 'ERROR', message: err.message, exitCode: 1 },
      });
    });
    child.on('close', (code) => {
      const exitCode = code ?? 1;
      const parsed = safeJsonParse<any>(stdout.trim());
      if (exitCode === 0 && parsed && parsed.ok === true) {
        resolve({ index, command: job.command, target: job.target, ok: true, exitCode: 0, result: parsed });
      } else {
        resolve({
          index,
          command: job.command,
          target: job.target,
          ok: false,
          exitCode,
          error: parsed?.error ?? {
            code: 'ERROR',
            message: truncate(stderr.trim() || `Job exited with code ${exitCode}`, 400),
            exitCode,
          },
          ...(parsed && parsed.ok === true ? { result: parsed } : {}),
        });
      }
    });
  });
}

async function cmdBatch(manifestPath: string, opts: any): Promise<{ payload: any; human: string; exitCode: number }> {
  const concurrency = parseConcurrency(opts.concurrency, 2, 8);
  const jobs = readBatchJobs(manifestPath);
  const cliPath = fileURLToPath(import.meta.url);
  log(`Batch: ${jobs.length} jobs · concurrency ${concurrency}`);
  let done = 0;
  const results = await mapLimit(jobs, concurrency, async (job, i) => {
    const r = await runBatchJob(job, i + 1, cliPath);
    done++;
    log(`  [${done}/${jobs.length}] ${r.ok ? 'ok' : 'failed'} · ${job.command} ${job.target}`);
    return r;
  });
  const succeeded = results.filter((r) => r.ok).length;
  const failed = results.length - succeeded;
  const payload: any = { ok: failed === 0, command: 'batch', total: results.length, succeeded, failed, jobs: results };
  if (failed > 0) payload.error = { code: 'JOB_FAILED', message: `${failed} of ${results.length} jobs failed`, exitCode: 1 };
  const lines = [`Batch finished: ${succeeded}/${results.length} jobs succeeded`];
  for (const r of results) {
    if (r.ok) {
      lines.push(`  [${r.index}] ok   ${r.command} ${r.target}${r.result?.outDir ? ` -> ${r.result.outDir}` : ''}`);
    } else {
      lines.push(`  [${r.index}] FAIL ${r.command} ${r.target}: ${r.error?.message ?? 'failed'}`);
    }
  }
  return { payload, human: lines.join('\n'), exitCode: failed > 0 ? 1 : 0 };
}

function buildCliInfo(): Record<string, unknown> {
  const commands = program.commands.map((c) => ({
    name: c.name(),
    usage: c.usage(),
    description: c.description(),
    arguments: ((c as any).registeredArguments || []).map((a: any) => ({
      name: a.name(),
      description: a.description ?? '',
      required: Boolean(a.required),
    })),
    options: c.options.map((o) => ({
      flags: o.flags,
      description: o.description,
      defaultValue: o.defaultValue ?? null,
    })),
  }));
  return {
    name: 'adsly',
    version: VERSION,
    schemaVersion: 1,
    docs: 'Run `adsly guide` for the markdown agent guide.',
    exitCodes: {
      '0': 'success (even with 0 ads: check counts.ads and warnings)',
      '1': 'unexpected error (ERROR)',
      '2': 'usage error (USAGE)',
      '3': 'login required or login must be run by a human (LOGIN_REQUIRED, LOGIN_INTERACTIVE_REQUIRED)',
      '4': 'not found (NOT_FOUND)',
    },
    envVars: {
      ADSLY_JSON: 'set to 1/true to force JSON output on every command',
      ADSLY_QUIET: 'set to 1/true to suppress progress logs on stderr',
      ADSLY_OUT: 'base directory for default research folders (default ./adsly)',
      ADSLY_HOME: 'profile/config directory (default ~/.adsly)',
    },
    resultEnvelope: {
      ok: true,
      command: 'search|advertiser|teardown|ad|creative',
      outDir: '/abs/path/to/research-folder',
      files: ['/abs/path/to/ads.json', '/abs/path/to/ads.compact.json', '...'],
      title: 'Search: "keyword"',
      query: 'keyword or brand',
      advertiser: { pageId: '123', name: 'Brand' },
      advertiserCandidates: [{ pick: 1, pageId: '123', name: 'Brand', category: '...', likes: 0 }],
      counts: {
        ads: 0,
        active: 0,
        inactive: 0,
        versions: 0,
        longestRunningDays: null,
        avgDaysRunning: null,
        medianDaysRunning: null,
        uniqueLandingUrls: 0,
        landingsScraped: 0,
        landingsFailed: 0,
        creativeVideos: 0,
        creativeImages: 0,
        creativeFiles: 0,
      },
      report: '/abs/path/to/report.md or null',
      totalResultsText: '~100 results or null',
      warnings: ['...'],
    },
    commands,
  };
}

const AGENT_HINT =
  '\nAgent tip: add --json for one machine-readable JSON object on stdout (implies --quiet).\nRun `adsly guide` for the full agent guide, or `adsly info` for command metadata as JSON.';

const program = new Command();
program
  .name('adsly')
  .description('Meta Ad Library research CLI: search ads, teardown brands, download creatives, scrape landing pages')
  .version(VERSION, '-V, --version')
  .option('--json', 'Print a machine-readable JSON result to stdout (implies --quiet)', false)
  .option('--quiet', 'Suppress progress logs on stderr', false);

program
  .command('guide')
  .description('Print a compact guide for coding agents (commands, JSON output, exit codes)')
  .addHelpText('after', '\nExamples:\n  adsly guide\n  adsly guide | less\n')
  .action(() => {
    process.stdout.write(AGENT_GUIDE);
  });

program
  .command('info')
  .description('Print CLI metadata (commands, options, envelope, exit codes, env vars) as JSON')
  .option('--json', 'Accepted for compatibility (output is always JSON)', false)
  .option('--quiet', 'Accepted for compatibility', false)
  .addHelpText('after', '\nExamples:\n  adsly info\n  adsly info | jq .commands[].name\n')
  .action(() => {
    process.stdout.write(JSON.stringify(buildCliInfo(), null, 2) + '\n');
  });

program
  .command('login')
  .description('Open a browser to log in to Facebook and save the session (interactive, human only)')
  .addHelpText(
    'after',
    '\nLogin is interactive and needs a real terminal; when stdin is not a TTY it exits with code 3.\nAsk the human to run this command themselves.\n'
  )
  .action(() => guard(cmdLogin, false));

const searchCmd = addAgentOptions(
  addFilterOptions(
    program
      .command('search <keyword>')
      .description('Search Meta Ad Library by keyword and save results')
      .option('--detail', 'Fetch ad details (transparency, payer, reach) for each ad', false)
      .option('--download', 'Download creative media (videos, images, thumbnails)', false)
      .option('--concurrency <n>', 'Parallel media downloads (1-16, default 4)', '4')
  )
);
searchCmd.addHelpText(
  'after',
  '\nExamples:\n  adsly search "skincare" --limit 5 --json\n  adsly search "kopi" --media video --platform facebook,instagram --detail\n  adsly search "protein" --country US --status inactive --start-from 2026-01-01 --json\n' +
    AGENT_HINT
);
searchCmd.action((keyword: string, opts: any, cmd: Command) => runCommand(opts, cmd, () => cmdSearch(keyword, opts)));

const advertiserCmd = addAgentOptions(
  addFilterOptions(
    program
      .command('advertiser <target>')
      .description('Fetch ads from one advertiser (page name, page ID, or Ad Library URL)')
      .option('--pick <n>', 'Pick candidate N when the advertiser name is ambiguous')
      .option('--detail', 'Fetch ad details (transparency, payer, reach) for each ad', false)
      .option('--download', 'Download creative media (videos, images, thumbnails)', false)
      .option('--concurrency <n>', 'Parallel media downloads (1-16, default 4)', '4')
  )
);
advertiserCmd.addHelpText(
  'after',
  '\nExamples:\n  adsly advertiser skin1004 --pick 2 --json\n  adsly advertiser 106338831229463 --detail --download --json\n' + AGENT_HINT
);
advertiserCmd.action((target: string, opts: any, cmd: Command) =>
  runCommand(opts, cmd, () => cmdAdvertiser(target, opts))
);

const resolveCmd = addAgentOptions(
  program
    .command('resolve <target>')
    .description('Resolve an advertiser name or URL to page candidates without writing any files')
    .option('-c, --country <code>', 'Country context (default ID)', DEFAULT_COUNTRY)
    .option('--headed', 'Show the browser window', false)
);
resolveCmd.addHelpText(
  'after',
  '\nExamples:\n  adsly resolve "skin1004" --json\n  adsly resolve "skin1004" --country ID\n' + AGENT_HINT
);
resolveCmd.action((target: string, opts: any, cmd: Command) => {
  const { json, quiet } = agentFlags(opts, cmd);
  if (quiet) setQuiet(true);
  return guard(async () => {
    const { result, human } = await cmdResolve(target, opts);
    if (json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    else console.log(human);
  }, json);
});

const adCmd = addAgentOptions(
  program
    .command('ad <libraryId>')
    .description('Fetch one ad by Library ID with details, creatives, and its landing page')
    .option('-c, --country <code>', 'Country context (default ID)', DEFAULT_COUNTRY)
    .option('-o, --out <dir>', 'Research folder (default ./adsly/ad-<libraryId>)')
    .option('--no-creatives', 'Skip downloading creative media')
    .option('--no-landing', 'Skip scraping the landing page')
    .option('--concurrency <n>', 'Parallel landing page scrapes (1-16, default 4)', '4')
    .option('--headed', 'Show the browser window', false)
);
adCmd.addHelpText(
  'after',
  '\nExamples:\n  adsly ad 2307890703105576 --json\n  adsly ad 2307890703105576 --country US --no-landing --no-creatives\n' + AGENT_HINT
);
adCmd.action((libraryId: string, opts: any, cmd: Command) => runCommand(opts, cmd, () => cmdAd(libraryId, opts)));

const teardownCmd = addAgentOptions(
  addFilterOptions(
    program
      .command('teardown <brand>')
      .description('Full brand teardown: ads, details, creatives, landing pages, and report.md')
      .option('--page-id <id>', 'Advertiser page ID (skips name resolution)')
      .option('--pick <n>', 'Pick candidate N when the advertiser name is ambiguous')
      .option('--no-detail', 'Skip fetching ad details (transparency, payer, reach)')
      .option('--no-creatives', 'Skip downloading creative media')
      .option('--no-landing', 'Skip scraping landing pages')
      .option('--max-landings <n>', 'Maximum unique landing URLs to scrape', '30')
      .option('--concurrency <n>', 'Parallel media downloads and landing scrapes (1-16, default 4)', '4')
  )
);
teardownCmd.addHelpText(
  'after',
  '\nExamples:\n  adsly teardown "skin1004" --pick 2 --limit 10 --json\n  adsly teardown 106338831229463 --limit 5 --no-creatives --no-landing --json\n' + AGENT_HINT
);
teardownCmd.action((brand: string, opts: any, cmd: Command) => runCommand(opts, cmd, () => cmdTeardown(brand, opts)));

const creativeCmd = addAgentOptions(
  program
    .command('creative <target>')
    .description('Download creative media for a Library ID or every ad in a research folder')
    .option('-c, --country <code>', 'Country context for a Library ID (default ID)', DEFAULT_COUNTRY)
    .option('-o, --out <dir>', 'Research folder for a Library ID (default ./adsly/ad-<libraryId>)')
    .option('--concurrency <n>', 'Parallel media downloads (1-16, default 4)', '4')
    .option('--headed', 'Show the browser window', false)
);
creativeCmd.addHelpText(
  'after',
  '\nExamples:\n  adsly creative ./adsly/skin1004-indonesia --json\n  adsly creative 2307890703105576 --json\n' + AGENT_HINT
);
creativeCmd.action((target: string, opts: any, cmd: Command) => runCommand(opts, cmd, () => cmdCreative(target, opts)));

const batchCmd = addAgentOptions(
  program
    .command('batch <manifest>')
    .description('Run multiple adsly jobs from a JSON manifest with bounded concurrency (use - for stdin)')
    .option('-c, --concurrency <n>', 'Parallel jobs (1-8, default 2)', '2')
);
batchCmd.addHelpText(
  'after',
  '\nManifest:\n  {"jobs":[{"command":"search","target":"jasa website","options":{"limit":5}},{"command":"teardown","target":"skin1004","options":{"pick":2,"limit":10}}]}\n\nExamples:\n  adsly batch jobs.json --json\n  printf \'{"jobs":[...]}\' | adsly batch - --json\n' +
    AGENT_HINT
);
batchCmd.action(async (manifest: string, opts: any, cmd: Command) => {
  const { json, quiet } = agentFlags(opts, cmd);
  if (quiet) setQuiet(true);
  await guard(async () => {
    const out = await cmdBatch(manifest, opts);
    if (json) process.stdout.write(JSON.stringify(out.payload, null, 2) + '\n');
    else console.log(out.human);
    if (out.exitCode !== 0) process.exitCode = out.exitCode;
  }, json);
});

program.showHelpAfterError();
program.exitOverride();
for (const cmd of program.commands) cmd.exitOverride();

try {
  await program.parseAsync(process.argv);
} catch (err) {
  if (err instanceof CommanderError) {
    if (err.exitCode === 0) {
      process.exitCode = 0;
    } else {
      const jsonMode =
        process.argv.includes('--json') ||
        ['1', 'true', 'yes'].includes(String(process.env.ADSLY_JSON ?? '').toLowerCase());
      if (jsonMode) {
        process.stdout.write(
          JSON.stringify({ ok: false, error: { code: 'USAGE', message: err.message, exitCode: 2 } }, null, 2) + '\n'
        );
      }
      process.exitCode = 2;
    }
  } else {
    const e = toCliError(err);
    process.exitCode = e.exitCode;
    log(`Error: ${e.message}`);
  }
}
