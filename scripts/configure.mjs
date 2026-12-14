#!/usr/bin/env node
// Adds the Home Assistant URL's host to the plugin manifest's allowedHosts and
// to the declared dataSharing destination, so the plugin can reach *your* HA.
//
//   node scripts/configure.mjs http://homeassistant.local:8123
//   node scripts/configure.mjs http://192.168.1.10:8123
//
// Why this exists: the app enforces the manifest's allowedHosts as an exact,
// static host allowlist — a user-entered URL alone cannot extend it. Run this
// once before `npm run pack`, then install plugin.zip again (same id
// replaces the installed one).

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = join(ROOT, 'manifest.json');

const arg = process.argv[2];
if (!arg) {
  console.error('Usage: node scripts/configure.mjs <home-assistant-url>');
  process.exit(1);
}

let hostname;
try {
  const url = new URL(arg.trim());
  hostname = url.hostname.toLowerCase();
} catch {
  console.error(`✗ Not a valid URL: ${arg}`);
  process.exit(1);
}
if (hostname.includes(':')) {
  console.error(`✗ IPv6 literals are not declarable in allowedHosts: ${hostname}`);
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));

manifest.allowedHosts = [...new Set([...(manifest.allowedHosts ?? []), hostname])];
manifest.dataSharing = (manifest.dataSharing ?? []).map((dest) =>
  dest.recipient === 'Home Assistant'
    ? { ...dest, hosts: [...new Set([...(dest.hosts ?? []), hostname])] }
    : dest,
);

writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`✓ manifest.json now allows "${hostname}".`);
console.log('  Next: npm run pack, then install plugin.zip via Settings → Plugins.');
