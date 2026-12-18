import os from 'node:os';
import path from 'node:path';

export const VERSION = '0.1.0';
export const DEFAULT_COUNTRY = 'ID';
export const DEFAULT_LIMIT = 30;

export function adslyHome(): string {
  return process.env.ADSLY_HOME || path.join(os.homedir(), '.adsly');
}

export function profileDir(): string {
  return path.join(adslyHome(), 'profile');
}
