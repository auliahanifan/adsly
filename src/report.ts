import type { AdRecord, LandingResult, SearchMeta } from './types.js';
import { csvCell, fmtNum, hostOf, stripNewlines, truncate, uniq } from './util.js';

export interface AdsSummary {
  totalAds: number;
  activeAds: number;
  inactiveAds: number;
  totalVersions: number;
  avgDaysRunning: number | null;
  medianDaysRunning: number | null;
  longestRunningDays: number | null;
  platformCounts: Record<string, number>;
  mediaTypeCounts: Record<string, number>;
  ctaCounts: Record<string, number>;
  advertiserCounts: { pageId: string; name: string; count: number }[];
  landingDomainCounts: Record<string, number>;
  uniqueLandingUrls: number;
  landingsScraped: number;
  landingsFailed: number;
  creativeVideos: number;
  creativeImages: number;
  copyTerms: { term: string; count: number }[];
}

const STOPWORDS = new Set(
  `yang dan di ke dari untuk dengan pada ini itu ada atau juga akan sudah telah lebih bisa dapat tidak bukan dalam adalah sebagai karena jika kalau agar supaya oleh para kami kita saya kamu anda mereka dia nya pun lah kah tapi tetapi namun serta hanya saja masih belum lagi sangat banget semua setiap banyak sedikit baru lama sekarang hari waktu orang bisa harus mau ingin perlu buat bikin pakai tanpa atas bawah luar dalam antara hingga sampai selama ketika saat lalu kemudian terus aja aja dong sih ya yuk coba mari ayo kamu kalian kita
  the and for with this that from your you our are was were will have has had not but all can just get got out now how who what when where why which their them they're it's its at on in to of is be by or as an we us i my me he she his her do does did done more most very much many some any than then there here about into over after before while just like also only even still such other another same each both few own too so up off down again further once
  www com http https id url`.split(/\s+/)
);

export function firstLine(ad: AdRecord): string {
  const lines = ad.body
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const line = lines[0] || ad.title || ad.cards[0]?.title || ad.cards[0]?.body || '';
  return truncate(stripNewlines(line), 160);
}

export function allLandings(ad: AdRecord): LandingResult[] {
  if (ad.landingResults && ad.landingResults.length > 0) return ad.landingResults;
  return ad.landing ? [ad.landing] : [];
}

export function sortByDays(ads: AdRecord[]): AdRecord[] {
  return [...ads].sort((a, b) => (b.daysRunning ?? -1) - (a.daysRunning ?? -1));
}

function median(nums: number[]): number | null {
  if (nums.length === 0) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : Math.round((s[mid - 1] + s[mid]) / 2);
}

function bump(map: Record<string, number>, key: string): void {
  map[key] = (map[key] || 0) + 1;
}

