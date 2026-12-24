import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

export const PACKAGE_NAME = 'ensemble-cli';

function readVersion(): string {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    // Works from both dist/version.js and src/version.ts.
    for (const rel of ['../package.json', '../../package.json']) {
      try {
        const raw = readFileSync(resolve(here, rel), 'utf8');
        const parsed = JSON.parse(raw) as { name?: string; version?: string };
        if (parsed.name === PACKAGE_NAME && typeof parsed.version === 'string') {
          return parsed.version;
        }
      } catch {
        // try next candidate
      }
    }
  } catch {
    // fall through to default
  }
  return '0.1.0';
}

export const VERSION = readVersion();
