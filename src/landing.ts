import path from 'node:path';
import fs from 'node:fs';
import type { BrowserContext } from 'playwright';
import type { AdRecord, LandingCta, LandingResult } from './types.js';
import { mapLimit, safeJsonParse, slugify, uniq } from './util.js';

interface ProductOffer {
  name: string | null;
  price: string | null;
  currency: string | null;
}

function extractProductsFromJsonLd(jsonLdList: string[]): ProductOffer[] {
  const products: ProductOffer[] = [];
  const seen = new Set<string>();
  const push = (name: string | null, offers: any): void => {
    const offerList = Array.isArray(offers) ? offers : offers ? [offers] : [];
    for (const off of offerList) {
      if (!off || typeof off !== 'object') continue;
      const price = off.price ?? off.lowPrice ?? off.highPrice ?? off.priceSpecification?.price;
      const currency = off.priceCurrency ?? off.priceSpecification?.priceCurrency ?? null;
      if (price == null) continue;
      const key = `${name ?? ''}|${price}|${currency ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      products.push({
        name: typeof name === 'string' ? name.trim().slice(0, 160) : null,
        price: String(price),
        currency: currency != null ? String(currency) : null,
      });
    }
  };

  const walk = (o: any): void => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) {
      o.forEach(walk);
      return;
    }
    const type = o['@type'];
    const types = Array.isArray(type) ? type.map(String) : type ? [String(type)] : [];
    if (types.some((t) => /product/i.test(t))) {
      push(typeof o.name === 'string' ? o.name : null, o.offers);
    } else if (types.some((t) => /^offer$/i.test(t))) {
      push(typeof o.itemOffered?.name === 'string' ? o.itemOffered.name : null, o);
    }
    for (const k of Object.keys(o)) {
      if (k === 'offers' && types.some((t) => /product/i.test(t))) continue;
      walk(o[k]);
    }
  };

  for (const raw of jsonLdList) {
    const parsed = safeJsonParse<any>(raw);
    if (parsed) walk(parsed);
  }
  return products.slice(0, 15);
}

function classifyLink(href: string, text: string): LandingCta['kind'] {
  const h = href.toLowerCase();
  if (/wa\.me|api\.whatsapp\.com|whatsapp\.com|whatsapp:|t\.me\/|telegram|line\.me\/|m\.me\//.test(h)) return 'whatsapp';
  if (
    /(shopee\.|tokopedia\.|lazada\.|blibli\.|bukalapak\.|olx\.co\.id|tiktok\.com\/shop|amazon\.|amzn\.|shopify\.com|etsy\.com)/.test(h) ||
    /\/(cart|checkout|order|orders|pay|payment|purchase|buy|beli|keranjang|bayar)(\/|$|\?)/.test(h) ||
    /(checkout|cart|order|purchase|payment|bayar|keranjang)/.test(text.toLowerCase())
  ) {
    return 'checkout';
  }
  if (/^(mailto:|tel:)/.test(h)) return 'contact';
  if (/(facebook\.com|instagram\.com|tiktok\.com|youtube\.com|x\.com|twitter\.com|linkedin\.com|pinterest\.|threads\.(net|com)|line\.me)/.test(h)) return 'social';
  return 'other';
}

function extractBrowserData() {
  const uniq = <T,>(arr: T[]): T[] => Array.from(new Set(arr));
  const clean = (s: string | null | undefined): string => (s || '').replace(/[ \t]+/g, ' ').trim();
  const meta = (sel: string): string | null => {
    const el = document.querySelector(sel);
    const c = el?.getAttribute('content');
    return c ? c.trim() : null;
  };
  const texts = (sel: string, max: number): string[] => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll(sel))) {
      const t = clean((el as HTMLElement).innerText);
      if (t && !seen.has(t)) {
        seen.add(t);
        out.push(t.slice(0, 300));
        if (out.length >= max) break;
      }
    }
    return out;
  };

  const anchors = Array.from(document.querySelectorAll('a[href]')) as HTMLAnchorElement[];
  const links: { text: string; href: string }[] = [];
  const linkSeen = new Set<string>();
  const contactLinks: string[] = [];
  const checkoutLinks: string[] = [];
  const socialLinks: string[] = [];
  const ctaCandidates: { text: string; href: string }[] = [];
  const rawLinks: { text: string; href: string }[] = [];
  for (const a of anchors) {
    const hrefAttr = a.getAttribute('href') || '';
    const href = a.href || hrefAttr;
    const text = clean(a.innerText || a.getAttribute('aria-label') || a.title || '');
    if (!href || href === '#' || href.startsWith('javascript:')) {
      if (text && /^(mailto:|tel:)/i.test(hrefAttr)) rawLinks.push({ text, href: hrefAttr });
      continue;
    }
    if (/^(mailto:|tel:)/i.test(hrefAttr)) {
      rawLinks.push({ text, href: hrefAttr });
    } else if (!/^https?:\/\//i.test(href)) {
      continue;
    } else {
      rawLinks.push({ text: text.slice(0, 160), href: href.slice(0, 1000) });
    }
    if (/^https?:\/\//i.test(href) && !linkSeen.has(href)) {
      linkSeen.add(href);
      if (links.length < 400) links.push({ text: text.slice(0, 160), href: href.slice(0, 1000) });
    }
    if (/^(mailto:|tel:)/i.test(hrefAttr) || /(wa\.me|api\.whatsapp\.com|whatsapp\.com|t\.me\/|line\.me\/|m\.me\/)/i.test(hrefAttr)) {
      if (contactLinks.length < 25) contactLinks.push(hrefAttr.slice(0, 500));
    }
    if (/(shopee\.|tokopedia\.|lazada\.|blibli\.|bukalapak\.)/i.test(href) || /\/(cart|checkout|order|pay|payment|purchase|buy|beli|keranjang|bayar)(\/|$|\?)/i.test(href)) {
      if (checkoutLinks.length < 25) checkoutLinks.push(href.slice(0, 500));
    }
    if (/^https?:\/\//i.test(href) && /(facebook\.com|instagram\.com|tiktok\.com|youtube\.com|x\.com|twitter\.com|linkedin\.com|pinterest\.)/i.test(href)) {
      const host = (() => {
        try {
          return new URL(href).hostname.replace(/^www\./, '');
        } catch {
          return href;
        }
      })();
      if (socialLinks.length < 15 && !socialLinks.includes(host)) socialLinks.push(host);
    }
    if (text && /(order|buy|shop|beli|pesan|chat|whatsapp|wa\b|learn more|sign up|book|daftar|hubungi|konsultasi|download|install|get started|subscribe|klaim|claim|grab|checkout|add to cart|lihat|selengkapnya)/i.test(text)) {
      if (ctaCandidates.length < 30) ctaCandidates.push({ text: text.slice(0, 120), href: href.slice(0, 700) });
    }
  }

  const buttons = Array.from(document.querySelectorAll('button, [role="button"], input[type="submit"], input[type="button"]')) as HTMLElement[];
  for (const b of buttons) {
    const text = clean(b.innerText || (b as HTMLInputElement).value || b.getAttribute('aria-label') || '');
    if (text && ctaCandidates.length < 40) ctaCandidates.push({ text: text.slice(0, 120), href: '' });
  }

  const formNodes = Array.from(document.querySelectorAll('form'));
  const forms = formNodes.slice(0, 10).map((f) => ({
    action: f.getAttribute('action'),
    method: f.getAttribute('method'),
    fields: Array.from(f.querySelectorAll('input, select, textarea'))
      .slice(0, 30)
      .map((el) => {
        const i = el as HTMLInputElement;
        return [i.name || i.id || '', i.type || el.tagName.toLowerCase(), i.placeholder || ''].filter(Boolean).join(':');
      })
      .filter(Boolean),
  }));

  const resources = (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
    .map((r) => r.name)
    .concat(Array.from(document.querySelectorAll('script[src]')).map((s) => (s as HTMLScriptElement).src))
    .concat(Array.from(document.querySelectorAll('img[src]')).map((s) => (s as HTMLImageElement).src))
    .slice(0, 1500)
    .join('\n');
  const html = document.documentElement.innerHTML.slice(0, 2000000);
  const haystack = `${html}\n${resources}`;

  const collect = (re: RegExp, source: string): string[] => {
    const out: string[] = [];
    let m: RegExpExecArray | null;
    const r = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    while ((m = r.exec(source)) && out.length < 12) {
      out.push(m[1]);
    }
    return uniq(out);
  };

  const facebookPixels = uniq([
    ...collect(/fbq\(\s*['"]init['"]\s*,\s*['"](\d+)['"]/g, html),
    ...collect(/facebook\.com\/tr\/?\?id=(\d+)/g, haystack),
  ]);
  const gaIds = uniq([
    ...collect(/gtag\(\s*['"]config['"]\s*,\s*['"](G-[A-Z0-9]+)['"]/g, html),
    ...collect(/googletagmanager\.com\/gtag\/js\?[^'"\s]*id=(G-[A-Z0-9]+)/g, haystack),
  ]);
  const gtmIds = collect(/googletagmanager\.com\/gtm\.js\?[^'"\s]*id=(GTM-[A-Z0-9]+)/g, haystack);
  const tiktokIds = collect(/ttq\.load\(\s*['"]([A-Z0-9]{8,})['"]/g, html);

  const trackerHosts: [RegExp, string][] = [
    [/hotjar/i, 'hotjar'],
    [/clarity\.ms/i, 'clarity'],
    [/analytics\.tiktok\.com/i, 'tiktok-analytics'],
    [/connect\.facebook\.net|facebook\.com\/tr/i, 'meta-pixel'],
    [/googletagmanager\.com|google-analytics\.com/i, 'google-analytics'],
    [/cdn\.segment\.com|api\.segment\.io/i, 'segment'],
    [/fullstory\.com/i, 'fullstory'],
    [/posthog\.com/i, 'posthog'],
    [/hs-scripts\.com|hsforms\.net|hubspot/i, 'hubspot'],
    [/klaviyo/i, 'klaviyo'],
    [/snap\.licdn\.com|sc-static\.net/i, 'snapchat-pixel'],
    [/static\.cloudflareinsights\.com/i, 'cloudflare-analytics'],
    [/js\.sentry-cdn\.com|sentry\.io/i, 'sentry'],
    [/cdn\.onesignal\.com/i, 'onesignal'],
    [/cdn\.mailchimp\.com|chimpstatic\.com/i, 'mailchimp'],
    [/static\.criteo\.net|criteo\.com/i, 'criteo'],
    [/googleadservices\.com|doubleclick\.net/i, 'google-ads'],
    [/bat\.bing\.com|clarity\.ms/i, 'bing-uet'],
  ];
  const other: string[] = [];
  for (const [re, name] of trackerHosts) {
    if (re.test(haystack) && !/\b(meta-pixel|google-analytics|tiktok-analytics)\b/.test(name)) other.push(name);
  }

  const bodyText = clean((document.body as HTMLElement | null)?.innerText || '').slice(0, 0) as string; // placeholder to keep TS happy
  void bodyText;
  const fullText = ((document.body as HTMLElement | null)?.innerText || '').replace(/\n{3,}/g, '\n\n').trim();

  const priceRe = /(?:(?:Rp|IDR)\.?\s?[\d.,]+(?:\s?(?:jt|juta|rb|ribu|k))?|(?:US\$|SGD|MYR|RM|EUR|GBP|AUD)\s?\d[\d.,]*|[$€£฿₱₹¥]\s?\d[\d.,]*)/gi;
  const prices = uniq((fullText.match(priceRe) || []).map((p) => p.replace(/\s+/g, ' ').trim())).slice(0, 30);

  const jsonLd = Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
    .slice(0, 20)
    .map((s) => (s.textContent || '').slice(0, 30000))
    .filter(Boolean);

  return {
    title: document.title ? clean(document.title).slice(0, 300) : null,
    metaDescription: meta('meta[name="description"]'),
    ogTitle: meta('meta[property="og:title"]'),
    ogDescription: meta('meta[property="og:description"]'),
    ogImage: meta('meta[property="og:image"]'),
    canonical: (document.querySelector('link[rel="canonical"]') as HTMLLinkElement | null)?.href || null,
    language: document.documentElement.lang || null,
    h1: texts('h1', 10),
    h2: texts('h2', 20),
    h3: texts('h3', 25),
    text: fullText.slice(0, 8000),
    rawLinks: rawLinks.slice(0, 500),
    links,
    contactLinks: uniq(contactLinks),
    checkoutLinks: uniq(checkoutLinks),
    socialLinks: uniq(socialLinks),
    ctaCandidates,
    forms,
    pixels: { facebook: facebookPixels, ga: gaIds, gtm: gtmIds, tiktok: tiktokIds, other: uniq(other) },
    prices,
    jsonLd,
    productPriceMeta: meta('meta[property="product:price:amount"]'),
    productCurrencyMeta: meta('meta[property="product:price:currency"]'),
    scriptsCount: document.scripts.length,
    imagesCount: document.images.length,
  };
}

export interface ScrapeLandingOptions {
  timeoutMs?: number;
  waitMs?: number;
}

export async function scrapeLanding(
  ctx: BrowserContext,
  url: string,
  outDirAbs: string,
  fileBase: string,
  screenshotRelPath: string,
  opts: ScrapeLandingOptions = {}
): Promise<LandingResult> {
  const nowIso = new Date().toISOString();
  const base: LandingResult = {
    url,
    finalUrl: null,
    status: null,
    ok: false,
    title: null,
    metaDescription: null,
    ogTitle: null,
    ogDescription: null,
    ogImage: null,
    canonical: null,
    language: null,
    h1: [],
    h2: [],
    h3: [],
    text: '',
    ctas: [],
    links: [],
    contactLinks: [],
    checkoutLinks: [],
    socialLinks: [],
    forms: [],
    pixels: { facebook: [], ga: [], gtm: [], tiktok: [], other: [] },
    prices: [],
    products: [],
    scriptsCount: 0,
    imagesCount: 0,
    screenshot: null,
    scrapedAt: nowIso,
  };

  if (!/^https?:\/\//i.test(url)) {
    return { ...base, error: 'Not an http(s) URL' };
  }

  const page = await ctx.newPage();
  page.on('dialog', (d) => d.dismiss().catch(() => {}));
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    let resp = null;
    try {
      resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: opts.timeoutMs ?? 30000 });
    } catch (err) {
      base.error = `Navigation failed: ${(err as Error).message.split('\n')[0]}`;
    }
    if (resp) base.status = resp.status();
    await page.waitForLoadState('load', { timeout: 8000 }).catch(() => {});
    await page.waitForTimeout(opts.waitMs ?? 2500);

    const data = await page.evaluate(extractBrowserData).catch((err: Error) => {
      base.error = `Extraction failed: ${err.message.split('\n')[0]}`;
      return null;
    });

    if (data) {
      const temp = data as any;
      const products = extractProductsFromJsonLd(temp.jsonLd || []);
      if (products.length === 0 && temp.productPriceMeta) {
        products.push({
          name: temp.ogTitle || temp.title || null,
          price: String(temp.productPriceMeta),
          currency: temp.productCurrencyMeta ? String(temp.productCurrencyMeta) : null,
        });
      }
      const ctas: LandingCta[] = [];
      const ctaSeen = new Set<string>();
      for (const c of temp.ctaCandidates as { text: string; href: string }[]) {
        const key = `${c.text}|${c.href}`;
        if (!c.text || ctaSeen.has(key)) continue;
        ctaSeen.add(key);
        const kind = c.href ? classifyLink(c.href, c.text) : 'other';
        ctas.push({ text: c.text, href: c.href, kind });
        if (ctas.length >= 30) break;
      }
      Object.assign(base, {
        ok: Boolean(resp && resp.status() < 400) || Boolean(data.title),
        finalUrl: page.url(),
        title: data.title,
        metaDescription: data.metaDescription,
        ogTitle: data.ogTitle,
        ogDescription: data.ogDescription,
        ogImage: data.ogImage,
        canonical: data.canonical,
        language: data.language,
        h1: data.h1,
        h2: data.h2,
        h3: data.h3,
        text: data.text,
        ctas,
        links: data.links,
        contactLinks: data.contactLinks,
        checkoutLinks: data.checkoutLinks,
        socialLinks: data.socialLinks,
        forms: data.forms,
        pixels: data.pixels,
        prices: data.prices,
        products: products.slice(0, 15),
        scriptsCount: data.scriptsCount,
        imagesCount: data.imagesCount,
      } satisfies Partial<LandingResult>);
      base.ok = true;
    }

    try {
      const height = await page.evaluate(() => Math.min(5000, Math.max(900, document.documentElement.scrollHeight || 900)));
      await page.setViewportSize({ width: 1440, height });
      await page.waitForTimeout(400);
      const shotAbs = path.join(outDirAbs, screenshotRelPath);
      await page.screenshot({ path: shotAbs, type: 'jpeg', quality: 82, timeout: 20000 });
      base.screenshot = screenshotRelPath;
    } catch {
      // Screenshot is best-effort.
    }
    return base;
  } finally {
    await page.close().catch(() => {});
  }
}

export { extractProductsFromJsonLd };

export interface LandingBatchResult {
  attempted: number;
  ok: number;
  failed: number;
}

export async function scrapeAdLandings(
  ctx: BrowserContext,
  ads: AdRecord[],
  outDirAbs: string,
  opts: { max?: number; concurrency?: number; timeoutMs?: number; onProgress?: (done: number, total: number, url: string, ok: boolean) => void } = {}
): Promise<LandingBatchResult> {
  const max = opts.max && opts.max > 0 ? opts.max : 30;
  const urls: string[] = [];
  const seen = new Set<string>();
  const addUrl = (u: string | null | undefined): void => {
    if (!u || !/^https?:\/\//i.test(u) || seen.has(u) || urls.length >= max) return;
    seen.add(u);
    urls.push(u);
  };

  // Primary landing URLs first, then card links.
  for (const ad of ads) addUrl(ad.linkUrl || ad.cards.find((c) => c.linkUrl)?.linkUrl);
  for (const ad of ads) for (const c of ad.cards) addUrl(c.linkUrl);
  for (const ad of ads) for (const l of ad.extraLinks) addUrl(l);

  fs.mkdirSync(path.join(outDirAbs, 'landing'), { recursive: true });
  const results = new Map<string, LandingResult>();
  let done = 0;

  await mapLimit(urls, opts.concurrency ?? 3, async (url, i) => {
    const host = (() => {
      try {
        return new URL(url).hostname.replace(/^www\./, '');
      } catch {
        return 'landing';
      }
    })();
    const base = `${String(i + 1).padStart(2, '0')}-${slugify(host)}`;
    const relShot = path.posix.join('landing', `${base}.jpg`);
    const res = await scrapeLanding(ctx, url, outDirAbs, base, relShot, { timeoutMs: opts.timeoutMs });
    results.set(url, res);
    done++;
    opts.onProgress?.(done, urls.length, url, res.ok);
    return res;
  });

  for (const ad of ads) {
    const adUrls = uniq(
      [ad.linkUrl, ...ad.cards.map((c) => c.linkUrl), ...ad.extraLinks].filter(
        (u): u is string => Boolean(u && results.has(u))
      )
    );
    const list = adUrls.map((u) => results.get(u)!).filter(Boolean);
    ad.landingResults = list;
    ad.landing = list[0] ?? null;
  }

  const ok = [...results.values()].filter((r) => r.ok).length;
  return { attempted: urls.length, ok, failed: urls.length - ok };
}
