let quietMode = process.env.ADSLY_QUIET === '1' || process.env.ADSLY_QUIET === 'true';

export function setQuiet(value: boolean): void {
  quietMode = value || process.env.ADSLY_QUIET === '1' || process.env.ADSLY_QUIET === 'true';
}

export function log(msg: string): void {
  if (quietMode) return;
  process.stderr.write(`${msg}\n`);
}

export function tsToDate(ts: number | null | undefined): string | null {
  if (!ts) return null;
  return new Date(ts * 1000).toISOString().slice(0, 10);
}

export function daysBetween(startTs: number | null | undefined, endTs: number | null | undefined): number | null {
  if (!startTs || !endTs) return null;
  return Math.max(0, Math.floor((endTs - startTs) / 86400));
}

export function slugify(input: string): string {
  const s = input
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s.slice(0, 60) || 'untitled';
}

export function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return null;
  }
}

export function uniq<T>(arr: T[]): T[] {
  return [...new Set(arr)];
}

export function fmtNum(n: number | null | undefined): string {
  if (n == null) return '';
  return n.toLocaleString('en-US');
}

export function safeJsonParse<T = unknown>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export function csvCell(v: unknown): string {
  if (v == null) return '';
  const s = String(v);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function stripNewlines(s: string): string {
  return s.replace(/\s*\n\s*/g, ' ').replace(/[ \t]+/g, ' ').trim();
}

export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return s.slice(0, max - 1).trimEnd() + '…';
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function parseList(value: string | undefined | null): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}