function copyTerms(ads: AdRecord[]): { term: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const ad of ads) {
    const text = [ad.body, ...ad.cards.map((c) => c.body || ''), ad.title || ''].join('\n').toLowerCase();
    const cleaned = text.replace(/https?:\/\/\S+/g, ' ').replace(/[^a-z0-9\u00c0-\u024f\s]/g, ' ');
    for (const w of cleaned.split(/\s+/)) {
      if (w.length < 4 || STOPWORDS.has(w) || /^\d+$/.test(w)) continue;
      counts.set(w, (counts.get(w) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 15)
    .map(([term, count]) => ({ term, count }));
}

export function computeSummary(ads: AdRecord[]): AdsSummary {
  const platformCounts: Record<string, number> = {};
  const mediaTypeCounts: Record<string, number> = {};
  const ctaCounts: Record<string, number> = {};
  const landingDomainCounts: Record<string, number> = {};
  const advertiserMap = new Map<string, { pageId: string; name: string; count: number }>();
  const days: number[] = [];
  const landingOk = new Map<string, boolean>();
  let creativeVideos = 0;
  let creativeImages = 0;

  for (const ad of ads) {
    if (ad.daysRunning != null) days.push(ad.daysRunning);
    for (const p of ad.platforms) bump(platformCounts, p);
    bump(mediaTypeCounts, ad.mediaType);
    bump(ctaCounts, ad.ctaText || '(none)');
    const adv = advertiserMap.get(ad.pageId) || { pageId: ad.pageId, name: ad.pageName, count: 0 };
    adv.count++;
    advertiserMap.set(ad.pageId, adv);
    if (ad.linkDomain) bump(landingDomainCounts, ad.linkDomain);
    for (const l of allLandings(ad)) landingOk.set(l.url, Boolean(l.ok));
    for (const f of ad.creativeFiles || []) {
      if (/\.(mp4|webm|mov)$/i.test(f)) creativeVideos++;
      else creativeImages++;
    }
  }

  const landingUrls = new Set(landingOk.keys());
  const landingsScraped = [...landingOk.values()].filter(Boolean).length;
  const landingsFailed = landingOk.size - landingsScraped;
  const sortedDays = days;
  return {
    totalAds: ads.length,
    activeAds: ads.filter((a) => a.isActive).length,
    inactiveAds: ads.filter((a) => !a.isActive).length,
    totalVersions: ads.reduce((sum, a) => sum + (a.versionsCount || 1), 0),
    avgDaysRunning: days.length ? Math.round(days.reduce((a, b) => a + b, 0) / days.length) : null,
    medianDaysRunning: median(sortedDays),
    longestRunningDays: days.length ? Math.max(...days) : null,
    platformCounts,
    mediaTypeCounts,
    ctaCounts,
    advertiserCounts: [...advertiserMap.values()].sort((a, b) => b.count - a.count),
    landingDomainCounts,
    uniqueLandingUrls: landingUrls.size,
    landingsScraped,
    landingsFailed,
    creativeVideos,
    creativeImages,
    copyTerms: copyTerms(ads),
  };
}

function place(p: string): string {
  return p.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function primaryPrice(l: LandingResult | null | undefined): string {
  if (!l) return '';
  const product = l.products.find((p) => p.price);
  if (product) return `${product.currency ? product.currency + ' ' : ''}${product.price}`;
  return l.prices.slice(0, 3).join(' · ');
}

function pixelLine(l: LandingResult): string {
  const bits: string[] = [];
  if (l.pixels.facebook.length) bits.push(`Meta ${l.pixels.facebook.join(', ')}`);
  if (l.pixels.ga.length) bits.push(`GA ${l.pixels.ga.join(', ')}`);
  if (l.pixels.gtm.length) bits.push(`GTM ${l.pixels.gtm.join(', ')}`);
  if (l.pixels.tiktok.length) bits.push(`TikTok ${l.pixels.tiktok.join(', ')}`);
  if (l.pixels.other.length) bits.push(l.pixels.other.slice(0, 4).join(', '));
  return bits.join(' · ');
}

function landingLine(l: LandingResult): string {
  if (!l.ok) return `failed (${l.error || `HTTP ${l.status ?? '?'}`}) — ${l.url}`;
  const title = l.title || l.h1[0] || '(untitled)';
  const price = primaryPrice(l);
  const bits = [`[${truncate(stripNewlines(title), 90)}](${l.finalUrl || l.url})`];
  if (price) bits.push(`price: ${price}`);
  if (l.screenshot) bits.push(`screenshot: \`${l.screenshot}\``);
  return bits.join(' · ');
}

function mdLink(url: string, text?: string): string {
  const t = (text || url).replace(/[[\]]/g, '');
  return `[${truncate(stripNewlines(t), 80)}](${url.replace(/\)/g, '%29')})`;
}

function detailsLine(ad: AdRecord): string | null {
  const d = ad.details;
  if (!d) return null;
  const bits: string[] = [];
  if (d.euReach != null) bits.push(`EU reach ${fmtNum(d.euReach)}`);
  if (d.brReach != null) bits.push(`BR reach ${fmtNum(d.brReach)}`);
  if (d.payerBeneficiary.length) {
    const p = d.payerBeneficiary[0];
    bits.push(`payer: ${p.payer || '?'}${p.beneficiary && p.beneficiary !== p.payer ? ` / beneficiary: ${p.beneficiary}` : ''}`);
  }
  if (d.violationTypes.length) bits.push(`violations: ${d.violationTypes.join(', ')}`);
  return bits.length ? bits.join(' · ') : null;
}

export function formatAdBlock(ad: AdRecord, index: number): string {
  const out: string[] = [];
  out.push(`## ${index}. ${ad.pageName} — ${ad.daysRunning ?? '?'} days running`);
  out.push('');
  const metaBits = [
    `**Library ID:** ${ad.libraryId}`,
    mdLink(ad.adLibraryUrl, 'Ad Library'),
  ];
  if (ad.versionsCount > 1) metaBits.push(`${ad.versionsCount} versions`);
  out.push(`- ${metaBits.join(' · ')}`);
  out.push(
    `- **Status:** ${ad.isActive ? 'Active' : 'Inactive'} · **Started:** ${ad.startDate ?? '?'}${
      !ad.isActive && ad.endDate ? ` · **Ended:** ${ad.endDate}` : ''
    } · **Days:** ${ad.daysRunning ?? '?'}`
  );
  out.push(
    `- **Platforms:** ${ad.platforms.length ? ad.platforms.map(place).join(', ') : '—'} · **Format:** ${
      ad.displayFormat ?? ad.mediaType
    } (${ad.mediaType})`
  );
  if (ad.ctaText || ad.linkUrl) {
    const link = ad.linkUrl ? ` → ${ad.linkDomain ? `**${ad.linkDomain}** ` : ''}(${ad.linkUrl})` : '';
    out.push(`- **CTA:** ${ad.ctaText ?? '—'}${link}`);
  }
  if (ad.linkDescription) out.push(`- **Link description:** ${stripNewlines(ad.linkDescription)}`);
  const dl = detailsLine(ad);
  if (dl) out.push(`- **Transparency:** ${dl}`);
  for (const l of allLandings(ad)) out.push(`- **Landing:** ${landingLine(l)}`);
  if (ad.creativeDir) out.push(`- **Creative:** \`${ad.creativeDir}/\` (${ad.creativeFiles?.length ?? 0} files)`);
  out.push('');
  out.push('**Copy**');
  out.push('');
  for (const line of (ad.body || '_(no copy text)_').split('\n')) out.push(`> ${line}`);
  out.push('');

  if (ad.cards.length > 0) {
    out.push('**Cards**');
    out.push('');
    ad.cards.forEach((c, i) => {
      const bits: string[] = [];
      if (c.title) bits.push(`**${stripNewlines(c.title)}**`);
      if (c.body) bits.push(stripNewlines(c.body));
      const linkBits: string[] = [];
      if (c.ctaText) linkBits.push(c.ctaText);
      if (c.linkUrl) linkBits.push(c.linkUrl);
      if (linkBits.length) bits.push(linkBits.join(' → '));
      out.push(`${i + 1}. ${bits.join(' — ')}`);
    });
    out.push('');
  }
  return out.join('\n');
}

export function buildAdsCsv(ads: AdRecord[]): string {
  const headers = [
    'libraryId',
    'advertiser',
    'pageId',
    'isActive',
    'startDate',
    'endDate',
    'daysRunning',
    'versionsCount',
    'platforms',
    'mediaType',
    'displayFormat',
    'ctaText',
    'ctaType',
    'linkDomain',
    'linkUrl',
    'title',
    'body',
    'landingTitle',
    'landingFinalUrl',
    'landingPrice',
    'euReach',
    'payer',
    'screenshot',
    'creativeDir',
    'adLibraryUrl',
  ];
  const rows = [headers.join(',')];
  for (const ad of sortByDays(ads)) {
    const landing = allLandings(ad).find((l) => l.ok) || allLandings(ad)[0] || null;
    const payer = ad.details?.payerBeneficiary?.[0]?.payer || '';
    const row = [
      ad.libraryId,
      ad.pageName,
      ad.pageId,
      ad.isActive ? 'active' : 'inactive',
      ad.startDate,
      ad.endDate,
      ad.daysRunning,
      ad.versionsCount,
      ad.platforms.join(';'),
      ad.mediaType,
      ad.displayFormat,
      ad.ctaText,
      ad.ctaType,
      ad.linkDomain,
      ad.linkUrl,
      ad.title,
      ad.body,
      landing?.title,
      landing?.finalUrl || landing?.url,
      primaryPrice(landing),
      ad.details?.euReach,
      payer,
      landing?.screenshot,
      ad.creativeDir,
      ad.adLibraryUrl,
    ];
    rows.push(row.map(csvCell).join(','));
  }
  return rows.join('\n') + '\n';
}

export function buildAdsMarkdown(meta: SearchMeta, ads: AdRecord[]): string {
  const s = meta.summary as unknown as AdsSummary | undefined;
  const out: string[] = [];
  out.push(`# ${meta.title}`);
  out.push('');
  const filterBits: string[] = [
    `Country: ${meta.filters.country}`,
    `Status: ${meta.filters.status}`,
    `Media: ${meta.filters.media}`,
    `Platforms: ${meta.filters.platforms.length ? meta.filters.platforms.join(', ') : 'all'}`,
  ];
  if (meta.filters.startFrom) filterBits.push(`Started from: ${meta.filters.startFrom}`);
  if (meta.filters.startTo) filterBits.push(`Started to: ${meta.filters.startTo}`);
  out.push(`_${filterBits.join(' · ')}_`);
  out.push('');
  if (meta.advertiser) {
    const a = meta.advertiser;
    out.push(
      `**Advertiser:** ${a.name} (page ${a.pageId})${a.category ? ` · ${a.category}` : ''}${
        a.likes != null ? ` · ${fmtNum(a.likes)} likes` : ''
      }`
    );
    out.push('');
  }
  const countBits = [
    `${ads.length} ads`,
    meta.totalResultsText ? `${meta.totalResultsText} reported` : null,
    s ? `${s.activeAds} active / ${s.inactiveAds} inactive` : null,
    s?.longestRunningDays != null ? `longest running ${s.longestRunningDays} days` : null,
    `generated ${meta.createdAt}`,
  ].filter(Boolean);
  out.push(`_${countBits.join(' · ')}_`);
  out.push('');
  for (const notice of meta.notices) out.push(`> Note: ${notice}\n`);
  out.push('---');
  out.push('');
  sortByDays(ads).forEach((ad, i) => {
    out.push(formatAdBlock(ad, i + 1));
    out.push('---');
    out.push('');
  });
  return out.join('\n').trimEnd() + '\n';
}

function esc(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

export function buildTeardownReport(meta: SearchMeta, ads: AdRecord[]): string {
  const s = computeSummary(ads);
  const sorted = sortByDays(ads);
  const adv = meta.advertiser;
  const out: string[] = [];
  const titleName = adv?.name || meta.title;
  out.push(`# ${titleName} — Meta Ad Library teardown`);
  out.push('');
  out.push(
    `Generated ${meta.createdAt} · Country ${meta.filters.country} · Status ${meta.filters.status} · Media ${meta.filters.media} · Platforms ${
      meta.filters.platforms.length ? meta.filters.platforms.join(', ') : 'all'
    }`
  );
  out.push('');
  if (adv) {
    const bits = [`**Advertiser:** ${adv.name}`, `page ID ${adv.pageId}`];
    if (adv.category) bits.push(adv.category);
    if (adv.likes != null) bits.push(`${fmtNum(adv.likes)} page likes`);
    if (adv.igUsername) bits.push(`IG @${adv.igUsername}${adv.igFollowers != null ? ` (${fmtNum(adv.igFollowers)})` : ''}`);
    out.push(bits.join(' · '));
    out.push('');
  }
  for (const notice of meta.notices) out.push(`> ${notice}`);
  if (meta.notices.length) out.push('');

  out.push('## Key numbers');
  out.push('');
  out.push('| Metric | Value |');
  out.push('| --- | --- |');
  out.push(`| Ads analyzed | ${s.totalAds}${meta.totalResultsText ? ` (${meta.totalResultsText} reported by Ad Library)` : ''} |`);
  out.push(`| Active / inactive | ${s.activeAds} active · ${s.inactiveAds} inactive |`);
  out.push(`| Ad versions (collation count) | ${s.totalVersions} |`);
  out.push(`| Longest running | ${s.longestRunningDays ?? '—'} days |`);
  out.push(`| Average / median days running | ${s.avgDaysRunning ?? '—'} / ${s.medianDaysRunning ?? '—'} days |`);
  out.push(`| Unique landing URLs | ${s.uniqueLandingUrls} |`);
  out.push(`| Landings scraped / failed | ${s.landingsScraped} / ${s.landingsFailed} |`);
  out.push(`| Creatives downloaded | ${s.creativeVideos} videos · ${s.creativeImages} images |`);
  out.push('');

  out.push('## Top long-running ads');
  out.push('');
  out.push('| # | Days | Started | Format | CTA | Hook (first line) | Library ID |');
  out.push('| --- | --- | --- | --- | --- | --- | --- |');
  sorted.slice(0, 12).forEach((ad, i) => {
    out.push(
      `| ${i + 1} | ${ad.daysRunning ?? '—'} | ${ad.startDate ?? '—'} | ${esc(ad.mediaType)} | ${esc(ad.ctaText || '—')} | ${esc(
        firstLine(ad) || '—'
      )} | ${ad.libraryId} |`
    );
  });
  out.push('');

  out.push('## Swipe file — copy from longest-running ads');
  out.push('');
  sorted.slice(0, 10).forEach((ad, i) => {
    out.push(
      `### ${i + 1}. ${ad.pageName} · ${ad.daysRunning ?? '?'} days · ${ad.mediaType}${
        ad.ctaText ? ` · ${ad.ctaText}` : ''
      } · ID ${ad.libraryId}`
    );
    out.push('');
    for (const line of (ad.body || '_(no copy text)_').split('\n')) out.push(`> ${line}`);
    out.push('');
    if (ad.cards.length > 0) {
      ad.cards.forEach((c, ci) => {
        const bits = [c.title ? `**${stripNewlines(c.title)}**` : null, c.body ? stripNewlines(c.body) : null]
          .filter(Boolean)
          .join(' — ');
        if (bits) out.push(`${ci + 1}. ${bits}`);
      });
      out.push('');
    }
    const linkBits: string[] = [];
    if (ad.ctaText) linkBits.push(`**CTA:** ${ad.ctaText}`);
    if (ad.linkUrl) linkBits.push(`**Link:** ${ad.linkUrl}`);
    if (linkBits.length) out.push(linkBits.join(' · '));
    const landing = allLandings(ad)[0];
    if (landing) out.push(`**Landing:** ${landingLine(landing)}`);
    if (ad.versionsCount > 1) out.push(`**Versions:** ${ad.versionsCount}`);
    out.push('');
  });

  out.push('## Creative mix');
  out.push('');
  out.push('| Format | Ads | Share |');
  out.push('| --- | --- | --- |');
  for (const [k, v] of Object.entries(s.mediaTypeCounts).sort((a, b) => b[1] - a[1])) {
    out.push(`| ${place(k)} | ${v} | ${s.totalAds ? Math.round((v / s.totalAds) * 100) : 0}% |`);
  }
  out.push('');

  out.push('## Platforms');
  out.push('');
  out.push('| Platform | Ads |');
  out.push('| --- | --- |');
  for (const [k, v] of Object.entries(s.platformCounts).sort((a, b) => b[1] - a[1])) out.push(`| ${place(k)} | ${v} |`);
  out.push('');

  out.push('## Calls to action');
  out.push('');
  out.push('| CTA | Ads |');
  out.push('| --- | --- |');
  for (const [k, v] of Object.entries(s.ctaCounts).sort((a, b) => b[1] - a[1])) out.push(`| ${esc(k)} | ${v} |`);
  out.push('');

  if (s.advertiserCounts.length > 1) {
    out.push('## Advertisers in results');
    out.push('');
    out.push('| Advertiser | Page ID | Ads |');
    out.push('| --- | --- | --- |');
    for (const a of s.advertiserCounts.slice(0, 15)) out.push(`| ${esc(a.name)} | ${a.pageId} | ${a.count} |`);
    out.push('');
  }

  const uniqueLandings = new Map<string, LandingResult>();
  for (const ad of ads) for (const l of allLandings(ad)) if (!uniqueLandings.has(l.url)) uniqueLandings.set(l.url, l);
  if (uniqueLandings.size > 0) {
    out.push('## Landing pages & offers');
    out.push('');
    out.push('| Domain | Title | Price / offers | Tracking | Screenshot | URL |');
    out.push('| --- | --- | --- | --- | --- | --- |');
    for (const l of uniqueLandings.values()) {
      const dom = hostOf(l.finalUrl || l.url) || '—';
      const title = l.ok ? esc(truncate(stripNewlines(l.title || l.h1[0] || '—'), 70)) : `FAILED: ${esc(l.error || String(l.status ?? ''))}`;
      const price = esc(primaryPrice(l) || '—');
      const track = esc(pixelLine(l) || '—');
      const shot = l.screenshot ? `\`${l.screenshot}\`` : '—';
      out.push(`| ${dom} | ${title} | ${price} | ${track} | ${shot} | ${esc(l.finalUrl || l.url)} |`);
    }
    out.push('');
  }

  if (s.copyTerms.length > 0) {
    out.push('## Copy themes — frequent terms');
    out.push('');
    out.push(s.copyTerms.map((t) => `\`${t.term}\` (${t.count})`).join(' · '));
    out.push('');
  }

  out.push('## Files');
  out.push('');
  out.push('- `ads.json` — full structured data, AI-ready');
  out.push('- `ads.csv` — one row per ad');
  out.push('- `ads.md` — full ad-by-ad swipe file');
  out.push('- `report.md` — this teardown');
  if (s.creativeVideos + s.creativeImages > 0) out.push('- `creative/<libraryId>/` — downloaded videos, images, thumbnails');
  if (uniqueLandings.size > 0) out.push('- `landing/` — landing page JSON data is inside `ads.json`; screenshots are `landing/*.jpg`');
  out.push('');

  out.push('## Notes');
  out.push('');
  out.push('- Meta groups near-identical ads into collations; Ad Library shows one representative and reports how many versions exist (`versionsCount`).');
  out.push('- EU transparency fields (reach, payer, targeted countries) only exist for ads that target EU audiences.');
  out.push('- Landing pages are fetched automatically and may block bots, redirect, or show different content than a real visitor sees.');
  out.push('- Sponsored labeling, active status, and counts reflect the Ad Library at scrape time.');
  out.push('');
  return out.join('\n').trimEnd() + '\n';
}

export { uniq };
