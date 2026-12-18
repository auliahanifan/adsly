import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext } from 'playwright';
import type { AdRecord } from './types.js';

interface DownloadTask {
  baseName: string;
  candidates: string[];
}

function extFromContentType(ct: string | undefined): string | null {
  if (!ct) return null;
  const t = ct.split(';')[0].trim().toLowerCase();
  if (t === 'video/mp4') return '.mp4';
  if (t === 'video/webm') return '.webm';
  if (t === 'video/quicktime') return '.mov';
  if (t === 'image/jpeg' || t === 'image/jpg') return '.jpg';
  if (t === 'image/png') return '.png';
  if (t === 'image/webp') return '.webp';
  if (t === 'image/gif') return '.gif';
  if (t === 'image/avif') return '.avif';
  return null;
}

function extFromUrl(url: string): string | null {
  try {
    const p = new URL(url).pathname.toLowerCase();
    const m = p.match(/\.(mp4|mov|webm|jpg|jpeg|png|webp|gif|avif)$/);
    if (!m) return null;
    return m[1] === 'jpeg' ? '.jpg' : `.${m[1]}`;
  } catch {
    return null;
  }
}

export function buildMediaTasks(ad: AdRecord): DownloadTask[] {
  const tasks: DownloadTask[] = [];
  const seen = new Set<string>();
  const add = (baseName: string, candidates: (string | null | undefined)[]): void => {
    const urls = candidates.filter((u): u is string => Boolean(u));
    if (urls.length === 0 || seen.has(urls[0])) return;
    seen.add(urls[0]);
    tasks.push({ baseName, candidates: [...new Set(urls)] });
  };

  let imageN = 0;
  let thumbN = 0;
  let extraImageN = 0;
  for (const img of ad.images) {
    if (img.kind === 'image') add(`image-${++imageN}`, [img.url, img.resizedUrl]);
    else if (img.kind === 'thumbnail') add(`thumb-${++thumbN}`, [img.url]);
    else if (img.kind === 'card-image') add(`card-${(img.cardIndex ?? 0) + 1}-image`, [img.url, img.resizedUrl]);
    else if (img.kind === 'card-thumbnail') add(`card-${(img.cardIndex ?? 0) + 1}-thumb`, [img.url]);
    else add(`extra-image-${++extraImageN}`, [img.url, img.resizedUrl]);
  }

  let videoN = 0;
  let extraVideoN = 0;
  for (const v of ad.videos) {
    if (v.kind === 'video') add(`video-${++videoN}`, [v.url, v.sdUrl]);
    else if (v.kind === 'card-video') add(`card-${(v.cardIndex ?? 0) + 1}-video`, [v.url, v.sdUrl]);
    else add(`extra-video-${++extraVideoN}`, [v.url, v.sdUrl]);
  }
  return tasks;
}

export interface MediaDownloadResult {
  adLibraryId: string;
  dir: string | null;
  files: string[];
  errors: string[];
}

export async function downloadAdMedia(
  ctx: BrowserContext,
  ad: AdRecord,
  outDirAbs: string,
  options: { images?: boolean; videos?: boolean; skipExisting?: boolean } = {}
): Promise<MediaDownloadResult> {
  const includeImages = options.images !== false;
  const includeVideos = options.videos !== false;
  const tasks = buildMediaTasks(ad).filter((t) => {
    const isVideo = t.baseName.includes('video');
    return isVideo ? includeVideos : includeImages;
  });

  if (tasks.length === 0) {
    return { adLibraryId: ad.libraryId, dir: null, files: [], errors: [] };
  }

  const adDirAbs = path.join(outDirAbs, 'creative', ad.libraryId);
  fs.mkdirSync(adDirAbs, { recursive: true });
  const relDir = path.posix.join('creative', ad.libraryId);
  const files: string[] = [];
  const errors: string[] = [];
  let existingFiles: string[] = [];
  if (options.skipExisting) {
    try {
      existingFiles = fs.readdirSync(adDirAbs);
    } catch {
      existingFiles = [];
    }
  }

  for (const task of tasks) {
    if (options.skipExisting) {
      const existing = existingFiles.find((f) => f.startsWith(`${task.baseName}.`));
      if (existing) {
        try {
          if (fs.statSync(path.join(adDirAbs, existing)).size > 0) {
            files.push(path.posix.join(relDir, existing));
            continue;
          }
        } catch {
          // re-download below
        }
      }
    }
    let saved = false;
    for (const url of task.candidates) {
      try {
        const res = await ctx.request.get(url, {
          timeout: 90000,
          headers: { Referer: 'https://www.facebook.com/' },
        });
        if (!res.ok()) {
          errors.push(`${task.baseName}: HTTP ${res.status()}`);
          continue;
        }
        const ct = res.headers()['content-type'];
        const ext = extFromContentType(ct) || extFromUrl(url) || (task.baseName.includes('video') ? '.mp4' : '.jpg');
        const fileName = `${task.baseName}${ext}`;
        const body = await res.body();
        fs.writeFileSync(path.join(adDirAbs, fileName), body);
        files.push(path.posix.join(relDir, fileName));
        saved = true;
        break;
      } catch (err) {
        errors.push(`${task.baseName}: ${(err as Error).message.split('\n')[0]}`);
      }
    }
    if (!saved && !errors.some((e) => e.startsWith(`${task.baseName}:`))) {
      errors.push(`${task.baseName}: download failed`);
    }
  }

  return {
    adLibraryId: ad.libraryId,
    dir: files.length > 0 ? relDir : null,
    files,
    errors,
  };
}

export function attachMediaResult(ad: AdRecord, result: MediaDownloadResult): void {
  if (result.files.length > 0) {
    ad.creativeDir = result.dir;
    ad.creativeFiles = result.files.map((f) => browserRelative(f));
  }
}

function browserRelative(rel: string): string {
  return rel.replace(/\\/g, '/');
}
