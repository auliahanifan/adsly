import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { adslyHome, profileDir } from './config.js';
import { log } from './util.js';

export const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

let lastLaunchEphemeral = false;

export function usedEphemeralProfile(): boolean {
  return lastLaunchEphemeral;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function tryAcquireLock(lockPath: string): boolean {
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }));
    fs.closeSync(fd);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    try {
      const info = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (info?.pid && pidAlive(Number(info.pid))) return false;
      fs.unlinkSync(lockPath);
      return tryAcquireLock(lockPath);
    } catch {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // another process removed it first
      }
      try {
        return tryAcquireLock(lockPath);
      } catch {
        return false;
      }
    }
  }
}

export async function launchPersistent(opts: { headed?: boolean } = {}): Promise<BrowserContext> {
  fs.mkdirSync(adslyHome(), { recursive: true });
  const mainProfile = profileDir();
  const lockPath = `${mainProfile}.lock`;
  fs.mkdirSync(mainProfile, { recursive: true });

  let dir = mainProfile;
  let hasLock = tryAcquireLock(lockPath);
  let ephemeralDir: string | null = null;
  lastLaunchEphemeral = false;

  if (!hasLock) {
    // Another adsly process is using the logged-in profile. Fall back to a
    // throwaway profile so parallel agent calls still work against the public
    // Ad Library instead of failing on Chromium's profile lock.
    ephemeralDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adsly-profile-'));
    dir = ephemeralDir;
    lastLaunchEphemeral = true;
    log('Main adsly profile is busy; using a temporary logged-out profile for this run.');
  }

  const release = (): void => {
    if (hasLock) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore
      }
      hasLock = false;
    }
    if (ephemeralDir) {
      try {
        fs.rmSync(ephemeralDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
      } catch {
        // ignore cleanup errors
      }
      ephemeralDir = null;
    }
  };

  let ctx: BrowserContext;
  try {
    ctx = await chromium.launchPersistentContext(dir, {
      headless: !opts.headed,
      viewport: { width: 1400, height: 1000 },
      locale: 'en-US',
      userAgent: USER_AGENT,
      args: ['--disable-blink-features=AutomationControlled'],
    });
  } catch (err) {
    release();
    throw err;
  }

  await ctx.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
  ctx.on('close', release);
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
