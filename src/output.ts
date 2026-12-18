import fs from 'node:fs';
import path from 'node:path';
import { notFoundError } from './errors.js';
import type { AdRecord, SearchMeta } from './types.js';
import { buildAdsCsv, buildAdsMarkdown, buildTeardownReport, computeSummary } from './report.js';

export function resolveOutDir(out: string | undefined, slug: string): string {
  if (out) return path.resolve(process.cwd(), out);
  return path.resolve(process.cwd(), 'adsly', slug);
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
