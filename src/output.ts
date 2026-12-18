import fs from 'node:fs';
import path from 'node:path';
import { notFoundError } from './errors.js';
import type { AdDetails, AdRecord, LandingResult, SearchMeta } from './types.js';
import { buildAdsCsv, buildAdsMarkdown, buildTeardownReport, computeSummary } from './report.js';

export function resolveOutDir(out: string | undefined, slug: string): string {
  if (out) return path.resolve(process.cwd(), out);
  const base = process.env.ADSLY_OUT ? path.resolve(process.env.ADSLY_OUT) : path.resolve(process.cwd(), 'adsly');
  return path.join(base, slug);
}

/**
 * Removes generated creative/ and landing/ folders before a fresh collection
 * run so reruns into the same folder cannot leave stale files behind. Only
 * touches folders that already look like adsly research folders (have ads.json)
 * to avoid deleting files in an arbitrary user-provided --out directory.
 */
export function resetGeneratedDirs(dirAbs: string): void {
  if (!fs.existsSync(dirAbs)) return;
  if (!fs.existsSync(path.join(dirAbs, 'ads.json'))) return;
  for (const name of ['creative', 'landing']) {
    const p = path.join(dirAbs, name);
    if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
  }
}

function compactDetails(details: AdDetails | null | undefined): Omit<AdDetails, 'raw'> | null {
  if (!details) return null;
  const { raw: _raw, ...rest } = details;
  return rest;
}

function compactLanding(l: LandingResult): Omit<LandingResult, 'links' | 'forms'> {
  const { links: _links, forms: _forms, ...rest } = l;
  return rest;
}

/** Normalized ad without the raw Facebook snapshot and bulky landing links/forms. */
export function compactAd(ad: AdRecord): Record<string, unknown> {
  const { raw: _raw, details, landing: _landing, landingResults, ...rest } = ad;
  const landings = landingResults ?? (_landing ? [_landing] : []);
  return {
    ...rest,
    details: compactDetails(details),
    landingResults: landings.map(compactLanding),
  };
}

export interface WriteResult {
  dir: string;
  files: string[];
}

export function writeResearchOutput(
  dirAbs: string,
  meta: SearchMeta,
  ads: AdRecord[],
  opts: { teardown?: boolean } = {}
): WriteResult {
  fs.mkdirSync(dirAbs, { recursive: true });
  const summary = computeSummary(ads);
  meta.adsCount = ads.length;
  meta.versionsCount = summary.totalVersions;
  meta.summary = summary as unknown as Record<string, unknown>;

  const files: string[] = [];
  const write = (name: string, content: string): void => {
    fs.writeFileSync(path.join(dirAbs, name), content, 'utf8');
    files.push(name);
  };

  write('ads.json', JSON.stringify({ meta, ads }, null, 2) + '\n');
  write('ads.compact.json', JSON.stringify({ meta, ads: ads.map(compactAd) }, null, 2) + '\n');
  write('ads.csv', buildAdsCsv(ads));
  write('ads.md', buildAdsMarkdown(meta, ads));
  if (opts.teardown) write('report.md', buildTeardownReport(meta, ads));
  return { dir: dirAbs, files };
}

export function readResearch(dirAbs: string): { meta: SearchMeta; ads: AdRecord[] } {
  const file = path.join(dirAbs, 'ads.json');
  if (!fs.existsSync(file)) throw notFoundError(`No ads.json found in ${dirAbs}`);
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(data.ads)) throw notFoundError(`Invalid ads.json in ${dirAbs}`);
  return { meta: data.meta, ads: data.ads };
}
