import type { AdCard, AdDetails, AdRecord, MediaImage, VideoItem } from './types.js';
import { hostOf, tsToDate } from './util.js';

export function friendlyName(postData: string | null): string | null {
  if (!postData) return null;
  try {
    return new URLSearchParams(postData).get('fb_api_req_friendly_name');
  } catch {
    return null;
  }
}

export function requestVars(postData: string | null): Record<string, any> | null {
  if (!postData) return null;
  try {
    const raw = new URLSearchParams(postData).get('variables');
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function isGraphqlResponse(url: string): boolean {
  return url.includes('/api/graphql');
}

export function extractSearchConnection(json: any): { ads: any[]; hasNextPage: boolean | null } | null {
  const conn = json?.data?.ad_library_main?.search_results_connection;
  if (!conn) return null;
  const ads: any[] = [];
  for (const edge of conn.edges || []) {
    for (const ad of edge?.node?.collated_results || []) ads.push(ad);
  }
  return { ads, hasNextPage: conn.page_info?.has_next_page ?? null };
}

export function extractDetails(json: any): any | null {
  return json?.data?.ad_library_main?.ad_details ?? null;
}

export function extractTypeaheadPages(json: any): any[] {
  return json?.data?.ad_library_main?.typeahead_suggestions?.page_results ?? [];
}

function str(v: unknown): string | null {
  if (typeof v === 'string') return v.trim() || null;
  return null;
}

function pushImage(list: MediaImage[], seen: Set<string>, url: string | null | undefined, resizedUrl: string | null | undefined, kind: MediaImage['kind'], cardIndex?: number): void {
  const u = str(url) || str(resizedUrl);
  if (!u || seen.has(u)) return;
  seen.add(u);
  const item: MediaImage = { url: u, resizedUrl: str(resizedUrl), kind };
  if (cardIndex != null) item.cardIndex = cardIndex;
  list.push(item);
}

function pushVideo(list: VideoItem[], seen: Set<string>, v: any, kind: VideoItem['kind'], cardIndex?: number): void {
  if (!v) return;
  const url = str(v.video_hd_url) || str(v.video_sd_url) || '';
  const sdUrl = str(v.video_sd_url);
  if (!url) return;
  const key = `${url}|${sdUrl ?? ''}`;
  if (seen.has(key)) return;
  seen.add(key);
  const item: VideoItem = {
    url,
    sdUrl: sdUrl && sdUrl !== url ? sdUrl : null,
    previewUrl: str(v.video_preview_image_url),
    kind,
  };
  if (cardIndex != null) item.cardIndex = cardIndex;
  list.push(item);
}

function deriveMediaType(displayFormat: string | null, images: MediaImage[], videos: VideoItem[], cards: AdCard[]): AdRecord['mediaType'] {
  const fmt = (displayFormat || '').toUpperCase();
  if (fmt.includes('VIDEO') || videos.length > 0) return 'video';
  if (fmt.includes('CAROUSEL') || fmt.includes('MULTI') || cards.length > 1) return 'carousel';
  if (fmt.includes('IMAGE') || images.length > 0) return 'image';
  return 'text';
}

export function normalizeAd(raw: any, nowMs: number): AdRecord {
  const s = raw?.snapshot || {};
  const startTs: number | null = raw?.start_date ?? null;
  const endTs: number | null = raw?.end_date ?? null;
  const isActive = Boolean(raw?.is_active);
  const nowSec = Math.floor(nowMs / 1000);

  let daysRunning: number | null = null;
  if (startTs) {
    if (isActive) daysRunning = Math.max(0, Math.floor((nowSec - startTs) / 86400));
    else if (endTs) daysRunning = Math.max(0, Math.floor((endTs - startTs) / 86400));
  }

  const images: MediaImage[] = [];
  const imageSeen = new Set<string>();
  for (const img of s.images || []) {
    pushImage(images, imageSeen, img.original_image_url, img.resized_image_url, 'image');
  }

  const videos: VideoItem[] = [];
  const videoSeen = new Set<string>();
  for (const v of s.videos || []) {
    pushVideo(videos, videoSeen, v, 'video');
    if (v.video_preview_image_url) {
      pushImage(images, imageSeen, v.video_preview_image_url, null, 'thumbnail');
    }
  }

  const cards: AdCard[] = [];
  (s.cards || []).forEach((c: any, i: number) => {
    const card: AdCard = {
      title: str(c.title),
      body: str(c.body),
      caption: str(c.caption),
      linkUrl: str(c.link_url),
      linkDescription: str(c.link_description),
      ctaText: str(c.cta_text),
      ctaType: str(c.cta_type),
      imageUrl: str(c.original_image_url) || str(c.resized_image_url),
      videoUrl: str(c.video_hd_url) || str(c.video_sd_url),
      videoPreviewUrl: str(c.video_preview_image_url),
    };
    cards.push(card);
    if (card.imageUrl) pushImage(images, imageSeen, card.imageUrl, str(c.resized_image_url), 'card-image', i);
    if (card.videoUrl) {
      pushVideo(videos, videoSeen, c, 'card-video', i);
      if (card.videoPreviewUrl) pushImage(images, imageSeen, card.videoPreviewUrl, null, 'card-thumbnail', i);
    }
  });

  for (const img of s.extra_images || []) {
    if (typeof img === 'string') pushImage(images, imageSeen, img, null, 'extra-image');
    else if (img && typeof img === 'object') {
      const nested = img.image ?? img;
      pushImage(images, imageSeen, nested.original_image_url || nested.url, nested.resized_image_url, 'extra-image');
    }
  }
  for (const v of s.extra_videos || []) {
    if (typeof v === 'string') {
      const item: VideoItem = { url: v, sdUrl: null, previewUrl: null, kind: 'extra-video' };
      if (!videoSeen.has(`${v}|`)) {
        videoSeen.add(`${v}|`);
        videos.push(item);
      }
    } else if (v && typeof v === 'object') {
      pushVideo(videos, videoSeen, v, 'extra-video');
    }
  }

  const extraLinks: string[] = [];
  for (const l of s.extra_links || []) {
    const url = typeof l === 'string' ? l : l?.link_url || l?.url;
    if (typeof url === 'string' && /^https?:\/\//i.test(url)) extraLinks.push(url);
  }

  const linkUrl: string | null =
    str(s.link_url) || cards.find((c) => c.linkUrl)?.linkUrl || extraLinks[0] || null;
  const displayFormat: string | null = str(s.display_format);
  const mediaType = deriveMediaType(displayFormat, images, videos, cards);

  const reach = raw?.reach_estimate;
  const reachEstimate = reach == null ? null : typeof reach === 'string' ? reach : JSON.stringify(reach);

  return {
    libraryId: String(raw?.ad_archive_id ?? ''),
    collationId: raw?.collation_id != null ? String(raw.collation_id) : null,
    versionsCount: Number(raw?.collation_count ?? 1) || 1,
    isActive,
    pageId: String(raw?.page_id ?? s.page_id ?? ''),
    pageName: str(s.page_name) || str(raw?.page_name) || '(unknown advertiser)',
    pageUrl: str(s.page_profile_uri),
    pageCategories: Array.isArray(s.page_categories) ? s.page_categories.filter((x: unknown) => typeof x === 'string') : [],
    pageLikeCount: typeof s.page_like_count === 'number' ? s.page_like_count : null,
    startDate: tsToDate(startTs),
    startTimestamp: startTs,
    endDate: tsToDate(endTs),
    endTimestamp: endTs,
    daysRunning,
    platforms: Array.isArray(raw?.publisher_platform)
      ? raw.publisher_platform.map((p: string) => String(p).toLowerCase())
      : [],
    displayFormat,
    mediaType,
    body: str(s.body?.text) || '',
    title: str(s.title),
    caption: str(s.caption),
    ctaText: str(s.cta_text),
    ctaType: str(s.cta_type),
    linkUrl,
    linkDescription: str(s.link_description),
    linkDomain: str(s.caption) || hostOf(linkUrl),
    images,
    videos,
    cards,
    extraLinks: [...new Set(extraLinks)],
    reachEstimate,
    impressionsText: str(raw?.impressions_with_index?.impressions_text),
    spend: typeof raw?.spend === 'number' ? raw.spend : null,
    currency: str(raw?.currency),
    transparencyByLocationEligible: Boolean(raw?.is_transparency_by_location_eligible),
    adLibraryUrl: `https://www.facebook.com/ads/library/?id=${raw?.ad_archive_id ?? ''}`,
    raw,
  };
}

export function normalizeDetails(det: any): AdDetails {
  const t = det?.transparency_by_location || {};
  const eu = t.eu_transparency || null;
  const br = t.br_transparency || null;
  const uk = t.uk_transparency || null;
  const payers = det?.aaa_info?.payer_beneficiary_data;
  return {
    pageInfo: det?.advertiser?.ad_library_page_info?.page_info ?? null,
    pageAbout: str(det?.advertiser?.page?.about?.text),
    payerBeneficiary: Array.isArray(payers)
      ? payers
          .map((p: any) => ({ payer: String(p?.payer ?? ''), beneficiary: String(p?.beneficiary ?? '') }))
          .filter((p: { payer: string; beneficiary: string }) => p.payer || p.beneficiary)
      : [],
    targetsEu: typeof det?.aaa_info?.targets_eu === 'boolean' ? det.aaa_info.targets_eu : null,
    isAdTakenDown: typeof det?.aaa_info?.is_ad_taken_down === 'boolean' ? det.aaa_info.is_ad_taken_down : null,
    violationTypes: Array.isArray(det?.violation_types) ? det.violation_types : [],
    euReach: typeof eu?.eu_total_reach === 'number' ? eu.eu_total_reach : null,
    brReach: typeof br?.total_reach === 'number' ? br.total_reach : null,
    ukReach: typeof uk?.total_reach === 'number' ? uk.total_reach : typeof uk?.uk_total_reach === 'number' ? uk.uk_total_reach : null,
    euCountries: Array.isArray(eu?.location_audience)
      ? eu.location_audience.map((x: any) => x?.name).filter((x: unknown): x is string => typeof x === 'string')
      : [],
    raw: det,
  };
}

export function normalizeSuggestion(p: any): import('./types.js').PageSuggestion {
  return {
    pageId: String(p?.page_id ?? ''),
    name: str(p?.name) || '(unknown)',
    category: str(p?.category),
    likes: typeof p?.likes === 'number' ? p.likes : null,
    igUsername: str(p?.ig_username),
    igFollowers: typeof p?.ig_followers === 'number' ? p.ig_followers : null,
    verification: str(p?.verification),
    image: str(p?.image_uri),
  };
}
