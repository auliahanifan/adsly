import fs from 'node:fs';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { profileDir } from './config.js';

export const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

export async function launchPersistent(opts: { headed?: boolean } = {}): Promise<BrowserContext> {
  fs.mkdirSync(profileDir(), { recursive: true });
  const ctx = await chromium.launchPersistentContext(profileDir(), {
    headless: !opts.headed,
    viewport: { width: 1400, height: 1000 },
    locale: 'en-US',
    userAgent: USER_AGENT,
    args: ['--disable-blink-features=AutomationControlled'],
  });
  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
  return ctx;
}

export async function getPage(ctx: BrowserContext): Promise<Page> {
  const existing = ctx.pages().find((p) => !p.isClosed());
  return existing ?? (await ctx.newPage());
}

export async function isLoggedIn(ctx: BrowserContext): Promise<boolean> {
  const cookies = await ctx.cookies('https://www.facebook.com');
  return cookies.some((c) => c.name === 'c_user' && c.value);
}
