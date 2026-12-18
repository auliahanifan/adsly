export interface MediaImage {
  url: string;
  resizedUrl: string | null;
  kind: 'image' | 'thumbnail' | 'card-image' | 'card-thumbnail' | 'extra-image';
  cardIndex?: number;
}

export interface VideoItem {
  url: string;
  sdUrl: string | null;
  previewUrl: string | null;
  kind: 'video' | 'card-video' | 'extra-video';
  cardIndex?: number;
}

export interface AdCard {
  title: string | null;
  body: string | null;
  caption: string | null;
  linkUrl: string | null;
  linkDescription: string | null;
  ctaText: string | null;
  ctaType: string | null;
  imageUrl: string | null;
  videoUrl: string | null;
  videoPreviewUrl: string | null;
}

export interface AdDetails {
  pageInfo: {
    page_name?: string;
    page_id?: string;
    page_category?: string;
    likes?: number | null;
    ig_username?: string | null;
    ig_followers?: number | null;
    ig_verification?: boolean | null;
    page_verification?: string | null;
    page_profile_uri?: string | null;
    page_alias?: string | null;
  } | null;
  pageAbout: string | null;
  payerBeneficiary: { payer: string; beneficiary: string }[];
  targetsEu: boolean | null;
  isAdTakenDown: boolean | null;
  violationTypes: string[];
  euReach: number | null;
  brReach: number | null;
  ukReach: number | null;
  euCountries: string[];
  raw: unknown;
}

export interface LandingCta {
  text: string;
  href: string;
  kind: 'whatsapp' | 'checkout' | 'contact' | 'social' | 'other';
}

export interface LandingResult {
  url: string;
  finalUrl: string | null;
  status: number | null;
  ok: boolean;
  error?: string;
  title: string | null;
  metaDescription: string | null;
  ogTitle: string | null;
  ogDescription: string | null;
  ogImage: string | null;
  canonical: string | null;
  language: string | null;
  h1: string[];
  h2: string[];
  h3: string[];
  text: string;
  ctas: LandingCta[];
  links: { text: string; href: string }[];
  contactLinks: string[];
  checkoutLinks: string[];
  socialLinks: string[];
  forms: { action: string | null; method: string | null; fields: string[] }[];
  pixels: {
    facebook: string[];
    ga: string[];
    gtm: string[];
    tiktok: string[];
    other: string[];
  };
  prices: string[];
  products: { name: string | null; price: string | null; currency: string | null }[];
  scriptsCount: number;
  imagesCount: number;
  screenshot: string | null;
  scrapedAt: string;
}

export interface AdRecord {
  libraryId: string;
  collationId: string | null;
  versionsCount: number;
  isActive: boolean;
  pageId: string;
  pageName: string;
  pageUrl: string | null;
  pageCategories: string[];
  pageLikeCount: number | null;
  startDate: string | null;
  startTimestamp: number | null;
  endDate: string | null;
  endTimestamp: number | null;
  daysRunning: number | null;
  platforms: string[];
  displayFormat: string | null;
  mediaType: 'video' | 'image' | 'carousel' | 'text';
  body: string;
  title: string | null;
  caption: string | null;
  ctaText: string | null;
  ctaType: string | null;
  linkUrl: string | null;
  linkDescription: string | null;
  linkDomain: string | null;
  images: MediaImage[];
  videos: VideoItem[];
  cards: AdCard[];
  extraLinks: string[];
  reachEstimate: string | null;
  impressionsText: string | null;
  spend: number | null;
  currency: string | null;
  transparencyByLocationEligible: boolean;
  adLibraryUrl: string;
  details?: AdDetails | null;
  landing?: LandingResult | null;
  landingResults?: LandingResult[];
  creativeDir?: string | null;
  creativeFiles?: string[];
  raw: unknown;
}

export interface PageSuggestion {
  pageId: string;
  name: string;
  category: string | null;
  likes: number | null;
  igUsername: string | null;
  igFollowers: number | null;
  verification: string | null;
  image: string | null;
}

export interface Filters {
  country: string;
  status: 'active' | 'inactive' | 'all';
  media: 'all' | 'video' | 'image';
  platforms: string[];
  startFrom?: string | null;
  startTo?: string | null;
}

export interface SearchMeta {
  tool?: string;
  toolVersion?: string;
  schemaVersion?: number;
  title: string;
  command: 'search' | 'advertiser' | 'teardown' | 'ad';
  query: string | null;
  filters: Filters;
  createdAt: string;
  sourceUrls: string[];
  totalResultsText: string | null;
  notices: string[];
  advertiser?: PageSuggestion | null;
  advertiserCandidates?: PageSuggestion[];
  adsCount: number;
  versionsCount?: number;
  summary?: Record<string, unknown>;
}
